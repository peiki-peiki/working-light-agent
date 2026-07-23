import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcError, JsonRpcTransport } from "../src/main/codex/rpcTransport";

function createHarness(debug: (message: string) => void = () => undefined) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new JsonRpcTransport(input, output, { debug });
  const written: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => written.push(chunk));
  return { input, output, transport, written };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("JsonRpcTransport", () => {
  it("writes newline-delimited requests with increasing IDs", () => {
    const { transport, written } = createHarness();

    void transport.request("thread/start", { cwd: "/repo" }).catch(() => undefined);
    void transport.request("thread/resume").catch(() => undefined);

    expect(written.join("")).toBe(
      '{"id":1,"method":"thread/start","params":{"cwd":"/repo"}}\n' +
        '{"id":2,"method":"thread/resume"}\n'
    );
    transport.close();
  });

  it("parses a response and resolves its matching request", async () => {
    const { input, transport } = createHarness();
    const result = transport.request<{ threadId: string }>("thread/start");

    input.write('{"id":1,"result":{"threadId":"t1"}}\n');

    await expect(result).resolves.toEqual({ threadId: "t1" });
    transport.close();
  });

  it("dispatches notifications and supports unsubscribe", () => {
    const { input, transport } = createHarness();
    const listener = vi.fn();
    const unsubscribe = transport.onNotification(listener);

    input.write('{"method":"turn/started","params":{"turnId":"a"}}\n');
    unsubscribe();
    input.write('{"method":"turn/completed","params":{"turnId":"a"}}\n');

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith("turn/started", { turnId: "a" });
    transport.close();
  });

  it("dispatches server requests with string, numeric zero, and empty string IDs", () => {
    const { input, transport } = createHarness();
    const listener = vi.fn();
    const unsubscribe = transport.onRequest(listener);

    input.write('{"id":"req-1","method":"approval","params":{"kind":"shell"}}\n');
    input.write('{"id":0,"method":"zero"}\n');
    input.write('{"id":"","method":"empty"}\n');
    unsubscribe();
    input.write('{"id":2,"method":"ignored"}\n');

    expect(listener.mock.calls).toEqual([
      ["req-1", "approval", { kind: "shell" }],
      [0, "zero", undefined],
      ["", "empty", undefined]
    ]);
    transport.close();
  });

  it("rejects error responses with their JSON-RPC code and message", async () => {
    const { input, transport } = createHarness();
    const result = transport.request("thread/start");

    input.write('{"id":1,"error":{"code":-32602,"message":"invalid params"}}\n');

    await expect(result).rejects.toMatchObject<JsonRpcError>({
      name: "JsonRpcError",
      code: -32602,
      message: "invalid params"
    });
    transport.close();
  });

  it("uses a 30 second default timeout and accepts a custom timeout", async () => {
    vi.useFakeTimers();
    const first = createHarness();
    const defaultTimeout = first.transport.request("slow/default");
    const defaultAssertion = expect(defaultTimeout).rejects.toThrow("timed out after 30000ms");
    await vi.advanceTimersByTimeAsync(30_000);
    await defaultAssertion;
    first.transport.close();

    const second = createHarness();
    const customTimeout = second.transport.request("slow/custom", undefined, 15);
    const customAssertion = expect(customTimeout).rejects.toThrow("timed out after 15ms");
    await vi.advanceTimersByTimeAsync(15);
    await customAssertion;
    second.transport.close();
  });

  it("rejects every pending request on close and rejects new requests immediately", async () => {
    const { transport } = createHarness();
    const one = transport.request("one");
    const two = transport.request("two");
    const reason = new Error("process exited");

    transport.close(reason);
    transport.close(new Error("ignored"));

    await expect(one).rejects.toBe(reason);
    await expect(two).rejects.toBe(reason);
    await expect(transport.request("three")).rejects.toBe(reason);
  });

  it("serializes successful and error responses", () => {
    const { transport, written } = createHarness();

    transport.respond("approval-1", { decision: "accept" });
    transport.respondError(0, -32001, "denied");

    expect(written.join("")).toBe(
      '{"id":"approval-1","result":{"decision":"accept"}}\n' +
        '{"id":0,"error":{"code":-32001,"message":"denied"}}\n'
    );
    transport.close();
  });

  it("ignores unknown response IDs and records a debug message", () => {
    const debug = vi.fn();
    const { input, transport } = createHarness(debug);

    input.write('{"id":999,"result":"late"}\n');

    expect(debug).toHaveBeenCalledWith("Ignoring JSON-RPC response for unknown id: 999");
    transport.close();
  });

  it("reports malformed JSON without throwing and continues with later lines", async () => {
    const { input, transport } = createHarness();
    const listener = vi.fn();
    transport.onProtocolError(listener);
    const response = transport.request<string>("valid-after-error");

    expect(() => input.write('{not json}\n{"id":1,"result":"ok"}\n')).not.toThrow();

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0]).toBeInstanceOf(Error);
    await expect(response).resolves.toBe("ok");
    transport.close();
  });

  it("parses chunked input and multiple lines in one chunk", async () => {
    const { input, transport } = createHarness();
    const notifications = vi.fn();
    transport.onNotification(notifications);
    const response = transport.request<string>("chunked");

    input.write('{"method":"progress","params":');
    input.write('{"percent":50}}\n{"id":1,"result":"done"}\n');

    expect(notifications).toHaveBeenCalledWith("progress", { percent: 50 });
    await expect(response).resolves.toBe("done");
    transport.close();
  });

  it("closes and rejects pending requests when the write stream errors", async () => {
    const { output, transport } = createHarness();
    const pending = transport.request("before-error");
    const assertion = expect(pending).rejects.toThrow("broken pipe");

    output.emit("error", new Error("broken pipe"));
    await tick();

    await assertion;
    await expect(transport.request("after-error")).rejects.toThrow("broken pipe");
  });
});
