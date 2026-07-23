import type {
  ApprovalDecision,
  ApprovalKind,
  CodexManagedEvent,
  ManagedQuestion,
  QuestionAnswers,
  ReasoningEffort,
  ResumeThreadOptions,
  RpcId,
  StartThreadOptions,
  StartTurnOptions
} from "../codex/types";
import type { FeishuCard, FeishuCardAction, FeishuInboundMessage } from "../feishu/types";
import type { ChatBinding, ChatBindings } from "../../shared/integration";
import type { AgentState } from "../../shared/state";

export interface CodexSessionPort {
  start(): Promise<void>;
  startThread(options: StartThreadOptions): Promise<string>;
  resumeThread(options: ResumeThreadOptions): Promise<string>;
  startTurn(options: StartTurnOptions): Promise<string>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  resolveApproval(requestId: RpcId, decision: ApprovalDecision, kind?: ApprovalKind): void;
  resolveQuestion(requestId: RpcId, answers: QuestionAnswers, kind?: "question"): void;
  onEvent?(listener: (event: CodexManagedEvent) => void): () => void;
}

export interface FeishuSessionPort {
  sendText(chatId: string, text: string): Promise<string>;
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
}

export interface SessionStorePort {
  readBindings(): Promise<ChatBindings>;
  setThreadId(chatId: string, threadId?: string): Promise<void>;
  markMessageSeen(messageId: string, ttlMs: number): Promise<boolean>;
  saveBinding?(binding: ChatBinding): Promise<void>;
}

export interface ManagedStateOwnership {
  owner: "feishu";
  generation: number;
}

export interface ManagedStateSink {
  setCodexState(state: AgentState, message: string, ownership: ManagedStateOwnership): Promise<boolean | void>;
}

export interface InteractionRecord {
  id: string;
  chatId: string;
  threadId: string;
  turnId: string;
  kind: "approval" | "question";
  requestId: RpcId;
  resolved: boolean;
  approvalKind?: ApprovalKind;
  availableDecisions?: ApprovalDecision[];
  questions?: ManagedQuestion[];
  answers?: QuestionAnswers;
  waitingOtherQuestionId?: string;
  messageId?: string;
}

export interface SessionManagerOptions {
  codex: CodexSessionPort;
  messenger: FeishuSessionPort;
  store: SessionStorePort;
  stateSink: ManagedStateSink;
  createInteractionId?: () => string;
  messageTtlMs?: number;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface SessionSnapshot {
  activeTurnId?: string;
  queued: number;
  pendingInteraction?: InteractionRecord;
}

export type { CodexManagedEvent, FeishuCardAction, FeishuInboundMessage };
