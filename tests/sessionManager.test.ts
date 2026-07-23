import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/main/integration/sessionManager";
import type {
  CodexSessionPort,
  FeishuSessionPort,
  ManagedStateSink,
  SessionStorePort
} from "../src/main/integration/types";
import type { CodexManagedEvent } from "../src/main/codex/types";
import type { FeishuCardAction, FeishuInboundMessage } from "../src/main/feishu/types";
import type { ChatBinding } from "../src/shared/integration";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function createHarness(initialBindings: ChatBinding[] = []) {
  const bindings = Object.fromEntries(initialBindings.map((binding) => [binding.chatId, { ...binding }]));
  const seen = new Set<string>();
  let eventListener: ((event: CodexManagedEvent) => void) | undefined;
  const codex: CodexSessionPort = {
    start: vi.fn(async () => undefined),
    startThread: vi.fn(async () => "thread-new"),
    resumeThread: vi.fn(async ({ threadId }) => threadId),
    startTurn: vi.fn(async ({ threadId }) => `turn-${threadId}`),
    interruptTurn: vi.fn(async () => undefined),
    resolveApproval: vi.fn(),
    resolveQuestion: vi.fn(),
    onEvent: vi.fn((listener) => { eventListener = listener; return () => undefined; })
  };
  const messenger: FeishuSessionPort = {
    sendText: vi.fn(async () => "message-text"),
    sendCard: vi.fn(async () => "message-card"),
    updateCard: vi.fn(async () => undefined)
  };
  const store: SessionStorePort = {
    readBindings: vi.fn(async () => ({ version: 1 as const, bindings })),
    setThreadId: vi.fn(async (chatId, threadId) => {
      const binding = bindings[chatId];
      if (binding) bindings[chatId] = { ...binding, threadId, updatedAt: binding.updatedAt + 1 };
    }),
    markMessageSeen: vi.fn(async (messageId) => {
      if (seen.has(messageId)) return false;
      seen.add(messageId);
      return true;
    })
  };
  const stateSink: ManagedStateSink = { setCodexState: vi.fn(async () => undefined) };
  let interactionSequence = 0;
  const manager = new SessionManager({
    codex,
    messenger,
    store,
    stateSink,
    createInteractionId: () => `interaction-${++interactionSequence}`
  });
  const message = (chatId: string, text: string, messageId = `${chatId}-${text}`): FeishuInboundMessage => ({
    messageId,
    chatId,
    chatName: `${chatId}-name`,
    senderId: "sender",
    text
  });
  const emit = async (event: CodexManagedEvent) => {
    eventListener?.(event);
    await manager.whenIdle(event.threadId);
  };
  return { bindings, codex, emit, manager, message, messenger, stateSink, store };
}

const binding = (chatId: string, overrides: Partial<ChatBinding> = {}): ChatBinding => ({
  chatId,
  chatName: `${chatId}-name`,
  workDir: `/repo/${chatId}`,
  updatedAt: 10,
  ...overrides
});

describe("SessionManager", () => {
  it("prompts an unbound chat without starting Codex", async () => {
    const harness = createHarness();

    await harness.manager.handleMessage(harness.message("chat-a", "fix it"));

    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("未绑定"));
    expect(harness.codex.start).not.toHaveBeenCalled();
    expect(harness.codex.startThread).not.toHaveBeenCalled();
  });

  it("creates and persists a thread for the first turn, then resumes it", async () => {
    const harness = createHarness([binding("chat-a")]);

    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });
    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));

    expect(harness.codex.startThread).toHaveBeenCalledWith({ cwd: "/repo/chat-a", sandbox: "workspace-write" });
    expect(harness.store.setThreadId).toHaveBeenCalledWith("chat-a", "thread-new");
    expect(harness.codex.resumeThread).toHaveBeenCalledWith({
      threadId: "thread-new",
      cwd: "/repo/chat-a",
      sandbox: "workspace-write"
    });
    expect(harness.codex.startTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      threadId: "thread-new",
      prompt: "second",
      cwd: "/repo/chat-a"
    }));
  });

  it("keeps one active turn plus five queued items and rejects the seventh", async () => {
    const harness = createHarness([binding("chat-a")]);
    const turn = deferred<string>();
    vi.mocked(harness.codex.startTurn).mockReturnValueOnce(turn.promise);

    const first = harness.manager.handleMessage(harness.message("chat-a", "one", "m1"));
    await Promise.resolve();
    const rest = Array.from({ length: 6 }, (_, index) =>
      harness.manager.handleMessage(harness.message("chat-a", `queued-${index + 1}`, `m${index + 2}`)));
    turn.resolve("turn-a");
    await Promise.all([first, ...rest]);

    expect(harness.manager.getSnapshot("chat-a").queued).toBe(5);
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("繁忙"));
  });

  it("starts turns for different chats concurrently", async () => {
    const harness = createHarness([binding("chat-a"), binding("chat-b")]);
    const first = deferred<string>();
    vi.mocked(harness.codex.startTurn)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce("turn-b");

    const pendingFirst = harness.manager.handleMessage(harness.message("chat-a", "one", "m1"));
    await Promise.resolve();
    await harness.manager.handleMessage(harness.message("chat-b", "two", "m2"));

    expect(harness.codex.startTurn).toHaveBeenCalledTimes(2);
    first.resolve("turn-a");
    await pendingFirst;
  });

  it("supports status, safe new thread, and cancel", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);

    await harness.manager.handleMessage(harness.message("chat-a", "/status", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "/new", "m2"));
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m3"));
    await harness.manager.handleMessage(harness.message("chat-a", "/cancel", "m4"));

    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringMatching(/绑定.*active.*queued/s));
    expect(harness.store.setThreadId).toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-new", "turn-thread-new");
  });

  it("resets an active session with /new and ignores its late terminal event", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "queued", "m2"));
    await harness.emit({
      type: "approval", requestId: "approval-old", threadId: "thread-old", turnId: "turn-thread-old",
      summary: "old approval", kind: "command", availableDecisions: ["accept", "decline"]
    });

    await harness.manager.handleMessage(harness.message("chat-a", "/new", "m3"));

    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-old", "turn-thread-old");
    expect(harness.store.setThreadId).toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.manager.getSnapshot("chat-a")).toEqual({ queued: 0 });
    expect(harness.messenger.updateCard).toHaveBeenCalled();
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("done", expect.stringContaining("重置"));
    const stateCallsAfterReset = vi.mocked(harness.stateSink.setCodexState).mock.calls.length;

    await harness.emit({ type: "completed", threadId: "thread-old", turnId: "turn-thread-old" });
    expect(harness.stateSink.setCodexState).toHaveBeenCalledTimes(stateCallsAfterReset);
    await harness.manager.handleMessage(harness.message("chat-a", "after-reset", "m4"));

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "after-reset"
    ]);
    expect(harness.codex.startThread).toHaveBeenCalledWith({ cwd: "/repo/chat-a", sandbox: "workspace-write" });
  });

  it("accepts an approval once and rejects duplicate or cross-chat callbacks", async () => {
    const harness = createHarness([binding("chat-a"), binding("chat-b")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "approval",
      requestId: "approval-1",
      threadId: "thread-new",
      turnId: "turn-thread-new",
      summary: "run tests",
      kind: "command",
      availableDecisions: ["accept", "decline"]
    });
    const action: FeishuCardAction = {
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1", action: "approve"
    };

    await harness.manager.handleCardAction(action);
    await harness.manager.handleCardAction(action);
    await harness.manager.handleCardAction({ ...action, chatId: "chat-b" });

    expect(harness.codex.resolveApproval).toHaveBeenCalledTimes(1);
    expect(harness.codex.resolveApproval).toHaveBeenCalledWith("approval-1", "accept", "command");
    expect(vi.mocked(harness.messenger.sendText).mock.calls.filter(([, text]) => text.includes("无效")).length).toBe(2);
  });

  it("maps reject to an available safe decision", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "approval", requestId: 9, threadId: "thread-new", turnId: "turn-thread-new",
      summary: "edit", kind: "fileChange", availableDecisions: ["cancel"]
    });

    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1", action: "reject"
    });

    expect(harness.codex.resolveApproval).toHaveBeenCalledWith(9, "cancel", "fileChange");
  });

  it("routes ordinary text to a pending non-secret question before queueing work", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "question-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Which mode?", questions: [{ id: "mode", prompt: "Which mode?", isSecret: false, isOther: true }]
    });

    await harness.manager.handleMessage(harness.message("chat-a", "safe", "m2"));

    expect(harness.codex.resolveQuestion).toHaveBeenCalledWith("question-1", { mode: ["safe"] }, "question");
    expect(harness.manager.getSnapshot("chat-a").queued).toBe(0);
  });

  it("maps card answers by questionId and resolves after every question is answered", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "question-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Choose", questions: [
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: false, options: ["safe", "fast"] },
        { id: "scope", prompt: "Scope?", isSecret: false, isOther: true }
      ]
    });

    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1",
      action: "answer", questionId: "scope", value: "all"
    });
    expect(harness.codex.resolveQuestion).not.toHaveBeenCalled();

    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "another-member", interactionId: "interaction-1",
      action: "answer", questionId: "mode", value: "safe"
    });

    expect(harness.codex.resolveQuestion).toHaveBeenCalledWith(
      "question-1",
      { scope: ["all"], mode: ["safe"] },
      "question"
    );
  });

  it("fails closed for secret questions in group chat", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "secret-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Password?", questions: [{ id: "password", prompt: "Password?", isSecret: true, isOther: false }]
    });

    await harness.manager.handleMessage(harness.message("chat-a", "hunter2", "m2"));

    expect(harness.codex.resolveQuestion).not.toHaveBeenCalled();
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("安全渠道"));
  });

  it("answers the first unanswered non-secret question even when a secret question comes first", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "mixed-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Mixed", questions: [
        { id: "token", prompt: "Token?", isSecret: true, isOther: false },
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: true }
      ]
    });
    vi.mocked(harness.messenger.sendText).mockClear();

    await harness.manager.handleMessage(harness.message("chat-a", "safe", "m2"));

    expect(harness.manager.getSnapshot("chat-a").pendingInteraction?.answers).toEqual({ mode: ["safe"] });
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("已记录"));
    expect(harness.codex.resolveQuestion).not.toHaveBeenCalled();
  });

  it("does not resume an old thread after the binding changes", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.emit({ type: "completed", threadId: "thread-old", turnId: "turn-thread-old" });
    harness.bindings["chat-a"] = binding("chat-a", {
      workDir: "/repo/rebound", threadId: "thread-old", updatedAt: 99
    });

    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));

    expect(harness.store.setThreadId).toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.codex.startThread).toHaveBeenLastCalledWith({ cwd: "/repo/rebound", sandbox: "workspace-write" });
  });

  it("starts the next queued item FIFO after completion or failure", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));
    await harness.manager.handleMessage(harness.message("chat-a", "third", "m3"));

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });
    await harness.emit({ type: "failed", threadId: "thread-new", turnId: "turn-thread-new", message: "boom" });

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "second", "third"
    ]);
  });

  it("preserves the terminal state when a queued item loses its binding", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "queued", "m2"));
    delete harness.bindings["chat-a"];

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(harness.manager.getSnapshot("chat-a")).toEqual({ queued: 0 });
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("done", "飞书托管任务完成");
  });

  it("deduplicates inbound messages before any work", async () => {
    const harness = createHarness([binding("chat-a")]);
    const duplicate = harness.message("chat-a", "work", "same-id");

    await harness.manager.handleMessage(duplicate);
    await harness.manager.handleMessage(duplicate);

    expect(harness.codex.startTurn).toHaveBeenCalledTimes(1);
    expect(harness.store.markMessageSeen).toHaveBeenCalledTimes(2);
  });

  it("streams text and leaves the terminal done state without overwriting it with idle", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({ type: "text", threadId: "thread-new", turnId: "turn-thread-new", text: "hello" });
    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", "hello");
    expect(vi.mocked(harness.stateSink.setCodexState).mock.calls.map(([state]) => state)).toEqual([
      "working", "done"
    ]);
  });

  it("keeps the aggregate working state when another managed turn remains active", async () => {
    const harness = createHarness([binding("chat-a"), binding("chat-b")]);
    vi.mocked(harness.codex.startThread)
      .mockResolvedValueOnce("thread-a")
      .mockResolvedValueOnce("thread-b");
    vi.mocked(harness.codex.startTurn).mockImplementation(async ({ threadId }) => `turn-${threadId}`);
    await harness.manager.handleMessage(harness.message("chat-a", "one", "m1"));
    await harness.manager.handleMessage(harness.message("chat-b", "two", "m2"));
    await harness.emit({
      type: "question", requestId: "question-b", threadId: "thread-b", turnId: "turn-thread-b",
      prompt: "Mode?", questions: [{ id: "mode", prompt: "Mode?", isSecret: false, isOther: true }]
    });

    await harness.emit({ type: "completed", threadId: "thread-a", turnId: "turn-thread-a" });

    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("working", expect.any(String));
    expect(vi.mocked(harness.stateSink.setCodexState).mock.calls.some(([state]) => state === "done")).toBe(false);
  });
});
