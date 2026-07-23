import type { Readable, Writable } from "node:stream";

export type RpcId = string | number;

export type CodexManagedEvent =
  | { type: "text"; threadId: string; turnId: string; text: string }
  | { type: "approval"; requestId: RpcId; threadId: string; turnId: string; summary: string; kind?: ApprovalKind; availableDecisions?: ApprovalDecision[] }
  | { type: "question"; requestId: RpcId; threadId: string; turnId: string; prompt: string; options?: string[]; questions?: ManagedQuestion[] }
  | { type: "completed"; threadId: string; turnId: string }
  | { type: "failed"; threadId: string; turnId?: string; message: string };

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
export type ApprovalKind = "command" | "fileChange";
export interface ManagedQuestion { id: string; prompt: string; options?: string[]; isSecret: boolean; isOther: boolean }
export type QuestionAnswers = Record<string, string[]>;

export interface StartThreadOptions {
  cwd: string;
  model?: string;
  sandbox?: "workspace-write";
}

export interface ResumeThreadOptions {
  threadId: string;
  cwd?: string;
  model?: string;
  sandbox?: "workspace-write";
}

export interface StartTurnOptions {
  threadId: string;
  prompt: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandbox?: "workspace-write";
}

export interface SpawnedProcessLike {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: "error", listener: (error: Error) => void): this;
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: { shell: false }
) => SpawnedProcessLike;
