import { randomUUID } from "node:crypto";
import type { ApprovalDecision, CodexManagedEvent, ManagedQuestion, QuestionAnswers } from "../codex/types";
import { buildApprovalCard, buildQuestionCard, buildResolvedCard } from "../feishu/messages";
import type { ChatBinding } from "../../shared/integration";
import type {
  FeishuCardAction,
  FeishuInboundMessage,
  InteractionRecord,
  SessionManagerOptions,
  SessionSnapshot
} from "./types";
import type { ManagedTurnState } from "../../shared/integration";

interface WorkItem {
  prompt: string;
  senderId: string;
  threadId?: string;
  turnId?: string;
  cancelRequested: boolean;
  textBuffer: string;
}

interface BindingFingerprint {
  workDir: string;
  updatedAt: number;
}

interface ChatSession {
  active?: WorkItem;
  queue: WorkItem[];
  pendingInteraction?: InteractionRecord;
  threadId?: string;
  binding?: BindingFingerprint;
  phase: "working" | "waiting";
  generation?: number;
}

const MAX_QUEUED_ITEMS = 5;
const DEFAULT_MESSAGE_TTL_MS = 24 * 60 * 60 * 1_000;

export class SessionManager {
  private readonly sessions = new Map<string, ChatSession>();
  private readonly chatLocks = new Map<string, Promise<void>>();
  private readonly bindingSnapshots = new Map<string, BindingFingerprint>();
  private readonly createInteractionId: () => string;
  private readonly messageTtlMs: number;
  private readonly unsubscribe?: () => void;
  private nextGeneration = 0;

  constructor(private readonly options: SessionManagerOptions) {
    this.createInteractionId = options.createInteractionId ?? randomUUID;
    this.messageTtlMs = options.messageTtlMs ?? DEFAULT_MESSAGE_TTL_MS;
    this.unsubscribe = options.codex.onEvent?.((event) => {
      void this.handleCodexEvent(event).catch(() => undefined);
    });
  }

  getTurnState(chatId: string): ManagedTurnState {
    const session = this.sessions.get(chatId);
    if (!session?.active) return "idle";
    return session.pendingInteraction || session.phase === "waiting" ? "waiting" : "working";
  }

  dispose(): void {
    this.unsubscribe?.();
  }

  handleMessage(message: FeishuInboundMessage): Promise<void> {
    return this.serialize(message.chatId, async () => {
      if (!await this.options.store.markMessageSeen(message.messageId, this.messageTtlMs)) return;
      const text = message.text.trim();
      if (!text) return;
      const session = this.getSession(message.chatId);
      const command = text.toLowerCase();
      if (command === "/status") {
        await this.sendStatus(message.chatId, session);
        return;
      }
      if (command === "/new") {
        await this.startNewThread(message.chatId, session);
        return;
      }
      if (command === "/cancel") {
        await this.cancel(message.chatId, session);
        return;
      }
      if (session.pendingInteraction?.kind === "question" && !session.pendingInteraction.resolved) {
        await this.answerQuestionWithText(message.chatId, session, text);
        return;
      }
      const binding = await this.readBinding(message.chatId);
      if (!binding) {
        await this.safeSendText(message.chatId, "该群尚未绑定工作目录，请先在设置中完成绑定。");
        return;
      }
      const item: WorkItem = { prompt: text, senderId: message.senderId, cancelRequested: false, textBuffer: "" };
      if (session.active) {
        if (this.bindingChanged(session.binding, binding)) {
          await this.rebindSession(session, { ...binding, threadId: undefined }, "飞书群绑定已更新");
          await this.persistBinding({ ...binding, threadId: undefined });
          await this.startWork(message.chatId, session, { ...binding, threadId: undefined }, item);
          return;
        }
        if (session.queue.length >= MAX_QUEUED_ITEMS) {
          await this.safeSendText(
            message.chatId,
            "当前群任务繁忙：已有一个任务执行中，额外五条正在排队，请稍后再试。"
          );
          return;
        }
        session.queue.push(item);
        await this.safeSendText(message.chatId, `已加入队列，前方还有 ${session.queue.length - 1} 条。`);
        return;
      }
      await this.startWork(message.chatId, session, binding, item);
    });
  }

  handleCardAction(action: FeishuCardAction): Promise<void> {
    return this.serialize(action.chatId, async () => {
      const session = this.sessions.get(action.chatId);
      const interaction = session?.pendingInteraction;
      if (!session || !interaction || interaction.resolved || interaction.id !== action.interactionId ||
          interaction.chatId !== action.chatId || !this.matchesActive(session, interaction.threadId, interaction.turnId)) {
        await this.rejectInteraction(action.chatId);
        return;
      }
      if (interaction.kind === "approval") {
        if (action.action !== "approve" && action.action !== "reject") {
          await this.rejectInteraction(action.chatId);
          return;
        }
        await this.resolveApproval(session, interaction, action.action);
        return;
      }
      if (action.action !== "answer") {
        await this.rejectInteraction(action.chatId);
        return;
      }
      await this.answerQuestion(session, interaction, action.chatId, action.questionId, action.value, "card");
    });
  }

  handleCodexEvent(event: CodexManagedEvent): Promise<void> {
    const target = this.findEventTarget(event);
    if (!target) return Promise.resolve();
    return this.serialize(target.chatId, async () => {
      const session = this.sessions.get(target.chatId);
      if (!session?.active || session.generation !== target.generation || !this.matchesEvent(session, event)) return;
      if (event.type === "text") {
        if (!session.active.cancelRequested) session.active.textBuffer += event.text;
        return;
      }
      if (event.type === "approval") {
        await this.presentApproval(target.chatId, session, event);
        return;
      }
      if (event.type === "question") {
        await this.presentQuestion(target.chatId, session, event);
        return;
      }
      await this.finishWork(target.chatId, session, event);
    });
  }

  getSnapshot(chatId: string): SessionSnapshot {
    const session = this.sessions.get(chatId);
    return {
      ...(session?.active?.turnId ? { activeTurnId: session.active.turnId } : {}),
      queued: session?.queue.length ?? 0,
      ...(session?.pendingInteraction ? { pendingInteraction: { ...session.pendingInteraction } } : {})
    };
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  getDebugCounts(): { sessions: number; bindingSnapshots: number } {
    return { sessions: this.sessions.size, bindingSnapshots: this.bindingSnapshots.size };
  }

  rebind(binding: ChatBinding): Promise<void> {
    return this.serialize(binding.chatId, async () => {
      const session = this.getSession(binding.chatId);
      const nextBinding = { ...binding, threadId: undefined };
      await this.rebindSession(session, nextBinding, "飞书群会话已重绑定");
      await this.persistBinding(nextBinding);
    });
  }

  async whenIdle(_chatOrThreadId?: string): Promise<void> {
    while (this.chatLocks.size > 0) {
      const pending = [...this.chatLocks.values()];
      await Promise.all(pending);
      if (pending.every((promise) => ![...this.chatLocks.values()].includes(promise))) continue;
      if (this.chatLocks.size === 0) break;
    }
  }

  private serialize(chatId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.chatLocks.get(chatId) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      try {
        await task();
      } catch {
        await this.safeSendText(chatId, "内部服务暂时不可用，请稍后重试。");
      }
    };
    const result = previous.then(run, run);
    const tracked = result.finally(() => {
      if (this.chatLocks.get(chatId) === tracked) {
        this.chatLocks.delete(chatId);
        this.releaseIdleSession(chatId);
      }
    });
    this.chatLocks.set(chatId, tracked);
    return tracked;
  }

  private getSession(chatId: string): ChatSession {
    let session = this.sessions.get(chatId);
    if (!session) {
      session = { queue: [], phase: "working" };
      this.sessions.set(chatId, session);
    }
    return session;
  }

  private async readBinding(chatId: string): Promise<ChatBinding | undefined> {
    return (await this.options.store.readBindings()).bindings[chatId];
  }

  private bindingChanged(snapshot: BindingFingerprint | undefined, binding: ChatBinding): boolean {
    return snapshot !== undefined &&
      (snapshot.workDir !== binding.workDir || snapshot.updatedAt !== binding.updatedAt);
  }

  private async prepareBinding(chatId: string, session: ChatSession, initial: ChatBinding): Promise<ChatBinding> {
    let binding = initial;
    const snapshot = session.binding ?? this.bindingSnapshots.get(chatId);
    if (this.bindingChanged(snapshot, binding)) {
      if (binding.threadId) await this.options.store.setThreadId(chatId, undefined);
      session.threadId = undefined;
      binding = await this.readBinding(chatId) ?? { ...binding, threadId: undefined };
    }
    session.binding = { workDir: binding.workDir, updatedAt: binding.updatedAt };
    this.bindingSnapshots.set(chatId, session.binding);
    session.threadId = binding.threadId;
    return binding;
  }

  private async refreshBindingFingerprint(chatId: string, session: ChatSession): Promise<void> {
    const binding = await this.readBinding(chatId);
    if (!binding) return;
    session.binding = { workDir: binding.workDir, updatedAt: binding.updatedAt };
    this.bindingSnapshots.set(chatId, session.binding);
    session.threadId = binding.threadId;
  }

  private threadOptions(binding: ChatBinding) {
    return {
      cwd: binding.workDir,
      ...(this.options.model ? { model: this.options.model } : {}),
      sandbox: "workspace-write" as const
    };
  }

  private async startWork(
    chatId: string,
    session: ChatSession,
    initialBinding: ChatBinding,
    item: WorkItem
  ): Promise<void> {
    session.active = item;
    session.phase = "working";
    session.generation = ++this.nextGeneration;
    await this.updateAggregateState(`飞书群 ${chatId} 正在执行 Codex 任务`);
    try {
      const binding = await this.prepareBinding(chatId, session, initialBinding);
      await this.options.codex.start();
      let threadId = binding.threadId;
      if (threadId) {
        try {
          threadId = await this.options.codex.resumeThread({ threadId, ...this.threadOptions(binding) });
        } catch (error: unknown) {
          await this.failToResume(chatId, session, error);
          return;
        }
      }
      if (!threadId) threadId = await this.options.codex.startThread(this.threadOptions(binding));
      item.threadId = threadId;
      session.threadId = threadId;
      if (binding.threadId !== threadId) {
        await this.options.store.setThreadId(chatId, threadId);
        await this.refreshBindingFingerprint(chatId, session);
      }
      item.turnId = await this.options.codex.startTurn({
        threadId,
        prompt: item.prompt,
        cwd: binding.workDir,
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(this.options.reasoningEffort ? { reasoningEffort: this.options.reasoningEffort } : {}),
        sandbox: "workspace-write"
      });
      if (item.cancelRequested) await this.safeInterrupt(threadId, item.turnId);
    } catch (error: unknown) {
      await this.failToStart(chatId, session, error);
    }
  }

  private async failToStart(chatId: string, session: ChatSession, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const terminalMessage = `飞书托管任务失败：${message}`;
    const generation = session.generation;
    session.active = undefined;
    session.pendingInteraction = undefined;
    session.generation = undefined;
    await this.safeSendText(chatId, `Codex 任务启动失败：${message}`);
    if (session.queue.length > 0) {
      await this.startNext(chatId, session, "error", terminalMessage, generation);
      return;
    }
    await this.finishManagedState("error", terminalMessage, generation);
  }

  private async failToResume(chatId: string, session: ChatSession, error: unknown): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error);
    const generation = session.generation;
    const removed = session.queue.length;
    session.active = undefined;
    session.pendingInteraction = undefined;
    session.queue = [];
    session.generation = undefined;
    await this.safeSendText(
      chatId,
      `Codex 会话恢复失败，请使用 /new 后重试。${removed > 0 ? ` 已清除 ${removed} 条排队任务。` : ""} ${detail}`
    );
    await this.finishManagedState("error", "飞书托管会话恢复失败", generation);
  }

  private async startNext(
    chatId: string,
    session: ChatSession,
    terminalState: "done" | "error",
    terminalMessage: string,
    generation?: number
  ): Promise<void> {
    const next = session.queue.shift();
    if (!next) {
      await this.finishManagedState(terminalState, terminalMessage, generation);
      return;
    }
    let binding: ChatBinding | undefined;
    try {
      binding = await this.readBinding(chatId);
    } catch {
      session.queue = [];
      await this.safeSendText(chatId, "读取群绑定失败，排队任务未执行。");
      await this.finishManagedState("error", "飞书托管绑定读取失败", generation);
      return;
    }
    if (!binding) {
      await this.safeSendText(chatId, "群绑定已移除，排队任务未执行。");
      session.queue = [];
      await this.finishManagedState(terminalState, terminalMessage, generation);
      return;
    }
    await this.startWork(chatId, session, binding, next);
  }

  private async sendStatus(chatId: string, session: ChatSession): Promise<void> {
    const binding = await this.readBinding(chatId);
    const bindingText = binding ? `${binding.workDir}${binding.threadId ? `（thread: ${binding.threadId}）` : ""}` : "未绑定";
    await this.safeSendText(
      chatId,
      `绑定 binding: ${bindingText}\nactive: ${session.active?.turnId ?? (session.active ? "starting" : "none")}\nqueued: ${session.queue.length}`
    );
  }

  private async startNewThread(chatId: string, session: ChatSession): Promise<void> {
    const binding = await this.readBinding(chatId);
    if (!binding) {
      await this.safeSendText(chatId, "该群尚未绑定工作目录，无法新建会话。");
      return;
    }
    const removed = session.queue.length;
    await this.rebindSession(session, { ...binding, threadId: undefined }, "飞书托管会话已重置");
    await this.options.store.setThreadId(chatId, undefined);
    await this.refreshBindingFingerprint(chatId, session);
    await this.safeSendText(
      chatId,
      `已清除旧会话${removed > 0 ? `及 ${removed} 条排队任务` : ""}，下一条任务将创建新 thread。`
    );
  }

  private async cancel(chatId: string, session: ChatSession): Promise<void> {
    const removed = session.queue.length;
    session.queue = [];
    const active = session.active;
    if (!active) {
      await this.safeSendText(chatId, removed > 0 ? `已取消 ${removed} 条排队任务。` : "当前没有活动任务。");
      return;
    }
    active.cancelRequested = true;
    active.textBuffer = "";
    if (session.pendingInteraction) {
      session.pendingInteraction.resolved = true;
      await this.resolveCard(session.pendingInteraction, "已取消", "任务已由群成员取消。");
      session.pendingInteraction = undefined;
      session.phase = "working";
    }
    if (active.threadId && active.turnId) {
      await this.safeInterrupt(active.threadId, active.turnId);
    }
    await this.safeSendText(chatId, `已请求取消活动任务，并清除 ${removed} 条排队任务。`);
    await this.updateAggregateState(`飞书群 ${chatId} 正在取消 Codex 任务`);
  }

  private async rebindSession(session: ChatSession, binding: ChatBinding, message: string): Promise<void> {
    const active = session.active;
    const interaction = session.pendingInteraction;
    const generation = session.generation;
    session.active = undefined;
    session.queue = [];
    session.pendingInteraction = undefined;
    session.threadId = undefined;
    session.binding = { workDir: binding.workDir, updatedAt: binding.updatedAt };
    session.generation = undefined;
    this.bindingSnapshots.set(binding.chatId, session.binding);
    if (interaction) {
      interaction.resolved = true;
      await this.resolveCard(interaction, "会话已重置", "旧任务与交互已取消。");
    }
    if (active?.threadId && active.turnId) await this.safeInterrupt(active.threadId, active.turnId);
    if (active) await this.finishManagedState("done", message, generation);
  }

  private async persistBinding(binding: ChatBinding): Promise<void> {
    if (this.options.store.saveBinding) {
      await this.options.store.saveBinding(binding);
      return;
    }
    await this.options.store.setThreadId(binding.chatId, binding.threadId);
  }

  private findEventTarget(event: CodexManagedEvent): { chatId: string; generation: number } | undefined {
    for (const [chatId, session] of this.sessions) {
      if (session.active && session.generation !== undefined && this.matchesEvent(session, event)) {
        return { chatId, generation: session.generation };
      }
    }
    return undefined;
  }

  private matchesEvent(session: ChatSession, event: CodexManagedEvent): boolean {
    const active = session.active;
    if (!active || active.threadId !== event.threadId) return false;
    if (event.type === "failed" && event.turnId === undefined) return true;
    return active.turnId === undefined || active.turnId === event.turnId;
  }

  private matchesActive(session: ChatSession, threadId: string, turnId: string): boolean {
    return session.active?.threadId === threadId && session.active.turnId === turnId;
  }

  private async presentApproval(
    chatId: string,
    session: ChatSession,
    event: Extract<CodexManagedEvent, { type: "approval" }>
  ): Promise<void> {
    if (session.pendingInteraction) return;
    const availableDecisions = event.availableDecisions ?? ["accept", "acceptForSession", "decline", "cancel"];
    const decisions: Array<"approve" | "reject"> = [];
    if (availableDecisions.some((decision) => decision === "accept" || decision === "acceptForSession")) decisions.push("approve");
    if (availableDecisions.some((decision) => decision === "decline" || decision === "cancel")) decisions.push("reject");
    const interaction: InteractionRecord = {
      id: this.createInteractionId(),
      chatId,
      threadId: event.threadId,
      turnId: event.turnId,
      kind: "approval",
      requestId: event.requestId,
      resolved: false,
      approvalKind: event.kind,
      availableDecisions: [...availableDecisions]
    };
    interaction.messageId = await this.safeSendCard(chatId, buildApprovalCard({
      approvalId: String(event.requestId),
      interactionId: interaction.id,
      summary: event.summary,
      workDir: session.binding?.workDir ?? "",
      decisions
    }));
    if (!interaction.messageId) {
      await this.abortUndeliverableInteraction(chatId, session, "Codex 审批卡片发送失败");
      return;
    }
    session.pendingInteraction = interaction;
    session.phase = "waiting";
    await this.updateAggregateState(`飞书群 ${chatId} 等待审批`);
  }

  private async presentQuestion(
    chatId: string,
    session: ChatSession,
    event: Extract<CodexManagedEvent, { type: "question" }>
  ): Promise<void> {
    if (session.pendingInteraction) return;
    const questions: ManagedQuestion[] = event.questions?.length ? event.questions.map((question) => ({ ...question })) : [{
      id: "question",
      prompt: event.prompt,
      ...(event.options ? { options: [...event.options] } : {}),
      isSecret: false,
      isOther: true
    }];
    const interaction: InteractionRecord = {
      id: this.createInteractionId(),
      chatId,
      threadId: event.threadId,
      turnId: event.turnId,
      kind: "question",
      requestId: event.requestId,
      resolved: false,
      questions,
      answers: {}
    };
    interaction.messageId = await this.safeSendCard(chatId, buildQuestionCard({
      interactionId: interaction.id,
      questions
    }));
    if (!interaction.messageId) {
      await this.abortUndeliverableInteraction(chatId, session, "Codex 问题卡片发送失败");
      return;
    }
    session.pendingInteraction = interaction;
    session.phase = "waiting";
    if (questions.some(({ isSecret }) => isSecret)) {
      await this.safeSendText(chatId, "问题包含敏感信息，群聊中不会接收答案；请使用安全渠道或 /cancel 取消任务。");
    }
    await this.updateAggregateState(`飞书群 ${chatId} 等待补充信息`);
  }

  private async resolveApproval(
    session: ChatSession,
    interaction: InteractionRecord,
    action: "approve" | "reject"
  ): Promise<void> {
    const available = interaction.availableDecisions ?? [];
    const decision: ApprovalDecision | undefined = action === "approve"
      ? available.includes("accept") ? "accept" : available.includes("acceptForSession") ? "acceptForSession" : undefined
      : available.includes("decline") ? "decline" : available.includes("cancel") ? "cancel" : undefined;
    if (!decision) {
      await this.rejectInteraction(interaction.chatId);
      return;
    }
    interaction.resolved = true;
    try {
      this.options.codex.resolveApproval(interaction.requestId, decision, interaction.approvalKind);
    } catch {
      interaction.resolved = false;
      await this.safeSendText(interaction.chatId, "提交失败，请重试。");
      return;
    }
    await this.resolveCard(interaction, action === "approve" ? "已同意" : "已拒绝");
    session.pendingInteraction = undefined;
    session.phase = "working";
    await this.updateAggregateState(`飞书群 ${interaction.chatId} 继续执行 Codex 任务`);
  }

  private async answerQuestionWithText(chatId: string, session: ChatSession, value: string): Promise<void> {
    const interaction = session.pendingInteraction;
    if (!interaction || interaction.kind !== "question") return;
    const waitingOther = interaction.waitingOtherQuestionId;
    const unanswered = waitingOther
      ? interaction.questions?.find((question) =>
        question.id === waitingOther && !question.isSecret && !interaction.answers?.[question.id])
      : interaction.questions?.find((question) =>
        !question.isSecret && !interaction.answers?.[question.id] && (!question.options || question.options.length === 0));
    if (!unanswered) {
      const hasChoice = interaction.questions?.some((question) =>
        !question.isSecret && !interaction.answers?.[question.id] && question.options && question.options.length > 0);
      await this.safeSendText(
        chatId,
        hasChoice ? "请点击问题卡片中的选项作答。" : "该问题涉及敏感信息，不能在群聊中回答；请使用安全渠道或 /cancel。"
      );
      return;
    }
    await this.answerQuestion(session, interaction, chatId, unanswered.id, value, "text");
  }

  private async answerQuestion(
    session: ChatSession,
    interaction: InteractionRecord,
    chatId: string,
    questionId: string,
    value: string,
    source: "card" | "text"
  ): Promise<void> {
    const question = interaction.questions?.find(({ id }) => id === questionId);
    if (!question || question.isSecret || interaction.answers?.[questionId]) {
      await this.rejectInteraction(chatId);
      return;
    }
    const options = question.options ?? [];
    if (source === "card" && value === "其他" && question.isOther) {
      interaction.waitingOtherQuestionId = questionId;
      await this.safeSendText(chatId, "请发送自定义答案；下一条普通文本将用于此问题。");
      return;
    }
    if (source === "card" && !options.includes(value)) {
      await this.rejectInteraction(chatId);
      return;
    }
    const answers = interaction.answers ?? {};
    const wasWaitingOther = interaction.waitingOtherQuestionId === questionId;
    answers[questionId] = [value];
    interaction.answers = answers;
    const complete = interaction.questions?.every(({ id, isSecret }) => !isSecret && answers[id] !== undefined) === true;
    if (!complete) {
      if (wasWaitingOther) interaction.waitingOtherQuestionId = undefined;
      await this.safeSendText(chatId, "已记录该答案，请继续回答其余问题。");
      return;
    }
    interaction.resolved = true;
    try {
      this.options.codex.resolveQuestion(interaction.requestId, answers, "question");
    } catch {
      interaction.resolved = false;
      delete answers[questionId];
      await this.safeSendText(chatId, "提交失败，请重试。");
      return;
    }
    if (wasWaitingOther) interaction.waitingOtherQuestionId = undefined;
    await this.resolveCard(interaction, "已回答");
    session.pendingInteraction = undefined;
    session.phase = "working";
    await this.updateAggregateState(`飞书群 ${chatId} 继续执行 Codex 任务`);
  }

  private async rejectInteraction(chatId: string): Promise<void> {
    await this.safeSendText(chatId, "该交互无效、已处理或不属于当前群任务。");
  }

  private async resolveCard(interaction: InteractionRecord, result: string, detail?: string): Promise<void> {
    if (!interaction.messageId) return;
    await this.safeUpdateCard(interaction.messageId, buildResolvedCard({ result, detail }));
  }

  private async finishWork(
    chatId: string,
    session: ChatSession,
    event: Extract<CodexManagedEvent, { type: "completed" | "failed" }>
  ): Promise<void> {
    const interaction = session.pendingInteraction;
    const generation = session.generation;
    const text = session.active?.textBuffer ?? "";
    if (text) await this.safeSendText(chatId, text);
    if (interaction) interaction.resolved = true;
    session.pendingInteraction = undefined;
    session.active = undefined;
    session.generation = undefined;
    if (interaction) {
      await this.resolveCard(
        interaction,
        event.type === "completed" ? "任务已完成" : "任务已失败",
        event.type === "failed" ? event.message : undefined
      );
    }
    if (event.type === "completed") await this.safeSendText(chatId, "Codex 任务已完成。");
    else await this.safeSendText(chatId, `Codex 任务失败：${event.message}`);
    if (session.queue.length > 0) {
      await this.startNext(
        chatId,
        session,
        event.type === "completed" ? "done" : "error",
        event.type === "completed" ? "飞书托管任务完成" : `飞书托管任务失败：${event.message}`,
        generation
      );
      return;
    }
    await this.finishManagedState(
      event.type === "completed" ? "done" : "error",
      event.type === "completed" ? "飞书托管任务完成" : `飞书托管任务失败：${event.message}`,
      generation
    );
  }

  private async abortUndeliverableInteraction(chatId: string, session: ChatSession, message: string): Promise<void> {
    const active = session.active;
    const generation = session.generation;
    session.active = undefined;
    session.pendingInteraction = undefined;
    session.generation = undefined;
    if (active?.threadId && active.turnId) await this.safeInterrupt(active.threadId, active.turnId);
    await this.safeSendText(chatId, `${message}，任务已中止。`);
    if (session.queue.length > 0) {
      await this.startNext(chatId, session, "error", message, generation);
      return;
    }
    await this.finishManagedState("error", message, generation);
  }

  private async finishManagedState(state: "done" | "error", message: string, generation?: number): Promise<void> {
    const activeSessions = [...this.sessions.values()].filter((session) => session.active && session.generation !== undefined);
    if (activeSessions.length > 0) {
      const aggregateState = activeSessions.some((session) => session.phase === "waiting") ? "waiting" : "working";
      await this.safeSetManagedState(aggregateState, "其他飞书托管任务仍在执行", this.nextGeneration);
      return;
    }
    if (generation !== undefined) await this.safeSetManagedState(state, message, Math.max(generation, this.nextGeneration));
  }

  private async updateAggregateState(message: string): Promise<void> {
    const activeSessions = [...this.sessions.values()].filter((session) => session.active && session.generation !== undefined);
    if (activeSessions.length === 0) return;
    const state = activeSessions.some((session) => session.phase === "waiting") ? "waiting" : "working";
    await this.safeSetManagedState(state, message, this.nextGeneration);
  }

  private async safeSetManagedState(state: "working" | "waiting" | "done" | "error", message: string, generation: number): Promise<void> {
    try {
      await this.options.stateSink.setCodexState(state, message, { owner: "feishu", generation });
    } catch {}
  }

  private async safeSendText(chatId: string, text: string): Promise<string | undefined> {
    try {
      return await this.options.messenger.sendText(chatId, text);
    } catch {
      return undefined;
    }
  }

  private async safeSendCard(chatId: string, card: Parameters<SessionManagerOptions["messenger"]["sendCard"]>[1]): Promise<string | undefined> {
    try {
      return await this.options.messenger.sendCard(chatId, card);
    } catch {
      return undefined;
    }
  }

  private async safeUpdateCard(messageId: string, card: Parameters<SessionManagerOptions["messenger"]["updateCard"]>[1]): Promise<void> {
    try {
      await this.options.messenger.updateCard(messageId, card);
    } catch {}
  }

  private async safeInterrupt(threadId: string, turnId: string): Promise<void> {
    try {
      await this.options.codex.interruptTurn(threadId, turnId);
    } catch {}
  }

  private releaseIdleSession(chatId: string): void {
    const session = this.sessions.get(chatId);
    if (session && !session.active && session.queue.length === 0 && !session.pendingInteraction) {
      this.sessions.delete(chatId);
      this.bindingSnapshots.delete(chatId);
    }
  }
}
