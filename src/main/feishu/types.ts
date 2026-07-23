import type { FeishuCredentialInput, IntegrationConnectionState } from "../../shared/integration";

export type { FeishuCredentialInput, IntegrationConnectionState };

export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  senderId: string;
  text: string;
}

interface FeishuCardActionBase {
  chatId: string;
  senderId: string;
  interactionId: string;
}

export type FeishuCardAction =
  | (FeishuCardActionBase & { action: "approve" | "reject" })
  | (FeishuCardActionBase & { action: "answer"; questionId: string; value: string });

export interface FeishuCardText {
  tag: "plain_text" | "lark_md";
  content: string;
}

export interface FeishuCardButton {
  tag: "button";
  text: FeishuCardText;
  type?: "default" | "primary" | "danger";
  value: Record<string, string>;
}

export type FeishuCardElement =
  | { tag: "div"; text: FeishuCardText }
  | { tag: "note"; elements: FeishuCardText[] }
  | { tag: "action"; layout?: "bisected" | "trisection" | "flow"; actions: FeishuCardButton[] };

export interface FeishuCard {
  config?: {
    update_multi?: boolean;
    wide_screen_mode?: boolean;
  };
  header?: {
    template?: "blue" | "orange" | "grey";
    title: FeishuCardText;
  };
  elements: FeishuCardElement[];
}

export interface FeishuConnectionStatus {
  state: IntegrationConnectionState;
  error?: string;
}

export type Unsubscribe = () => void;
