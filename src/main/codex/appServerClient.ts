import { spawn } from "node:child_process";
import { JsonRpcTransport } from "./rpcTransport";
import type {
  ApprovalDecision, ApprovalKind, CodexManagedEvent, ManagedQuestion, QuestionAnswers,
  ResumeThreadOptions, RpcId, SpawnedProcessLike, SpawnProcess, StartThreadOptions, StartTurnOptions
} from "./types";

interface ClientOptions {
  spawnProcess?: SpawnProcess;
  executable?: string;
  stopTimeoutMs?: number;
}

interface PendingApproval {
  kind: ApprovalKind;
  threadId: string;
  turnId: string;
  availableDecisions: ApprovalDecision[];
}

interface PendingQuestion {
  kind: "question";
  threadId: string;
  turnId: string;
  questions: ManagedQuestion[];
}

const ALL_DECISIONS: ApprovalDecision[] = ["accept", "acceptForSession", "decline", "cancel"];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isRpcId = (value: unknown): value is RpcId => isString(value) || Number.isInteger(value);
const isDecision = (value: unknown): value is ApprovalDecision =>
  value === "accept" || value === "acceptForSession" || value === "decline" || value === "cancel";

export class CodexAppServerClient {
  private readonly spawnProcess: SpawnProcess;
  private readonly executable: string;
  private readonly stopTimeoutMs: number;
  private readonly listeners = new Set<(event: CodexManagedEvent) => void>();
  private readonly approvals = new Map<RpcId, PendingApproval>();
  private readonly questions = new Map<RpcId, PendingQuestion>();
  private readonly activeTurns = new Map<string, string>();
  private readonly pendingTurnThreads = new Set<string>();
  private readonly terminalTurns = new Set<string>();
  private child?: SpawnedProcessLike;
  private transport?: JsonRpcTransport;
  private starting?: Promise<void>;
  private stopPromise?: Promise<void>;
  private resolveStop?: () => void;
  private stopTimer?: NodeJS.Timeout;
  private generation = 0;

  constructor(options: ClientOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));
    this.executable = options.executable ?? "codex";
    this.stopTimeoutMs = options.stopTimeoutMs ?? 2_000;
  }

  start(): Promise<void> {
    if (this.stopPromise) throw new Error("Codex app-server is stopping");
    if (this.transport && !this.starting) return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.terminalTurns.clear();
    const child = this.spawnProcess(this.executable, ["app-server", "--listen", "stdio://"], { shell: false });
    this.child = child;
    const transport = new JsonRpcTransport(child.stdout, child.stdin, { debug: () => undefined });
    this.transport = transport;
    transport.onNotification(this.handleNotification);
    transport.onRequest(this.handleRequest);
    transport.onClose((error) => this.handleTransportClose(generation, error));
    child.on("exit", this.handleExit);
    child.on("error", this.handleProcessError);
    child.stderr.on("data", this.ignoreStderr);
    const initialization = transport.request("initialize", {
      clientInfo: { name: "code-agent-traffic-light", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    }).then(() => {
      if (!this.isCurrent(generation, transport, child)) throw new Error("Codex app-server stopped during initialization");
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error : new Error(String(error));
      this.finalizeConnection(reason, generation, true);
      throw reason;
    }).finally(() => {
      if (this.starting === initialization) this.starting = undefined;
    });
    this.starting = initialization;
    return initialization;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const child = this.child;
    if (!child) return Promise.resolve();
    const stopping = new Promise<void>((resolve) => { this.resolveStop = resolve; });
    this.stopPromise = stopping;
    child.kill("SIGTERM");
    this.stopTimer = setTimeout(() => {
      if (!child.kill("SIGKILL")) {
        this.finalizeConnection(new Error("Codex app-server did not accept SIGKILL"), this.generation, false);
      }
    }, this.stopTimeoutMs);
    return stopping;
  }

  async startThread(options: StartThreadOptions): Promise<string> {
    const generation = this.generation;
    const response = await this.requireTransport().request<unknown>("thread/start", {
      cwd: options.cwd, ...(options.model ? { model: options.model } : {}), sandbox: "workspace-write"
    });
    this.assertGeneration(generation);
    return this.readNestedId(response, "thread", "thread/start");
  }

  async resumeThread(options: ResumeThreadOptions): Promise<string> {
    const generation = this.generation;
    const response = await this.requireTransport().request<unknown>("thread/resume", {
      threadId: options.threadId, ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.model ? { model: options.model } : {}), sandbox: "workspace-write"
    });
    this.assertGeneration(generation);
    return this.readNestedId(response, "thread", "thread/resume");
  }

  async startTurn(options: StartTurnOptions): Promise<string> {
    const generation = this.generation;
    this.pendingTurnThreads.add(options.threadId);
    try {
      const response = await this.requireTransport().request<unknown>("turn/start", {
        threadId: options.threadId, input: [{ type: "text", text: options.prompt }],
        ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.model ? { model: options.model } : {}),
        ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
        sandboxPolicy: { type: "workspaceWrite" }
      });
      this.assertGeneration(generation);
      const turnId = this.readNestedId(response, "turn", "turn/start");
      if (!this.terminalTurns.has(turnId)) this.activeTurns.set(turnId, options.threadId);
      return turnId;
    } finally {
      if (generation === this.generation) this.pendingTurnThreads.delete(options.threadId);
    }
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    const generation = this.generation;
    await this.requireTransport().request("turn/interrupt", { threadId, turnId });
    this.assertGeneration(generation);
  }

  resolveApproval(requestId: RpcId, decision: ApprovalDecision, kind?: ApprovalKind): void {
    const pending = this.approvals.get(requestId);
    if (!pending || (kind && pending.kind !== kind)) throw new Error(`Unknown approval request: ${String(requestId)}`);
    if (!pending.availableDecisions.includes(decision)) throw new Error(`Decision ${decision} is not available`);
    this.approvals.delete(requestId);
    this.requireTransport().respond(requestId, { decision });
  }

  resolveQuestion(requestId: RpcId, answerInput: QuestionAnswers | string[], kind: "question" = "question"): void {
    const pending = this.questions.get(requestId);
    if (!pending || pending.kind !== kind) throw new Error(`Unknown question request: ${String(requestId)}`);
    const answers: QuestionAnswers = Array.isArray(answerInput)
      ? pending.questions.length === 1 ? { [pending.questions[0].id]: answerInput } : {}
      : answerInput;
    const expected = pending.questions.map(({ id }) => id).sort();
    const actual = Object.keys(answers).sort();
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index]) ||
        Object.values(answers).some((value) => !Array.isArray(value) || !value.every(isString))) {
      throw new Error("Question response must contain exactly one answer entry for every questionId");
    }
    this.questions.delete(requestId);
    this.requireTransport().respond(requestId, {
      answers: Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, { answers: values }]))
    });
  }

  onEvent(listener: (event: CodexManagedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private requireTransport(): JsonRpcTransport {
    if (!this.transport || this.starting || this.stopPromise) throw new Error("Codex app-server is not started");
    return this.transport;
  }

  private assertGeneration(generation: number): void {
    if (generation !== this.generation || !this.transport || this.stopPromise)
      throw new Error("Codex app-server connection changed");
  }

  private isCurrent(generation: number, transport: JsonRpcTransport, child: SpawnedProcessLike): boolean {
    return generation === this.generation && transport === this.transport && child === this.child;
  }

  private readNestedId(response: unknown, key: string, method: string): string {
    if (isRecord(response) && isRecord(response[key]) && isString(response[key].id)) return response[key].id;
    throw new Error(`Invalid ${method} response`);
  }

  private readonly handleNotification = (method: string, params: unknown): void => {
    if (!isRecord(params)) return;
    if (method === "serverRequest/resolved") {
      if (isRpcId(params.requestId) && isString(params.threadId)) this.clearResolvedRequest(params.requestId, params.threadId);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (isString(params.threadId) && isString(params.turnId) && isString(params.delta) && !this.terminalTurns.has(params.turnId))
        this.emit({ type: "text", threadId: params.threadId, turnId: params.turnId, text: params.delta });
      return;
    }
    if (method === "turn/completed") {
      if (!isString(params.threadId) || !isRecord(params.turn) || !isString(params.turn.id)) return;
      const status = params.turn.status;
      if (status !== "completed" && status !== "interrupted" && status !== "failed") return;
      const turnId = params.turn.id;
      if (this.terminalTurns.has(turnId)) return;
      this.terminalTurns.add(turnId);
      this.activeTurns.delete(turnId);
      this.clearTurnRequests(params.threadId, turnId);
      const error = params.turn.error;
      if (status === "failed") {
        const message = isRecord(error) && isString(error.message) ? error.message : "Codex turn failed";
        this.emit({ type: "failed", threadId: params.threadId, turnId, message });
      } else this.emit({ type: "completed", threadId: params.threadId, turnId });
      return;
    }
    if (method === "error" && isString(params.threadId) && isString(params.turnId) && params.willRetry === false &&
        isRecord(params.error) && isString(params.error.message) && !this.terminalTurns.has(params.turnId)) {
      this.terminalTurns.add(params.turnId);
      this.activeTurns.delete(params.turnId);
      this.clearTurnRequests(params.threadId, params.turnId);
      this.emit({ type: "failed", threadId: params.threadId, turnId: params.turnId, message: params.error.message });
    }
  };

  private readonly handleRequest = (id: RpcId, method: string, params: unknown): void => {
    const transport = this.transport;
    if (!transport) return;
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval" &&
        method !== "item/tool/requestUserInput") {
      transport.respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
    if (!isRecord(params) || !isString(params.threadId) || !isString(params.turnId) || !isString(params.itemId)) {
      transport.respondError(id, -32602, `Invalid params for ${method}`);
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const questions = this.parseQuestions(params.questions);
      if (!questions) { transport.respondError(id, -32602, `Invalid params for ${method}`); return; }
      this.questions.set(id, { kind: "question", threadId: params.threadId, turnId: params.turnId, questions });
      const first = questions[0];
      this.emit({ type: "question", requestId: id, threadId: params.threadId, turnId: params.turnId,
        prompt: first.prompt, ...(first.options ? { options: first.options } : {}), questions });
      return;
    }
    if (!Number.isInteger(params.startedAtMs)) { transport.respondError(id, -32602, `Invalid params for ${method}`); return; }
    const kind: ApprovalKind = method === "item/commandExecution/requestApproval" ? "command" : "fileChange";
    const available = Array.isArray(params.availableDecisions) && params.availableDecisions.every(isDecision)
      ? params.availableDecisions : ALL_DECISIONS;
    this.approvals.set(id, { kind, threadId: params.threadId, turnId: params.turnId, availableDecisions: available });
    const command = isString(params.command) ? params.command : undefined;
    const reason = isString(params.reason) ? params.reason : undefined;
    const summary = reason && command ? `${reason}: ${command}` : reason ?? command ?? "Codex approval required";
    this.emit({ type: "approval", requestId: id, threadId: params.threadId, turnId: params.turnId,
      summary, kind, availableDecisions: available });
  };

  private parseQuestions(value: unknown): ManagedQuestion[] | undefined {
    if (!Array.isArray(value) || value.length < 1 || value.length > 3) return undefined;
    const result: ManagedQuestion[] = [];
    for (const item of value) {
      if (!isRecord(item) || !isString(item.id) || !isString(item.header) || !isString(item.question) ||
          (item.isSecret !== undefined && typeof item.isSecret !== "boolean")) return undefined;
      let options: string[] | undefined;
      if (item.options !== undefined && item.options !== null) {
        if (!Array.isArray(item.options) || !item.options.every((option) =>
          isRecord(option) && isString(option.label) && isString(option.description))) return undefined;
        options = item.options.map((option) => (option as Record<string, unknown>).label as string);
      }
      result.push({ id: item.id, prompt: item.question, ...(options?.length ? { options } : {}), isSecret: item.isSecret === true });
    }
    if (new Set(result.map(({ id }) => id)).size !== result.length) return undefined;
    return result;
  }

  private clearResolvedRequest(id: RpcId, threadId: string): void {
    const approval = this.approvals.get(id);
    if (approval?.threadId === threadId) this.approvals.delete(id);
    const question = this.questions.get(id);
    if (question?.threadId === threadId) this.questions.delete(id);
  }

  private clearTurnRequests(threadId: string, turnId: string): void {
    for (const [id, value] of this.approvals) if (value.threadId === threadId && value.turnId === turnId) this.approvals.delete(id);
    for (const [id, value] of this.questions) if (value.threadId === threadId && value.turnId === turnId) this.questions.delete(id);
  }

  private readonly handleTransportClose = (generation: number, error: Error): void => {
    if (!this.stopPromise) this.child?.kill("SIGTERM");
    this.finalizeConnection(error, generation, !this.stopPromise);
  };

  private readonly handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    const detail = signal ? `signal ${signal}` : `code ${String(code)}`;
    this.finalizeConnection(new Error(`Codex app-server exited with ${detail}`), this.generation, !this.stopPromise);
  };

  private readonly handleProcessError = (error: Error): void => {
    this.finalizeConnection(error, this.generation, !this.stopPromise);
  };

  private finalizeConnection(error: Error, generation: number, emitFailures: boolean): void {
    if (generation !== this.generation || (!this.child && !this.transport)) return;
    const affected = new Map(this.activeTurns);
    for (const threadId of this.pendingTurnThreads) if (![...affected.values()].includes(threadId)) affected.set("", threadId);
    const child = this.child;
    const transport = this.transport;
    this.child = undefined; this.transport = undefined; this.generation++;
    transport?.close(error);
    child?.off("exit", this.handleExit); child?.off("error", this.handleProcessError); child?.stderr.off("data", this.ignoreStderr);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    this.approvals.clear(); this.questions.clear(); this.activeTurns.clear(); this.pendingTurnThreads.clear();
    if (emitFailures) for (const [turnId, threadId] of affected)
      this.emit({ type: "failed", threadId, ...(turnId ? { turnId } : {}), message: error.message });
    const resolve = this.resolveStop;
    this.resolveStop = undefined; this.stopPromise = undefined; resolve?.();
  }

  private readonly ignoreStderr = (): void => undefined;
  private emit(event: CodexManagedEvent): void { for (const listener of this.listeners) listener(event); }
}
