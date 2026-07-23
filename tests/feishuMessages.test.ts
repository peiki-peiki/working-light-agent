import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  buildApprovalCard,
  buildQuestionCard,
  buildResolvedCard,
  splitFeishuText
} from "../src/main/feishu/messages";
import type { FeishuCard } from "../src/main/feishu/types";

function collectButtons(value: unknown): Array<Record<string, unknown>> {
  const buttons: Array<Record<string, unknown>> = [];
  const visit = (item: unknown) => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!item || typeof item !== "object") return;
    const record = item as Record<string, unknown>;
    if (record.tag === "button") buttons.push(record);
    Object.values(record).forEach(visit);
  };
  visit(value);
  return buttons;
}

describe("splitFeishuText", () => {
  it("returns no messages for empty text and rejects an invalid byte limit", () => {
    expect(splitFeishuText("", 16)).toEqual([]);
    expect(() => splitFeishuText("text", 0)).toThrow("positive integer");
  });

  it("splits ordinary text by serialized JSON UTF-8 bytes without losing content", () => {
    const chunks = splitFeishuText("abcdefghij", 15);
    expect(chunks).toEqual(["abcd", "efgh", "ij"]);
    expect(chunks.join("")).toBe("abcdefghij");
    expect(chunks.every((chunk) => Buffer.byteLength(JSON.stringify({ text: chunk }), "utf8") <= 15)).toBe(true);
  });

  it("prefers a newline boundary and does not split emoji graphemes", () => {
    expect(splitFeishuText("abc\ndefgh", 16)).toEqual(["abc\n", "defgh"]);
    const chunks = splitFeishuText("A😀B😀C", 16);
    expect(chunks).toEqual(["A😀", "B😀", "C"]);
    expect(splitFeishuText("X👨‍👩‍👧‍👦Y", 37)).toEqual(["X👨‍👩‍👧‍👦", "Y"]);
  });

  it("accounts for JSON escaping of quotes and backslashes", () => {
    const chunks = splitFeishuText("a\"\\b", 14);
    expect(chunks).toEqual(["a\"", "\\b"]);
    expect(chunks.every((chunk) => Buffer.byteLength(JSON.stringify({ text: chunk }), "utf8") <= 14)).toBe(true);
  });

  it("rejects a byte limit too small for one grapheme", () => {
    expect(() => splitFeishuText("👨‍👩‍👧‍👦", 35)).toThrow("at least 36");
  });

  it("measures each grapheme once for large text", () => {
    const text = "a".repeat(2_000);
    const stringify = vi.spyOn(JSON, "stringify");
    let chunks: string[] = [];
    let measuredTextLength = 0;
    try {
      chunks = splitFeishuText(text, 2_011);
      measuredTextLength = stringify.mock.calls.reduce((total, [value]) => {
        const measured = value as { text?: unknown };
        return total + (typeof measured.text === "string" ? measured.text.length : 0);
      }, 0);
    } finally {
      stringify.mockRestore();
    }

    expect(chunks).toEqual([text]);
    expect(measuredTextLength).toBeLessThanOrEqual(text.length);
  });
});

describe("Feishu cards", () => {
  it("keeps message builders independent from SDK card types", () => {
    const source = readFileSync(new URL("../src/main/feishu/messages.ts", import.meta.url), "utf8");
    expect(source).not.toContain("@larksuiteoapi/node-sdk");
  });

  it("builds a Chinese approval card with single-use interaction actions", () => {
    const card: FeishuCard = buildApprovalCard({
      approvalId: "approval-1",
      interactionId: "interaction-1",
      summary: "运行 pnpm test",
      workDir: "/repo",
      decisions: ["approve", "reject"]
    });

    expect(card.header?.title.content).toBe("Codex 请求确认");
    expect(card.config?.update_multi).toBe(true);
    expect(JSON.stringify(card)).toContain("/repo");
    expect(JSON.stringify(card)).toContain("approval-1");
    expect(collectButtons(card).map((button) => button.value)).toEqual([
      { action: "approve", interactionId: "interaction-1" },
      { action: "reject", interactionId: "interaction-1" }
    ]);
  });

  it("renders every question and option but never offers a public secret answer", () => {
    const card: FeishuCard = buildQuestionCard({
      interactionId: "interaction-q",
      questions: [
        { id: "mode", prompt: "选择模式", options: ["Fast", "Safe"], isSecret: false, isOther: true },
        { id: "notes", prompt: "补充说明", isSecret: false, isOther: false },
        { id: "token", prompt: "输入令牌", options: ["直接粘贴令牌"], isSecret: true, isOther: true }
      ]
    });

    const serialized = JSON.stringify(card);
    expect(serialized).toContain("选择模式");
    expect(serialized).toContain("补充说明");
    expect(serialized).toContain("输入令牌");
    expect(serialized).toContain("请勿在群聊中发送敏感信息");
    const values = collectButtons(card).map((button) => button.value);
    expect(values).toContainEqual({
      action: "answer",
      interactionId: "interaction-q",
      questionId: "mode",
      value: "Fast"
    });
    expect(values).not.toEqual(expect.arrayContaining([expect.objectContaining({ questionId: "token" })]));
    expect(serialized).not.toContain("直接粘贴令牌");
  });

  it("builds a resolved card that states the result and has no buttons", () => {
    const card: FeishuCard = buildResolvedCard({
      title: "请求已处理",
      result: "已拒绝",
      detail: "由 user-1 操作"
    });
    expect(JSON.stringify(card)).toContain("已拒绝");
    expect(collectButtons(card)).toEqual([]);
  });
});
