import { spawn } from "node:child_process";
import { JsonRpcTransport } from "./rpcTransport";
import type {
  ApprovalDecision,
  CodexManagedEvent,
  ResumeThreadOptions,
  RpcId,
  SpawnedProcessLike,
  SpawnProcess,
  StartThreadOptions,
  StartTurnOptions
} from "./types";

interface ClientOptions {
  spawnProcess?: SpawnProcess;
}
interface PendingQuestion {
  questionIds: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

export class CodexAppServerClient {
  private readonly spawnProcess: SpawnProcess;
  private readonly listeners = new Set<(event: CodexManagedEvent) => void>();
  private readonly approvals = new Set<RpcId>();
  private readonly questions = new Map<RpcId, PendingQuestion>();
  private readonly activeTurns = new Map<string, string>();
  private readonly pendingTurnThreads = new Set<string>();
  private child?: SpawnedProcessLike;
  private transport?: JsonRpcTransport;
  private starting?: Promise<void>;
  private stopping = false;

  constructor(options: ClientOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? ((command, args) => spawn(command, [...args]));
  }

  start(): Promise<void> {
    if (this.transport && !this.starting) return Promise.resolve();
    if (this.starting) return this.starting;
    this.stopping = false;
    const child = this.spawnProcess("codex", ["app-server", "--listen", "stdio://"]);
    this.child = child;
    const transport = new JsonRpcTransport(child.stdout, child.stdin, { debug: () => undefined });
    this.transport = transport;
    transport.onNotification(this.handleNotification);
    transport.onRequest(this.handleRequest);
    child.on("exit", this.handleExit);
    child.on("error", this.handleProcessError);
    child.stderr.on("data", this.ignoreStderr);

    const initialization = transport.request("initialize", {
      clientInfo: { name: "code-agent-traffic-light", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    }).then(() => {
      if (this.transport !== transport || this.child !== child) throw new Error("Codex app-server stopped during initialization");
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    }).catch((error: unknown) => {
      this.cleanup(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }).finally(() => {
      if (this.starting === initialization) this.starting = undefined;
    });
    this.starting = initialization;
    return initialization;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.cleanup(new Error("Codex app-server stopped"));
    child.kill();
  }

  async startThread(options: StartThreadOptions): Promise<string> {
    const response = await this.requireTransport().request<unknown>("thread/start", {
      cwd: options.cwd,
      ...(options.model ? { model: options.model } : {}),
      sandbox: "workspace-write"
    });
    return this.readThreadId(response, "thread/start");
  }

  async resumeThread(options: ResumeThreadOptions): Promise<string> {
    const response = await this.requireTransport().request<unknown>("thread/resume", {
      threadId: options.threadId,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.model ? { model: options.model } : {}),
      sandbox: "workspace-write"
    });
    return this.readThreadId(response, "thread/resume");
  }

  async startTurn(options: StartTurnOptions): Promise<string> {
    this.pendingTurnThreads.add(options.threadId);
    try {
      const response = await this.requireTransport().request<unknown>("turn/start", {
        threadId: options.threadId,
        input: [{ type: "text", text: options.prompt }],
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
        sandboxPolicy: { type: "workspaceWrite" }
      });
      const turnId = this.readTurnId(response, "turn/start");
      this.activeTurns.set(turnId, options.threadId);
      return turnId;
    } finally {
      this.pendingTurnThreads.delete(options.threadId);
    }
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.requireTransport().request("turn/interrupt", { threadId, turnId });
  }

  resolveApproval(requestId: RpcId, decision: ApprovalDecision): void {
    if (!this.approvals.delete(requestId)) throw new Error(`Unknown approval request: ${String(requestId)}`);
    this.requireTransport().respond(requestId, { decision });
  }

  resolveQuestion(requestId: RpcId, answers: string[]): void {
    const pending = this.questions.get(requestId);
    if (!pending) throw new Error(`Unknown question request: ${String(requestId)}`);
    this.questions.delete(requestId);
    this.requireTransport().respond(requestId, {
      answers: Object.fromEntries(pending.questionIds.map((id) => [id, { answers }]))
    });
  }

  onEvent(listener: (event: CodexManagedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private requireTransport(): JsonRpcTransport {
    if (!this.transport || this.starting) throw new Error("Codex app-server is not started");
    return this.transport;
  }

  private readThreadId(response: unknown, method: string): string {
    if (isRecord(response) && isRecord(response.thread) && isString(response.thread.id)) return response.thread.id;
    throw new Error(`Invalid ${method} response`);
  }

  private readTurnId(response: unknown, method: string): string {
    if (isRecord(response) && isRecord(response.turn) && isString(response.turn.id)) return response.turn.id;
    throw new Error(`Invalid ${method} response`);
  }

  private readonly handleNotification = (method: string, params: unknown): void => {
    if (!isRecord(params)) return;
    if (method === "item/agentMessage/delta") {
      if (isString(params.threadId) && isString(params.turnId) && isString(params.delta)) {
        this.emit({ type: "text", threadId: params.threadId, turnId: params.turnId, text: params.delta });
      }
      return;
    }
    if (method === "turn/completed") {
      if (!isString(params.threadId) || !isRecord(params.turn) || !isString(params.turn.id)) return;
      this.activeTurns.delete(params.turn.id);
      const error = params.turn.error;
      if (params.turn.status === "failed" && isRecord(error) && isString(error.message)) {
        this.emit({ type: "failed", threadId: params.threadId, turnId: params.turn.id, message: error.message });
      } else {
        this.emit({ type: "completed", threadId: params.threadId, turnId: params.turn.id });
      }
      return;
    }
    if (method === "error" && isString(params.threadId) && isString(params.turnId) && isRecord(params.error) && isString(params.error.message)) {
      this.emit({ type: "failed", threadId: params.threadId, turnId: params.turnId, message: params.error.message });
    }
  };

  private readonly handleRequest = (id: RpcId, method: string, params: unknown): void => {
    if (!isRecord(params) || !isString(params.threadId) || !isString(params.turnId)) return;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      this.approvals.add(id);
      const command = isString(params.command) ? params.command : undefined;
      const reason = isString(params.reason) ? params.reason : undefined;
      const summary = reason && command ? `${reason}: ${command}` : reason ?? command ?? "Codex approval required";
      this.emit({ type: "approval", requestId: id, threadId: params.threadId, turnId: params.turnId, summary });
      return;
    }
    if (method !== "item/tool/requestUserInput" || !Array.isArray(params.questions) || params.questions.length === 0) return;
    const valid = params.questions.filter((value): value is Record<string, unknown> =>
      isRecord(value) && isString(value.id) && isString(value.question)
    );
    if (valid.length === 0) return;
    this.questions.set(id, { questionIds: valid.map((question) => question.id as string) });
    const first = valid[0];
    const options = Array.isArray(first.options)
      ? first.options.filter(isRecord).map((option) => option.label).filter(isString)
      : undefined;
    this.emit({
      type: "question",
      requestId: id,
      threadId: params.threadId,
      turnId: params.turnId,
      prompt: first.question as string,
      ...(options && options.length > 0 ? { options } : {})
    });
  };

  private readonly handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    const detail = signal ? `signal ${signal}` : `code ${String(code)}`;
    this.cleanup(new Error(`Codex app-server exited with ${detail}`), !this.stopping);
  };

  private readonly handleProcessError = (error: Error): void => {
    this.cleanup(error, !this.stopping);
  };

  private cleanup(error: Error, emitFailures = false): void {
    if (!this.child && !this.transport) return;
    const affected = new Map(this.activeTurns);
    for (const threadId of this.pendingTurnThreads) affected.set("", threadId);
    const child = this.child;
    this.child = undefined;
    const transport = this.transport;
    this.transport = undefined;
    transport?.close(error);
    child?.off("exit", this.handleExit);
    child?.off("error", this.handleProcessError);
    child?.stderr.off("data", this.ignoreStderr);
    this.approvals.clear();
    this.questions.clear();
    this.activeTurns.clear();
    this.pendingTurnThreads.clear();
    if (emitFailures) {
      for (const [turnId, threadId] of affected) {
        this.emit({ type: "failed", threadId, ...(turnId ? { turnId } : {}), message: error.message });
      }
    }
  }

  private readonly ignoreStderr = (): void => undefined;

  private emit(event: CodexManagedEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
