import type { InteractiveCard, InteractiveCardElement } from "@larksuiteoapi/node-sdk";

export interface ApprovalCardInput {
  approvalId: string;
  interactionId: string;
  summary: string;
  workDir: string;
  decisions?: readonly ("approve" | "reject")[];
}

export interface QuestionCardQuestion {
  id: string;
  prompt: string;
  options?: readonly string[];
  isSecret: boolean;
  isOther: boolean;
}

export interface QuestionCardInput {
  interactionId: string;
  questions: readonly QuestionCardQuestion[];
}

export interface ResolvedCardInput {
  title?: string;
  result: string;
  detail?: string;
}

export function splitFeishuText(text: string, max: number): string[] {
  if (!Number.isInteger(max) || max <= 0) throw new Error("max must be a positive integer");
  if (text.length === 0) return [];

  const remaining = Array.from(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < remaining.length; ) {
    let end = Math.min(offset + max, remaining.length);
    if (end < remaining.length) {
      const newline = remaining.lastIndexOf("\n", end - 1);
      if (newline >= offset) end = newline + 1;
    }
    chunks.push(remaining.slice(offset, end).join(""));
    offset = end;
  }
  return chunks;
}

function textElement(content: string): InteractiveCardElement {
  return { tag: "div", text: { tag: "lark_md", content } };
}

export function buildApprovalCard(input: ApprovalCardInput): InteractiveCard {
  const decisions = input.decisions ?? ["approve", "reject"];
  const actions = decisions.map((action) => ({
    tag: "button" as const,
    text: { tag: "plain_text" as const, content: action === "approve" ? "同意" : "拒绝" },
    type: action === "approve" ? ("primary" as const) : ("danger" as const),
    value: { action, interactionId: input.interactionId }
  }));
  const elements: InteractiveCardElement[] = [
    textElement(`**请求**：${input.summary}`),
    textElement(`**工作目录**：${input.workDir}`),
    { tag: "note", elements: [{ tag: "plain_text", content: `审批 ID：${input.approvalId}` }] }
  ];
  if (actions.length > 0) elements.push({ tag: "action", layout: "bisected", actions });
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "Codex 请求确认" } },
    elements
  };
}

export function buildQuestionCard(input: QuestionCardInput): InteractiveCard {
  const elements: InteractiveCardElement[] = [];
  for (const [index, question] of input.questions.entries()) {
    elements.push(textElement(`**${index + 1}. ${question.prompt}**`));
    if (question.isSecret) {
      elements.push({
        tag: "note",
        elements: [{ tag: "plain_text", content: "请勿在群聊中发送敏感信息；请改用安全渠道完成此项。" }]
      });
      continue;
    }

    const choices = [...(question.options ?? [])];
    if (question.isOther) choices.push("其他");
    if (choices.length === 0) {
      elements.push({
        tag: "note",
        elements: [{ tag: "plain_text", content: "请在群聊中回复此问题。" }]
      });
      continue;
    }
    elements.push({
      tag: "action",
      layout: "flow",
      actions: choices.map((choice) => ({
        tag: "button",
        text: { tag: "plain_text", content: choice },
        value: {
          action: "answer",
          interactionId: input.interactionId,
          questionId: question.id,
          value: choice
        }
      }))
    });
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "blue", title: { tag: "plain_text", content: "Codex 需要补充信息" } },
    elements
  };
}

export function buildResolvedCard(input: ResolvedCardInput): InteractiveCard {
  const elements: InteractiveCardElement[] = [textElement(`**${input.result}**`)];
  if (input.detail) elements.push(textElement(input.detail));
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "grey",
      title: { tag: "plain_text", content: input.title ?? "Codex 请求已处理" }
    },
    elements
  };
}
