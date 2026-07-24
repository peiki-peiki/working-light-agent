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
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, reject, resolve };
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
    }),
    saveBinding: vi.fn(async (nextBinding) => {
      bindings[nextBinding.chatId] = { ...nextBinding };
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

  it("stops safely when a persisted thread cannot be resumed", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);
    vi.mocked(harness.codex.resumeThread).mockRejectedValueOnce(new Error("missing rollout"));

    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));

    expect(harness.codex.startThread).not.toHaveBeenCalled();
    expect(harness.store.setThreadId).not.toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.bindings["chat-a"].threadId).toBe("thread-old");
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("恢复失败"));
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith(
      "error", expect.stringContaining("恢复失败"), expect.any(Object)
    );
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

  it("ignores an old failed event after a failed start is followed by a successor", async () => {
    const harness = createHarness([binding("chat-a")]);
    const firstTurn = deferred<string>();
    vi.mocked(harness.codex.startTurn)
      .mockReturnValueOnce(firstTurn.promise)
      .mockResolvedValueOnce("turn-successor");
    const first = harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    while (vi.mocked(harness.codex.startTurn).mock.calls.length === 0) await Promise.resolve();

    const successor = harness.manager.handleMessage(harness.message("chat-a", "successor", "m2"));
    const oldFailure = harness.emit({ type: "failed", threadId: "thread-new", message: "old failure" });
    firstTurn.reject(new Error("start failed"));
    await Promise.all([first, successor, oldFailure]);

    expect(harness.manager.getSnapshot("chat-a").activeTurnId).toBe("turn-successor");
    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "successor"
    ]);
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
    await harness.emit({ type: "text", threadId: "thread-old", turnId: "turn-thread-old", text: "stale text" });

    await harness.manager.handleMessage(harness.message("chat-a", "/new", "m3"));

    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-old", "turn-thread-old");
    expect(harness.store.setThreadId).toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.manager.getSnapshot("chat-a")).toEqual({ queued: 0 });
    expect(harness.messenger.updateCard).toHaveBeenCalled();
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith(
      "done", expect.stringContaining("重置"), expect.any(Object)
    );
    const stateCallsAfterReset = vi.mocked(harness.stateSink.setCodexState).mock.calls.length;

    await harness.emit({ type: "completed", threadId: "thread-old", turnId: "turn-thread-old" });
    expect(harness.stateSink.setCodexState).toHaveBeenCalledTimes(stateCallsAfterReset);
    expect(harness.messenger.sendText).not.toHaveBeenCalledWith("chat-a", "stale text");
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

  it("rolls back a failed approval submission so it can be retried", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "approval", requestId: "approval-1", threadId: "thread-new", turnId: "turn-thread-new",
      summary: "run", kind: "command", availableDecisions: ["accept", "decline"]
    });
    vi.mocked(harness.codex.resolveApproval).mockImplementationOnce(() => { throw new Error("transport closed"); });
    const action: FeishuCardAction = {
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1", action: "approve"
    };

    await harness.manager.handleCardAction(action);
    expect(harness.manager.getSnapshot("chat-a").pendingInteraction?.resolved).toBe(false);
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("提交失败"));
    await harness.manager.handleCardAction(action);

    expect(harness.codex.resolveApproval).toHaveBeenCalledTimes(2);
    expect(harness.manager.getSnapshot("chat-a").pendingInteraction).toBeUndefined();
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
        { id: "scope", prompt: "Scope?", isSecret: false, isOther: false, options: ["all"] }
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

  it("requires card choices and validates card answer values", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "choice-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Mode?", questions: [
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: false, options: ["safe", "fast"] }
      ]
    });
    vi.mocked(harness.messenger.sendText).mockClear();

    await harness.manager.handleMessage(harness.message("chat-a", "safe", "m2"));
    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1",
      action: "answer", questionId: "mode", value: "unsafe"
    });

    expect(harness.codex.resolveQuestion).not.toHaveBeenCalled();
    expect(harness.messenger.sendText).toHaveBeenCalledWith("chat-a", expect.stringContaining("卡片"));
  });

  it("waits for free text after the Other card choice", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "other-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Mode?", questions: [
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: true, options: ["safe"] }
      ]
    });

    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1",
      action: "answer", questionId: "mode", value: "其他"
    });
    expect(harness.codex.resolveQuestion).not.toHaveBeenCalled();
    await harness.manager.handleMessage(harness.message("chat-a", "custom", "m2"));

    expect(harness.codex.resolveQuestion).toHaveBeenCalledWith("other-1", { mode: ["custom"] }, "question");
  });

  it("rolls back a failed question submission so it can be retried", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "question-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Mode?", questions: [
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: false, options: ["safe"] }
      ]
    });
    vi.mocked(harness.codex.resolveQuestion).mockImplementationOnce(() => { throw new Error("transport closed"); });
    const action: FeishuCardAction = {
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1",
      action: "answer", questionId: "mode", value: "safe"
    };

    await harness.manager.handleCardAction(action);
    expect(harness.manager.getSnapshot("chat-a").pendingInteraction).toEqual(expect.objectContaining({
      resolved: false,
      answers: {}
    }));
    await harness.manager.handleCardAction(action);

    expect(harness.codex.resolveQuestion).toHaveBeenCalledTimes(2);
    expect(harness.manager.getSnapshot("chat-a").pendingInteraction).toBeUndefined();
  });

  it("routes free text to the exact question waiting for an Other answer", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({
      type: "question", requestId: "question-1", threadId: "thread-new", turnId: "turn-thread-new",
      prompt: "Questions", questions: [
        { id: "note", prompt: "Note?", isSecret: false, isOther: false },
        { id: "mode", prompt: "Mode?", isSecret: false, isOther: true, options: ["safe"] }
      ]
    });
    await harness.manager.handleCardAction({
      chatId: "chat-a", senderId: "sender", interactionId: "interaction-1",
      action: "answer", questionId: "mode", value: "其他"
    });

    await harness.manager.handleMessage(harness.message("chat-a", "custom mode", "m2"));

    expect(harness.manager.getSnapshot("chat-a").pendingInteraction?.answers).toEqual({ mode: ["custom mode"] });
  });

  it("uses the persisted binding directly after an idle session is reclaimed", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.emit({ type: "completed", threadId: "thread-old", turnId: "turn-thread-old" });
    harness.bindings["chat-a"] = binding("chat-a", {
      workDir: "/repo/rebound", threadId: "thread-old", updatedAt: 99
    });

    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));

    expect(harness.codex.resumeThread).toHaveBeenLastCalledWith({
      threadId: "thread-old", cwd: "/repo/rebound", sandbox: "workspace-write"
    });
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
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith(
      "done", "飞书托管任务完成", expect.any(Object)
    );
  });

  it("starts the FIFO successor even when terminal Feishu delivery fails", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));
    vi.mocked(harness.messenger.sendText).mockRejectedValueOnce(new Error("Feishu down"));

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "second"
    ]);
  });

  it("clears terminal state and starts FIFO when card updates fail", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));
    await harness.emit({
      type: "approval", requestId: "approval-1", threadId: "thread-new", turnId: "turn-thread-new",
      summary: "run", kind: "command", availableDecisions: ["accept", "decline"]
    });
    vi.mocked(harness.messenger.updateCard).mockRejectedValueOnce(new Error("patch down"));

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "second"
    ]);
  });

  it("interrupts and clears a turn when its interaction card cannot be delivered", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    vi.mocked(harness.messenger.sendCard).mockRejectedValueOnce(new Error("card down"));

    await harness.emit({
      type: "approval", requestId: "approval-1", threadId: "thread-new", turnId: "turn-thread-new",
      summary: "run", kind: "command", availableDecisions: ["accept", "decline"]
    });

    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-new", "turn-thread-new");
    expect(harness.manager.getSnapshot("chat-a")).toEqual({ queued: 0 });
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith(
      "error", expect.stringContaining("卡片"), expect.any(Object)
    );
  });

  it("recovers the per-chat chain after store and state sink failures", async () => {
    const harness = createHarness([binding("chat-a")]);
    vi.mocked(harness.store.markMessageSeen).mockRejectedValueOnce(new Error("store down"));
    vi.mocked(harness.stateSink.setCodexState).mockRejectedValueOnce(new Error("state down"));

    await expect(harness.manager.handleMessage(harness.message("chat-a", "lost", "m1"))).resolves.toBeUndefined();
    await expect(harness.manager.handleMessage(harness.message("chat-a", "work", "m2"))).resolves.toBeUndefined();

    expect(harness.codex.startTurn).toHaveBeenCalledTimes(1);
  });

  it("does not restart a cancelled queue when the terminal event arrives late", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));
    await harness.emit({ type: "text", threadId: "thread-new", turnId: "turn-thread-new", text: "cancelled text" });
    await harness.manager.handleMessage(harness.message("chat-a", "/cancel", "m3"));
    await harness.emit({ type: "text", threadId: "thread-new", turnId: "turn-thread-new", text: "late cancelled text" });

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual(["first"]);
    expect(harness.messenger.sendText).not.toHaveBeenCalledWith("chat-a", "cancelled text");
    expect(harness.messenger.sendText).not.toHaveBeenCalledWith("chat-a", "late cancelled text");
  });

  it("serializes a terminal event racing with the next message", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "first", "m1"));

    const terminal = harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });
    const next = harness.manager.handleMessage(harness.message("chat-a", "second", "m2"));
    await Promise.all([terminal, next]);

    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "first", "second"
    ]);
  });

  it("serially rebinds an active chat and ignores the old terminal event", async () => {
    const harness = createHarness([binding("chat-a", { threadId: "thread-old" })]);
    await harness.manager.handleMessage(harness.message("chat-a", "old work", "m1"));
    await harness.manager.handleMessage(harness.message("chat-a", "old queued", "m2"));

    await harness.manager.rebind(binding("chat-a", { workDir: "/repo/new", updatedAt: 99 }));

    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-old", "turn-thread-old");
    expect(harness.store.saveBinding).toHaveBeenCalledWith(expect.objectContaining({
      chatId: "chat-a", workDir: "/repo/new", threadId: undefined
    }));
    await harness.emit({ type: "completed", threadId: "thread-old", turnId: "turn-thread-old" });
    await harness.manager.handleMessage(harness.message("chat-a", "new work", "m3"));

    expect(harness.codex.startThread).toHaveBeenLastCalledWith({ cwd: "/repo/new", sandbox: "workspace-write" });
    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "old work", "new work"
    ]);
  });

  it("switches an active chat to a binding changed outside the manager", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "old work", "m1"));
    harness.bindings["chat-a"] = binding("chat-a", { workDir: "/repo/new", updatedAt: 99 });

    await harness.manager.handleMessage(harness.message("chat-a", "new work", "m2"));

    expect(harness.codex.interruptTurn).toHaveBeenCalledWith("thread-new", "turn-thread-new");
    expect(vi.mocked(harness.codex.startTurn).mock.calls.map(([options]) => options.prompt)).toEqual([
      "old work", "new work"
    ]);
    expect(harness.codex.startTurn).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: "/repo/new" }));
  });

  it("deduplicates inbound messages before any work", async () => {
    const harness = createHarness([binding("chat-a")]);
    const duplicate = harness.message("chat-a", "work", "same-id");

    await harness.manager.handleMessage(duplicate);
    await harness.manager.handleMessage(duplicate);

    expect(harness.codex.startTurn).toHaveBeenCalledTimes(1);
    expect(harness.store.markMessageSeen).toHaveBeenCalledTimes(2);
  });

  it("buffers text deltas and flushes one aggregate message before completion", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    for (let index = 0; index < 100; index += 1) {
      await harness.emit({
        type: "text",
        threadId: "thread-new",
        turnId: "turn-thread-new",
        text: String(index % 10)
      });
    }

    expect(harness.messenger.sendText).not.toHaveBeenCalled();
    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(harness.messenger.sendText).toHaveBeenNthCalledWith(
      1,
      "chat-a",
      Array.from({ length: 100 }, (_, index) => String(index % 10)).join("")
    );
    expect(harness.messenger.sendText).toHaveBeenNthCalledWith(2, "chat-a", "Codex 任务已完成。");
    expect(vi.mocked(harness.stateSink.setCodexState).mock.calls.map(([state]) => state)).toEqual([
      "working", "done"
    ]);
  });

  it("keeps the aggregate waiting state when every remaining managed turn is waiting", async () => {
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

    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith(
      "waiting", expect.any(String), expect.any(Object)
    );
    expect(vi.mocked(harness.stateSink.setCodexState).mock.calls.some(([state]) => state === "done")).toBe(false);
  });

  it("uses owner generations and reports waiting only when every active turn is waiting", async () => {
    const harness = createHarness([binding("chat-a"), binding("chat-b")]);
    vi.mocked(harness.codex.startThread)
      .mockResolvedValueOnce("thread-a")
      .mockResolvedValueOnce("thread-b");
    vi.mocked(harness.codex.startTurn).mockImplementation(async ({ threadId }) => `turn-${threadId}`);
    await harness.manager.handleMessage(harness.message("chat-a", "one", "m1"));
    await harness.emit({
      type: "question", requestId: "question-a", threadId: "thread-a", turnId: "turn-thread-a",
      prompt: "A?", questions: [{ id: "a", prompt: "A?", isSecret: false, isOther: true }]
    });
    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("waiting", expect.any(String), {
      owner: "feishu", generation: 1
    });

    await harness.manager.handleMessage(harness.message("chat-b", "two", "m2"));

    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("waiting", expect.any(String), {
      owner: "feishu", generation: 2
    });
  });

  it("marks terminal writes with an ownership generation so stale writes can be rejected", async () => {
    const harness = createHarness([binding("chat-a")]);
    let latestGeneration = 0;
    let visibleState = "idle";
    vi.mocked(harness.stateSink.setCodexState).mockImplementation(async (state, _message, ownership) => {
      if (ownership.generation < latestGeneration) return false;
      latestGeneration = ownership.generation;
      visibleState = state;
      return true;
    });
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    latestGeneration = 99;
    visibleState = "error";

    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(harness.stateSink.setCodexState).toHaveBeenLastCalledWith("done", expect.any(String), {
      owner: "feishu", generation: 1
    });
    expect(visibleState).toBe("error");
  });

  it("keeps ownership generations monotonic when concurrent turns finish out of order", async () => {
    const harness = createHarness([binding("chat-a"), binding("chat-b")]);
    vi.mocked(harness.codex.startThread)
      .mockResolvedValueOnce("thread-a")
      .mockResolvedValueOnce("thread-b");
    vi.mocked(harness.codex.startTurn).mockImplementation(async ({ threadId }) => `turn-${threadId}`);
    let latestGeneration = 0;
    let visibleState = "idle";
    vi.mocked(harness.stateSink.setCodexState).mockImplementation(async (state, _message, ownership) => {
      if (ownership.generation < latestGeneration) return false;
      latestGeneration = ownership.generation;
      visibleState = state;
      return true;
    });
    await harness.manager.handleMessage(harness.message("chat-a", "one", "m1"));
    await harness.manager.handleMessage(harness.message("chat-b", "two", "m2"));

    await harness.emit({ type: "completed", threadId: "thread-b", turnId: "turn-thread-b" });
    await harness.emit({ type: "completed", threadId: "thread-a", turnId: "turn-thread-a" });

    expect(visibleState).toBe("done");
    expect(latestGeneration).toBe(2);
  });

  it("reclaims idle and command-only chat sessions", async () => {
    const harness = createHarness();
    await harness.manager.handleMessage(harness.message("chat-a", "/status", "m1"));
    await harness.manager.handleMessage(harness.message("chat-b", "unbound", "m2"));

    expect(harness.manager.getSessionCount()).toBe(0);
  });

  it("reclaims a session after its managed turn completes", async () => {
    const harness = createHarness([binding("chat-a")]);
    await harness.manager.handleMessage(harness.message("chat-a", "work", "m1"));
    await harness.emit({ type: "completed", threadId: "thread-new", turnId: "turn-thread-new" });

    expect(harness.manager.getSessionCount()).toBe(0);
  });

  it("reclaims binding snapshots together with many idle sessions", async () => {
    const harness = createHarness(Array.from({ length: 20 }, (_, index) => binding(`chat-${index}`)));
    for (let index = 0; index < 20; index += 1) {
      vi.mocked(harness.codex.startThread).mockResolvedValueOnce(`thread-${index}`);
      vi.mocked(harness.codex.startTurn).mockResolvedValueOnce(`turn-${index}`);
      await harness.manager.handleMessage(harness.message(`chat-${index}`, "work", `m-${index}`));
      await harness.emit({ type: "completed", threadId: `thread-${index}`, turnId: `turn-${index}` });
    }

    expect(harness.manager.getDebugCounts()).toEqual({ sessions: 0, bindingSnapshots: 0 });
  });
});
