import type { Readable, Writable } from "node:stream";

type RpcId = string | number;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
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

  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly requestListeners = new Set<
    (id: RpcId, method: string, params: unknown) => void
  >();
  private readonly protocolErrorListeners = new Set<(error: Error) => void>();
  private readonly debug: (message: string) => void;
  private nextId = 1;
  private buffer = "";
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
    output.on("error", this.handleStreamError);
  }

  request<T>(method: string, params?: unknown, timeoutMs = JsonRpcTransport.DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }

    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request ${id} (${method}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timeout });
    });

    if (!this.write({ id, method, ...(params === undefined ? {} : { params }) })) {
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

  close(error: Error = new Error("JSON-RPC transport closed")): void {
    if (this.closedError) return;
    this.closedError = error;

    this.input.off("data", this.handleData);
    this.input.off("error", this.handleStreamError);
    this.input.off("end", this.handleInputEnd);
    this.output.off("error", this.handleStreamError);

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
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
    this.close(new Error("JSON-RPC input stream ended"));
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

    this.pending.delete(id);
    clearTimeout(pending.timeout);
    if (value.error && typeof value.error === "object") {
      const rpcError = value.error as Record<string, unknown>;
      const code = typeof rpcError.code === "number" ? rpcError.code : -32603;
      const message = typeof rpcError.message === "string" ? rpcError.message : "JSON-RPC error";
      pending.reject(new JsonRpcError(code, message));
    } else {
      pending.resolve(value.result);
    }
  }

  private write(message: Record<string, unknown>): boolean {
    if (this.closedError) return false;
    if (!this.output.writable || this.output.destroyed) {
      this.close(new Error("JSON-RPC output stream is not writable"));
      return false;
    }
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (cause) {
      this.close(cause instanceof Error ? cause : new Error(String(cause)));
      return false;
    }
  }
}
