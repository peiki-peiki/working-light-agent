import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../src/main/codex/appServerClient";
import type { SpawnedProcessLike } from "../src/main/codex/types";

class FakeProcess extends EventEmitter implements SpawnedProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((_signal?: NodeJS.Signals) => true);
}

function harness() {
  const child = new FakeProcess();
  const spawnProcess = vi.fn(() => child);
  const client = new CodexAppServerClient({ spawnProcess, stopTimeoutMs: 10 });
  const outbound: Array<Record<string, unknown>> = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    for (const line of chunk.trim().split("\n")) outbound.push(JSON.parse(line));
  });
  const reply = (id: number, result: unknown) => child.stdout.write(`${JSON.stringify({ id, result })}\n`);
  const notify = (method: string, params: unknown) =>
    child.stdout.write(`${JSON.stringify({ method, params })}\n`);
  const request = (id: string | number, method: string, params: unknown) =>
    child.stdout.write(`${JSON.stringify({ id, method, params })}\n`);
  return { child, client, spawnProcess, outbound, reply, notify, request };
}

async function start(h: ReturnType<typeof harness>) {
  const pending = h.client.start();
  expect(h.spawnProcess).toHaveBeenCalledWith("codex", ["app-server", "--listen", "stdio://"], { shell: false });
  expect(h.outbound[0]).toEqual({
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "code-agent-traffic-light", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    }
  });
  h.reply(1, { codexHome: "/codex", platformFamily: "unix", platformOs: "macos", userAgent: "codex" });
  await pending;
  expect(h.outbound[1]).toEqual({ method: "initialized" });
}

describe("CodexAppServerClient", () => {
  it("exposes the app-server user agent returned by initialize", async () => {
    const h = harness();
    const pending = h.client.start();
    h.reply(1, { userAgent: "codex-cli/0.101.0" });
    await pending;

    expect(h.client.getVersion()).toBe("codex-cli/0.101.0");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("initializes once, uses fixed app-server arguments, and stops idempotently", async () => {
    const h = harness();
    const first = h.client.start();
    const second = h.client.start();
    h.reply(1, { codexHome: "/codex", platformFamily: "unix", platformOs: "macos", userAgent: "codex" });
    await Promise.all([first, second]);
    const stopping = h.client.stop();
    h.child.emit("exit", 0, null);
    await stopping;
    await h.client.stop();
    expect(h.spawnProcess).toHaveBeenCalledOnce();
    expect(h.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("starts and resumes workspace-write threads without exposing a broader sandbox", async () => {
    const h = harness();
    await start(h);
    const started = h.client.startThread({ cwd: "/repo", model: "gpt-5" });
    expect(h.outbound[2]).toEqual({ id: 2, method: "thread/start", params: { cwd: "/repo", model: "gpt-5", sandbox: "workspace-write", approvalPolicy: "on-request" } });
    h.reply(2, { thread: { id: "thread-1" } });
    await expect(started).resolves.toBe("thread-1");

    const resumed = h.client.resumeThread({ threadId: "thread-1", cwd: "/repo" });
    expect(h.outbound[3]).toEqual({ id: 3, method: "thread/resume", params: { threadId: "thread-1", cwd: "/repo", sandbox: "workspace-write", approvalPolicy: "on-request" } });
    h.reply(3, { thread: { id: "thread-1" } });
    await expect(resumed).resolves.toBe("thread-1");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("starts and interrupts turns with text input and workspace-write policy", async () => {
    const h = harness();
    await start(h);
    const turn = h.client.startTurn({ threadId: "thread-1", prompt: "fix it", cwd: "/repo", model: "gpt-5", reasoningEffort: "high" });
    expect(h.outbound[2]).toEqual({ id: 2, method: "turn/start", params: { threadId: "thread-1", input: [{ type: "text", text: "fix it" }], cwd: "/repo", model: "gpt-5", effort: "high", sandboxPolicy: { type: "workspaceWrite" } } });
    h.reply(2, { turn: { id: "turn-1" } });
    await expect(turn).resolves.toBe("turn-1");
    const interrupted = h.client.interruptTurn("thread-1", "turn-1");
    expect(h.outbound[3]).toEqual({ id: 3, method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" } });
    h.reply(3, {});
    await interrupted;
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("maps valid notifications, ignores malformed input, and unsubscribes", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    const unsubscribe = h.client.onEvent(listener);
    h.notify("item/agentMessage/delta", { threadId: "t", turnId: "v", itemId: "i", delta: "hello" });
    h.notify("item/agentMessage/delta", { threadId: "t", delta: 4 });
    h.notify("turn/completed", { threadId: "t", turn: { id: "v", status: "completed", items: [] } });
    h.notify("error", { threadId: "t", turnId: "v", willRetry: false, error: { message: "boom" } });
    h.notify("unknown", {});
    unsubscribe();
    h.notify("turn/completed", { threadId: "later", turn: { id: "v2", status: "completed", items: [] } });
    expect(listener.mock.calls.map(([event]) => event)).toEqual([
      { type: "text", threadId: "t", turnId: "v", text: "hello" },
      { type: "completed", threadId: "t", turnId: "v" }
    ]);
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("maps approval requests and responds with the schema decision payload", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    h.request("approval-1", "item/commandExecution/requestApproval", { threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1, command: "pnpm test", reason: "run tests" });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "approval", requestId: "approval-1", threadId: "t", turnId: "v", summary: "run tests: pnpm test" }));
    h.client.resolveApproval("approval-1", "accept");
    expect(h.outbound[2]).toEqual({ id: "approval-1", result: { decision: "accept" } });
    expect(() => h.client.resolveApproval("missing", "decline")).toThrow("Unknown approval request");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("keeps an approval pending when its response write throws so it can be retried", async () => {
    const h = harness();
    await start(h);
    h.request("approval-1", "item/commandExecution/requestApproval", {
      threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1
    });
    const transport = (h.client as unknown as {
      transport: { respond(id: string | number, result: unknown): void }
    }).transport;
    const originalRespond = transport.respond.bind(transport);
    vi.spyOn(transport, "respond")
      .mockImplementationOnce(() => { throw new Error("response write failed"); })
      .mockImplementation(originalRespond);

    expect(() => h.client.resolveApproval("approval-1", "accept")).toThrow("response write failed");
    expect(() => h.client.resolveApproval("approval-1", "accept")).not.toThrow();

    expect(h.outbound.at(-1)).toEqual({ id: "approval-1", result: { decision: "accept" } });
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("maps request_user_input and responds using question IDs", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    h.request(9, "item/tool/requestUserInput", { threadId: "t", turnId: "v", itemId: "i", questions: [{ id: "choice", header: "Mode", question: "Choose mode", options: [{ label: "Fast", description: "quick" }, { label: "Safe", description: "careful" }] }] });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "question", requestId: 9, threadId: "t", turnId: "v", prompt: "Choose mode", options: ["Fast", "Safe"] }));
    h.client.resolveQuestion(9, ["Safe"]);
    expect(h.outbound[2]).toEqual({ id: 9, result: { answers: { choice: { answers: ["Safe"] } } } });
    expect(() => h.client.resolveQuestion(9, ["Fast"])).toThrow("Unknown question request");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("keeps a question pending when its response write throws so it can be retried", async () => {
    const h = harness();
    await start(h);
    h.request("question-1", "item/tool/requestUserInput", {
      threadId: "t", turnId: "v", itemId: "i",
      questions: [{ id: "mode", header: "Mode", question: "Mode?" }]
    });
    const transport = (h.client as unknown as {
      transport: { respond(id: string | number, result: unknown): void }
    }).transport;
    const originalRespond = transport.respond.bind(transport);
    vi.spyOn(transport, "respond")
      .mockImplementationOnce(() => { throw new Error("response write failed"); })
      .mockImplementation(originalRespond);

    expect(() => h.client.resolveQuestion("question-1", { mode: ["safe"] })).toThrow("response write failed");
    expect(() => h.client.resolveQuestion("question-1", { mode: ["safe"] })).not.toThrow();

    expect(h.outbound.at(-1)).toEqual({
      id: "question-1", result: { answers: { mode: { answers: ["safe"] } } }
    });
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it.each(["exit", "error"])("cleans pending work and emits failures on process %s", async (kind) => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    const pending = h.client.startTurn({ threadId: "t", prompt: "wait" });
    const assertion = expect(pending).rejects.toThrow(kind === "exit" ? "exited" : "spawn failed");
    if (kind === "exit") h.child.emit("exit", 7, null);
    else h.child.emit("error", new Error("spawn failed"));
    await assertion;
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "failed", threadId: "t" }));
    expect(() => h.client.resolveApproval("anything", "accept")).toThrow("Unknown approval request");
    await h.client.stop();
  });

  it("maps every question including free text and secret metadata and accepts per-question answers", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    h.request("q", "item/tool/requestUserInput", {
      threadId: "t", turnId: "v", itemId: "i", questions: [
        { id: "mode", header: "Mode", question: "Mode?", options: [{ label: "Fast", description: "quick" }] },
        { id: "notes", header: "Notes", question: "Details?", options: null },
        { id: "token", header: "Token", question: "Secret?", isSecret: true, isOther: true }
      ]
    });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      type: "question",
      questions: [
        { id: "mode", prompt: "Mode?", options: ["Fast"], isSecret: false, isOther: false },
        { id: "notes", prompt: "Details?", isSecret: false, isOther: false },
        { id: "token", prompt: "Secret?", isSecret: true, isOther: true }
      ]
    }));
    h.client.resolveQuestion("q", { mode: ["Fast"], notes: ["hello"], token: ["private"] });
    expect(h.outbound.at(-1)).toEqual({ id: "q", result: { answers: {
      mode: { answers: ["Fast"] }, notes: { answers: ["hello"] }, token: { answers: ["private"] }
    } } });
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("rejects incomplete question maps and decisions unavailable for an approval kind", async () => {
    const h = harness(); await start(h);
    h.request("q", "item/tool/requestUserInput", { threadId: "t", turnId: "v", itemId: "i", questions: [
      { id: "one", header: "One", question: "One?" }, { id: "two", header: "Two", question: "Two?" }
    ] });
    expect(() => h.client.resolveQuestion("q", { one: ["yes"] })).toThrow("exactly one answer entry");
    h.request("a", "item/fileChange/requestApproval", { threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1, availableDecisions: ["decline"] });
    expect(() => h.client.resolveApproval("a", "accept")).toThrow("not available");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("clears pending requests when resolved externally or their turn terminates", async () => {
    const h = harness(); await start(h);
    h.request("a", "item/commandExecution/requestApproval", { threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1 });
    h.notify("serverRequest/resolved", { requestId: "a", threadId: "wrong" });
    h.client.resolveApproval("a", "decline");
    h.request("b", "item/commandExecution/requestApproval", { threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1 });
    h.notify("turn/completed", { threadId: "t", turn: { id: "v", status: "interrupted", items: [] } });
    expect(() => h.client.resolveApproval("b", "decline")).toThrow("Unknown approval request");
    h.request("c", "item/commandExecution/requestApproval", { threadId: "t", turnId: "w", itemId: "i", startedAtMs: 1 });
    h.notify("serverRequest/resolved", { requestId: "c", threadId: "t" });
    expect(() => h.client.resolveApproval("c", "decline")).toThrow("Unknown approval request");
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("responds to unknown and malformed server requests with JSON-RPC errors", async () => {
    const h = harness(); await start(h);
    h.request(30, "future/method", {});
    h.request(31, "item/tool/requestUserInput", { threadId: "t" });
    expect(h.outbound.slice(-2)).toEqual([
      { id: 30, error: { code: -32601, message: "Method not found: future/method" } },
      { id: 31, error: { code: -32602, message: "Invalid params for item/tool/requestUserInput" } }
    ]);
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("does not resurrect a turn completed in the same chunk as its start response", async () => {
    const h = harness(); await start(h); const listener = vi.fn(); h.client.onEvent(listener);
    const turn = h.client.startTurn({ threadId: "t", prompt: "go" });
    h.child.stdout.write('{"id":2,"result":{"turn":{"id":"v"}}}\n{"method":"turn/completed","params":{"threadId":"t","turn":{"id":"v","status":"completed","items":[]}}}\n');
    await expect(turn).resolves.toBe("v");
    h.child.emit("exit", 1, null);
    expect(listener.mock.calls.map(([e]) => e)).toEqual([{ type: "completed", threadId: "t", turnId: "v" }]);
  });

  it("does not activate a turn when stop begins after its response but before continuation", async () => {
    const h = harness(); await start(h); const listener = vi.fn(); h.client.onEvent(listener);
    const turn = h.client.startTurn({ threadId: "t", prompt: "go" });
    h.reply(2, { turn: { id: "v" } });
    const stopping = h.client.stop();
    await expect(turn).rejects.toThrow("connection changed");
    h.child.emit("exit", 0, null);
    await stopping;
    expect(listener).not.toHaveBeenCalled();
  });

  it("ignores retrying errors and emits one strict terminal event", async () => {
    const h = harness(); await start(h); const listener = vi.fn(); h.client.onEvent(listener);
    h.notify("error", { threadId: "t", turnId: "v", willRetry: true, error: { message: "retry" } });
    h.notify("turn/completed", { threadId: "t", turn: { id: "v", status: "inProgress", items: [] } });
    h.notify("turn/completed", { threadId: "t", turn: { id: "v", status: "failed", items: [], error: { message: "final" } } });
    h.notify("error", { threadId: "t", turnId: "v", willRetry: false, error: { message: "duplicate" } });
    expect(listener.mock.calls.map(([e]) => e)).toEqual([{ type: "failed", threadId: "t", turnId: "v", message: "final" }]);
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("waits for exit on stop, escalates after timeout, handles kill false, and blocks overlapping restart", async () => {
    vi.useFakeTimers();
    const h = harness(); await start(h); h.child.kill.mockReturnValueOnce(false);
    const stopping = h.client.stop();
    expect(() => h.client.start()).toThrow("stopping");
    expect(h.child.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(10);
    expect(h.child.kill).toHaveBeenCalledWith("SIGKILL");
    h.child.emit("exit", null, "SIGKILL");
    await stopping;
    vi.useRealTimers();
  });

  it("cleans up when stdout closes and honors a configured executable", async () => {
    const child = new FakeProcess(); const spawnProcess = vi.fn(() => child);
    const client = new CodexAppServerClient({ spawnProcess, executable: "/bin/codex" });
    const pending = client.start();
    expect(spawnProcess).toHaveBeenCalledWith("/bin/codex", ["app-server", "--listen", "stdio://"], { shell: false });
    child.stdout.emit("close");
    await expect(pending).rejects.toThrow("input stream closed");
    child.emit("exit", 1, null);
  });

  it("keeps the child terminating after stdout closes until its real exit", async () => {
    const h = harness(); await start(h);
    h.child.stdout.emit("close");
    const stopping = h.client.stop();
    let stopped = false; void stopping.then(() => { stopped = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    expect(() => h.client.start()).toThrow("stopping");
    expect(h.child.kill).toHaveBeenCalledWith("SIGTERM");
    h.child.emit("exit", 1, null);
    await stopping;
  });

  it("waits for initialize rejection before allowing a fresh generation", async () => {
    const first = new FakeProcess(); const second = new FakeProcess();
    const spawnProcess = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const client = new CodexAppServerClient({ spawnProcess, stopTimeoutMs: 10 });
    const starting = client.start();
    const stopping = client.stop();
    first.emit("exit", 0, null);
    await stopping;
    await expect(starting).rejects.toThrow(/stopped|exited/);
    const restarted = client.start();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    second.stdout.write('{"id":1,"result":{}}\n');
    await restarted;
    const finalStop = client.stop(); second.emit("exit", 0, null); await finalStop;
  });

  it("reports every independently pending turn when the child exits", async () => {
    const h = harness(); await start(h); const listener = vi.fn(); h.client.onEvent(listener);
    const one = h.client.startTurn({ threadId: "thread-a", prompt: "one" });
    const two = h.client.startTurn({ threadId: "thread-b", prompt: "two" });
    h.child.emit("exit", 2, null);
    await expect(one).rejects.toThrow("exited"); await expect(two).rejects.toThrow("exited");
    expect(listener.mock.calls.map(([event]) => event.threadId).sort()).toEqual(["thread-a", "thread-b"]);
  });

  it("intersects structured available decisions without adding permissions", async () => {
    const h = harness(); await start(h); const listener = vi.fn(); h.client.onEvent(listener);
    h.request("a", "item/commandExecution/requestApproval", {
      threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1,
      availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["allow"] } }, "decline"]
    });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ availableDecisions: ["decline"] }));
    expect(() => h.client.resolveApproval("a", "accept")).toThrow("not available");
    h.client.resolveApproval("a", "decline");
    expect(h.outbound.at(-1)).toEqual({ id: "a", result: { decision: "decline" } });
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });

  it("bounds recently terminal turns while retaining the completion race window", async () => {
    const h = harness(); await start(h);
    for (let index = 0; index < 1_100; index++)
      h.notify("turn/completed", { threadId: "t", turn: { id: `v-${index}`, status: "completed", items: [] } });
    const internals = h.client as unknown as { terminalTurns: Set<string> };
    expect(internals.terminalTurns.size).toBeLessThanOrEqual(1_000);
    expect(internals.terminalTurns.has("v-1099")).toBe(true);
    const stopping = h.client.stop(); h.child.emit("exit", 0, null); await stopping;
  });
});
