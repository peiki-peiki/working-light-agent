import type { FeishuCard, FeishuCardElement } from "./types";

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

type Segmenter = { segment(input: string): Iterable<{ segment: string }> };
type SegmenterConstructor = new (locales?: string | string[], options?: { granularity: "grapheme" }) => Segmenter;

function fallbackGraphemes(text: string): string[] {
  const graphemes: string[] = [];
  let current = "";
  let joinNext = false;
  let regionalIndicators = 0;
  for (const point of Array.from(text)) {
    const isExtension = /[\p{M}\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]/u.test(point);
    const isRegionalIndicator = /[\u{1F1E6}-\u{1F1FF}]/u.test(point);
    const joinsRegionalPair = isRegionalIndicator && regionalIndicators === 1;
    if (!current) current = point;
    else if (joinNext || point === "\u200d" || isExtension || joinsRegionalPair) current += point;
    else {
      graphemes.push(current);
      current = point;
    }
    joinNext = point === "\u200d";
    regionalIndicators = isRegionalIndicator ? (joinsRegionalPair ? 0 : 1) : 0;
  }
  if (current) graphemes.push(current);
  return graphemes;
}

function graphemes(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;
  if (!Segmenter) return fallbackGraphemes(text);
  return Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);
}

function serializedContentBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

export function splitFeishuText(text: string, maxSerializedBytes: number): string[] {
  if (!Number.isInteger(maxSerializedBytes) || maxSerializedBytes <= 0)
    throw new Error("maxSerializedBytes must be a positive integer");
  if (text.length === 0) return [];

  const remaining = graphemes(text);
  const fixedBytes = Buffer.byteLength(JSON.stringify({ text: "" }), "utf8");
  const byteLengths = remaining.map(serializedContentBytes);
  const chunks: string[] = [];
  let offset = 0;
  let end = 0;
  let contentBytes = 0;
  let lastNewline = -1;
  while (offset < remaining.length) {
    while (end < remaining.length && fixedBytes + contentBytes + byteLengths[end] <= maxSerializedBytes) {
      contentBytes += byteLengths[end];
      end += 1;
      if (remaining[end - 1].includes("\n")) lastNewline = end;
    }
    if (end === offset) {
      const required = fixedBytes + byteLengths[offset];
      throw new Error(`maxSerializedBytes must be at least ${required} bytes for one grapheme`);
    }
    if (end === remaining.length) {
      chunks.push(remaining.slice(offset).join(""));
      break;
    }
    const split = lastNewline > offset ? lastNewline : end;
    chunks.push(remaining.slice(offset, split).join(""));
    while (offset < split) {
      contentBytes -= byteLengths[offset];
      offset += 1;
    }
    lastNewline = -1;
  }
  return chunks;
}

function textElement(content: string): FeishuCardElement {
  return { tag: "div", text: { tag: "lark_md", content } };
}

export function buildApprovalCard(input: ApprovalCardInput): FeishuCard {
  const decisions = input.decisions ?? ["approve", "reject"];
  const actions = decisions.map((action) => ({
    tag: "button" as const,
    text: { tag: "plain_text" as const, content: action === "approve" ? "同意" : "拒绝" },
    type: action === "approve" ? ("primary" as const) : ("danger" as const),
    value: { action, interactionId: input.interactionId }
  }));
  const elements: FeishuCardElement[] = [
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

export function buildQuestionCard(input: QuestionCardInput): FeishuCard {
  const elements: FeishuCardElement[] = [];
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

export function buildResolvedCard(input: ResolvedCardInput): FeishuCard {
  const elements: FeishuCardElement[] = [textElement(`**${input.result}**`)];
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
