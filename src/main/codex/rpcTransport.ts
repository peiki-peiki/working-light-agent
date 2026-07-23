import type { Readable, Writable } from "node:stream";

type RpcId = string | number;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface QueuedFrame {
  frame: string;
  requestId?: RpcId;
}

interface TransportOptions {
  debug?: (message: string) => void;
}

export class JsonRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export class JsonRpcTransport {
  private static readonly DEFAULT_TIMEOUT_MS = 30_000;
  private static readonly MAX_QUEUED_FRAMES = 1_000;

  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly requestListeners = new Set<
    (id: RpcId, method: string, params: unknown) => void
  >();
  private readonly protocolErrorListeners = new Set<(error: Error) => void>();
  private readonly closeListeners = new Set<(error: Error) => void>();
  private readonly debug: (message: string) => void;
  private nextId = 1;
  private buffer = "";
  private blocked = false;
  private readonly queuedFrames: QueuedFrame[] = [];
  private closedError: Error | undefined;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    options: TransportOptions = {}
  ) {
    this.debug = options.debug ?? console.debug;
    input.setEncoding("utf8");
    input.on("data", this.handleData);
    input.on("error", this.handleStreamError);
    input.on("end", this.handleInputEnd);
    input.on("close", this.handleInputClose);
    output.on("error", this.handleStreamError);
    output.on("close", this.handleOutputClose);
  }

  request<T>(method: string, params?: unknown, timeoutMs = JsonRpcTransport.DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }

    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        this.removeQueuedRequest(id);
        reject(new Error(`JSON-RPC request ${id} (${method}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timeout });
    });

    if (!this.write({ id, method, ...(params === undefined ? {} : { params }) }, id)) {
      return promise;
    }
    return promise;
  }

  respond(id: RpcId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onRequest(listener: (id: RpcId, method: string, params: unknown) => void): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  onProtocolError(listener: (error: Error) => void): () => void {
    this.protocolErrorListeners.add(listener);
    return () => this.protocolErrorListeners.delete(listener);
  }

  onClose(listener: (error: Error) => void): () => void {
    if (this.closedError) {
      listener(this.closedError);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(error: Error = new Error("JSON-RPC transport closed")): void {
    this.finishClose(error);
  }

  private finishClose(error: Error, physicallyClosed?: Readable | Writable): void {
    if (this.closedError) return;
    this.closedError = error;

    this.input.off("data", this.handleData);
    this.input.off("error", this.handleStreamError);
    this.input.off("end", this.handleInputEnd);
    this.input.off("close", this.handleInputClose);
    this.output.off("error", this.handleStreamError);
    this.output.off("close", this.handleOutputClose);
    this.output.off("drain", this.handleDrain);
    this.blocked = false;
    this.queuedFrames.length = 0;

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(error);
    this.notificationListeners.clear();
    this.requestListeners.clear();
    this.protocolErrorListeners.clear();
    this.closeListeners.clear();

    if (physicallyClosed !== this.input) this.installLateErrorGuard(this.input);
    if (
      physicallyClosed !== this.output &&
      (this.output as unknown as object) !== (this.input as unknown as object)
    ) {
      this.installLateErrorGuard(this.output);
    }
  }

  private readonly handleData = (chunk: string | Buffer): void => {
    this.buffer += chunk.toString();
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) this.handleLine(line);
      newline = this.buffer.indexOf("\n");
    }
  };

  private readonly handleStreamError = (error: Error): void => {
    this.close(error);
  };

  private readonly handleInputEnd = (): void => {
    const tail = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    if (tail.trim()) this.handleLine(tail);
    this.finishClose(new Error("JSON-RPC input stream ended"));
  };

  private readonly handleInputClose = (): void => {
    this.finishClose(new Error("JSON-RPC input stream closed"), this.input);
  };

  private readonly handleOutputClose = (): void => {
    this.finishClose(new Error("JSON-RPC output stream closed"), this.output);
  };

  private readonly handleDrain = (): void => {
    this.blocked = false;
    while (!this.closedError && !this.blocked && this.queuedFrames.length > 0) {
      const queued = this.queuedFrames.shift();
      if (queued !== undefined) this.writeFrame(queued.frame);
    }
  };

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (cause) {
      const detail = cause instanceof Error ? ` (${cause.message})` : "";
      const error = new Error(`Invalid JSON-RPC message: ${line}${detail}`);
      for (const listener of this.protocolErrorListeners) listener(error);
      return;
    }

    if (!message || typeof message !== "object") return;
    const value = message as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(value, "id");
    const id = value.id;
    const validId = typeof id === "string" || typeof id === "number";

    if (typeof value.method === "string") {
      if (hasId && validId) {
        for (const listener of this.requestListeners) listener(id, value.method, value.params);
      } else if (!hasId) {
        for (const listener of this.notificationListeners) listener(value.method, value.params);
      }
      return;
    }

    if (!hasId || !validId) return;
    const pending = this.pending.get(id);
    if (!pending) {
      this.debug(`Ignoring JSON-RPC response for unknown id: ${String(id)}`);
      return;
    }

    const hasResult = Object.prototype.hasOwnProperty.call(value, "result");
    const hasError = Object.prototype.hasOwnProperty.call(value, "error");
    const rpcError = value.error;
    const validError =
      hasError &&
      rpcError !== null &&
      typeof rpcError === "object" &&
      typeof (rpcError as Record<string, unknown>).code === "number" &&
      typeof (rpcError as Record<string, unknown>).message === "string";
    if (hasResult === hasError || (hasError && !validError)) {
      this.reportProtocolError(new Error(`Invalid JSON-RPC response for id: ${String(id)}`));
      return;
    }

    this.pending.delete(id);
    clearTimeout(pending.timeout);
    if (validError) {
      const rpcError = value.error as Record<string, unknown>;
      pending.reject(new JsonRpcError(rpcError.code as number, rpcError.message as string));
    } else {
      pending.resolve(value.result);
    }
  }

  private write(message: Record<string, unknown>, requestId?: RpcId): boolean {
    if (this.closedError) return false;
    try {
      const frame = `${JSON.stringify(message)}\n`;
      if (this.blocked) {
        if (this.queuedFrames.length >= JsonRpcTransport.MAX_QUEUED_FRAMES) {
          this.finishClose(new Error("JSON-RPC output queue limit exceeded"));
          return false;
        }
        this.queuedFrames.push({ frame, requestId });
        return true;
      }
      return this.writeFrame(frame);
    } catch (cause) {
      this.finishClose(cause instanceof Error ? cause : new Error(String(cause)));
      return false;
    }
  }

  private writeFrame(frame: string): boolean {
    if (!this.output.writable || this.output.destroyed) {
      this.finishClose(new Error("JSON-RPC output stream is not writable"));
      return false;
    }
    try {
      if (!this.output.write(frame)) {
        this.blocked = true;
        this.output.once("drain", this.handleDrain);
      }
      return true;
    } catch (cause) {
      this.finishClose(cause instanceof Error ? cause : new Error(String(cause)));
      return false;
    }
  }

  private reportProtocolError(error: Error): void {
    for (const listener of this.protocolErrorListeners) listener(error);
  }

  private removeQueuedRequest(id: RpcId): void {
    const index = this.queuedFrames.findIndex((queued) => queued.requestId === id);
    if (index >= 0) this.queuedFrames.splice(index, 1);
  }

  private installLateErrorGuard(stream: Readable | Writable): void {
    if (stream.closed) return;
    const ignoreError = (): void => undefined;
    const removeGuard = (): void => {
      stream.off("error", ignoreError);
      stream.off("close", removeGuard);
    };
    stream.on("error", ignoreError);
    stream.once("close", removeGuard);
  }
}
