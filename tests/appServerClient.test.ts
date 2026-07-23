import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../src/main/codex/appServerClient";
import type { SpawnedProcessLike } from "../src/main/codex/types";

class FakeProcess extends EventEmitter implements SpawnedProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
}

function harness() {
  const child = new FakeProcess();
  const spawnProcess = vi.fn(() => child);
  const client = new CodexAppServerClient({ spawnProcess });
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
  expect(h.spawnProcess).toHaveBeenCalledWith("codex", ["app-server", "--listen", "stdio://"]);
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
  it("initializes once, uses fixed app-server arguments, and stops idempotently", async () => {
    const h = harness();
    const first = h.client.start();
    const second = h.client.start();
    h.reply(1, { codexHome: "/codex", platformFamily: "unix", platformOs: "macos", userAgent: "codex" });
    await Promise.all([first, second]);
    await h.client.stop();
    await h.client.stop();
    expect(h.spawnProcess).toHaveBeenCalledOnce();
    expect(h.child.kill).toHaveBeenCalledOnce();
  });

  it("starts and resumes workspace-write threads without exposing a broader sandbox", async () => {
    const h = harness();
    await start(h);
    const started = h.client.startThread({ cwd: "/repo", model: "gpt-5" });
    expect(h.outbound[2]).toEqual({ id: 2, method: "thread/start", params: { cwd: "/repo", model: "gpt-5", sandbox: "workspace-write" } });
    h.reply(2, { thread: { id: "thread-1" } });
    await expect(started).resolves.toBe("thread-1");

    const resumed = h.client.resumeThread({ threadId: "thread-1", cwd: "/repo" });
    expect(h.outbound[3]).toEqual({ id: 3, method: "thread/resume", params: { threadId: "thread-1", cwd: "/repo", sandbox: "workspace-write" } });
    h.reply(3, { thread: { id: "thread-1" } });
    await expect(resumed).resolves.toBe("thread-1");
    await h.client.stop();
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
    await h.client.stop();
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
      { type: "completed", threadId: "t", turnId: "v" },
      { type: "failed", threadId: "t", turnId: "v", message: "boom" }
    ]);
    await h.client.stop();
  });

  it("maps approval requests and responds with the schema decision payload", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    h.request("approval-1", "item/commandExecution/requestApproval", { threadId: "t", turnId: "v", itemId: "i", startedAtMs: 1, command: "pnpm test", reason: "run tests" });
    expect(listener).toHaveBeenCalledWith({ type: "approval", requestId: "approval-1", threadId: "t", turnId: "v", summary: "run tests: pnpm test" });
    h.client.resolveApproval("approval-1", "accept");
    expect(h.outbound[2]).toEqual({ id: "approval-1", result: { decision: "accept" } });
    expect(() => h.client.resolveApproval("missing", "decline")).toThrow("Unknown approval request");
    await h.client.stop();
  });

  it("maps request_user_input and responds using question IDs", async () => {
    const h = harness();
    await start(h);
    const listener = vi.fn();
    h.client.onEvent(listener);
    h.request(9, "item/tool/requestUserInput", { threadId: "t", turnId: "v", itemId: "i", questions: [{ id: "choice", header: "Mode", question: "Choose mode", options: [{ label: "Fast", description: "quick" }, { label: "Safe", description: "careful" }] }] });
    expect(listener).toHaveBeenCalledWith({ type: "question", requestId: 9, threadId: "t", turnId: "v", prompt: "Choose mode", options: ["Fast", "Safe"] });
    h.client.resolveQuestion(9, ["Safe"]);
    expect(h.outbound[2]).toEqual({ id: 9, result: { answers: { choice: { answers: ["Safe"] } } } });
    expect(() => h.client.resolveQuestion(9, ["Fast"])).toThrow("Unknown question request");
    await h.client.stop();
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
});
