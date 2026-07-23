import { PassThrough, Writable } from "node:stream";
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

class ControlledWritable extends Writable {
  readonly chunks: string[] = [];
  private callbacks: Array<() => void> = [];

  constructor() {
    super({ highWaterMark: 1 });
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.chunks.push(chunk.toString());
    this.callbacks.push(callback);
  }

  release(): void {
    this.callbacks.shift()?.();
  }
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

  it.each(["input", "output"] as const)("rejects pending requests when the %s stream closes", async (side) => {
    const { input, output, transport } = createHarness();
    const pending = transport.request("pending");
    const assertion = expect(pending).rejects.toThrow(`${side} stream closed`);

    (side === "input" ? input : output).emit("close");

    await assertion;
  });

  it("guards late stream errors after close and removes guards after physical close", () => {
    const { input, output, transport } = createHarness();

    transport.close();

    expect(() => output.emit("error", new Error("late EPIPE"))).not.toThrow();
    expect(() => input.emit("error", new Error("late read error"))).not.toThrow();
    input.emit("close");
    output.emit("close");
    expect(input.listenerCount("error")).toBe(0);
    expect(output.listenerCount("error")).toBe(0);
  });

  it("queues frames during backpressure and flushes them in order on drain", async () => {
    const input = new PassThrough();
    const output = new ControlledWritable();
    const transport = new JsonRpcTransport(input, output, { debug: () => undefined });

    const one = transport.request("one").catch(() => undefined);
    const two = transport.request("two").catch(() => undefined);
    const three = transport.request("three").catch(() => undefined);
    expect(output.chunks).toEqual(['{"id":1,"method":"one"}\n']);

    output.release();
    await tick();
    expect(output.chunks).toEqual([
      '{"id":1,"method":"one"}\n',
      '{"id":2,"method":"two"}\n'
    ]);

    output.release();
    await tick();
    expect(output.chunks).toEqual([
      '{"id":1,"method":"one"}\n',
      '{"id":2,"method":"two"}\n',
      '{"id":3,"method":"three"}\n'
    ]);
    transport.close();
    await Promise.all([one, two, three]);
  });

  it("clears queued frames and drain listeners when closed under backpressure", async () => {
    const input = new PassThrough();
    const output = new ControlledWritable();
    const transport = new JsonRpcTransport(input, output, { debug: () => undefined });
    const one = transport.request("one");
    const two = transport.request("two");
    const oneAssertion = expect(one).rejects.toThrow("stopped");
    const twoAssertion = expect(two).rejects.toThrow("stopped");

    transport.close(new Error("stopped"));
    output.release();
    await tick();

    await oneAssertion;
    await twoAssertion;
    expect(output.chunks).toEqual(['{"id":1,"method":"one"}\n']);
    expect(output.listenerCount("drain")).toBe(0);
  });

  it("closes instead of throwing when a queued write fails during drain", async () => {
    const input = new PassThrough();
    const output = new ControlledWritable();
    const transport = new JsonRpcTransport(input, output, { debug: () => undefined });
    const one = transport.request("one");
    const two = transport.request("two");
    const oneAssertion = expect(one).rejects.toThrow("EPIPE during drain");
    const twoAssertion = expect(two).rejects.toThrow("EPIPE during drain");
    output.write = vi.fn(() => {
      throw new Error("EPIPE during drain");
    }) as unknown as typeof output.write;

    expect(() => output.emit("drain")).not.toThrow();

    await oneAssertion;
    await twoAssertion;
  });

  it("does not send a queued request after it times out under backpressure", async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const output = new ControlledWritable();
    const transport = new JsonRpcTransport(input, output, { debug: () => undefined });
    const blocking = transport.request("blocking", undefined, 1_000);
    const timedOut = transport.request("side-effect", undefined, 10);
    const timeoutAssertion = expect(timedOut).rejects.toThrow("timed out after 10ms");

    await vi.advanceTimersByTimeAsync(10);
    await timeoutAssertion;
    output.release();
    await vi.advanceTimersByTimeAsync(0);

    expect(output.chunks).toEqual(['{"id":1,"method":"blocking"}\n']);
    transport.close();
    await expect(blocking).rejects.toThrow("transport closed");
  });

  it("processes a final response without a newline before input end", async () => {
    const { input, transport } = createHarness();
    const response = transport.request<string>("tail");

    input.end('{"id":1,"result":"ok"}');

    await expect(response).resolves.toBe("ok");
  });

  it("reports a malformed final frame before input end closes the transport", async () => {
    const { input, transport } = createHarness();
    const protocolError = vi.fn();
    transport.onProtocolError(protocolError);
    const pending = transport.request("tail");
    const assertion = expect(pending).rejects.toThrow("input stream ended");

    input.end("{bad tail");

    await assertion;
    expect(protocolError).toHaveBeenCalledOnce();
  });

  it("reports invalid response shapes and keeps the request pending for a valid response", async () => {
    const { input, transport } = createHarness();
    const protocolError = vi.fn();
    transport.onProtocolError(protocolError);
    const response = transport.request<string>("strict-response");

    input.write('{"id":1}\n');
    input.write('{"id":1,"result":"wrong","error":{"code":1,"message":"wrong"}}\n');
    input.write('{"id":1,"error":"wrong"}\n');
    input.write('{"id":1,"result":"right"}\n');

    expect(protocolError).toHaveBeenCalledTimes(3);
    await expect(response).resolves.toBe("right");
    transport.close();
  });

  it("clears all subscriber collections on close", () => {
    const { transport } = createHarness();
    transport.onNotification(() => undefined);
    transport.onRequest(() => undefined);
    transport.onProtocolError(() => undefined);

    transport.close();

    const internals = transport as unknown as {
      notificationListeners: Set<unknown>;
      requestListeners: Set<unknown>;
      protocolErrorListeners: Set<unknown>;
    };
    expect(internals.notificationListeners.size).toBe(0);
    expect(internals.requestListeners.size).toBe(0);
    expect(internals.protocolErrorListeners.size).toBe(0);
  });

  it("notifies close subscribers once with the closing error", () => {
    const { input, transport } = createHarness();
    const listener = vi.fn();
    const unsubscribe = transport.onClose(listener);
    const reason = new Error("server gone");

    transport.close(reason);
    input.emit("close");

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(reason);
    unsubscribe();
  });
});
