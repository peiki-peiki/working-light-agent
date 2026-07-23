import type { FeishuCredentialInput, IntegrationConnectionState } from "../../shared/integration";

export type { FeishuCredentialInput, IntegrationConnectionState };

export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  senderId: string;
  text: string;
}

export interface FeishuCardAction {
  chatId: string;
  senderId: string;
  action: "approve" | "reject" | "answer";
  interactionId: string;
  value?: string;
}

export type FeishuCard = object;

export interface FeishuConnectionStatus {
  state: IntegrationConnectionState;
  error?: string;
}

export type Unsubscribe = () => void;
