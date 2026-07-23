import { Client, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type {
  FeishuCard,
  FeishuCardAction,
  FeishuConnectionStatus,
  FeishuCredentialInput,
  FeishuInboundMessage,
  Unsubscribe
} from "./types";

interface FeishuApiResult {
  code?: number;
  msg?: string;
  data?: { message_id?: string };
}

interface FeishuMessageCreatePayload {
  params: { receive_id_type: "chat_id" };
  data: { receive_id: string; msg_type: "text" | "interactive"; content: string };
}

interface FeishuMessagePatchPayload {
  path: { message_id: string };
  data: { content: string };
}

interface FeishuAuthenticationPayload {
  data: { app_id: string; app_secret: string };
}

export interface FeishuApiClientAdapter {
  create(payload: FeishuMessageCreatePayload): Promise<FeishuApiResult>;
  patch(payload: FeishuMessagePatchPayload): Promise<FeishuApiResult>;
  authenticate(payload: FeishuAuthenticationPayload): Promise<FeishuApiResult>;
}

export interface FeishuEventDispatcherAdapter {
  register(handlers: Record<string, (event: unknown) => unknown>): void;
  raw?: unknown;
}

export interface FeishuWebSocketCallbacks {
  onReady: () => void;
  onError: (error: Error) => void;
  onReconnecting: () => void;
  onReconnected: () => void;
}

export interface FeishuWebSocketAdapter {
  start(dispatcher: FeishuEventDispatcherAdapter): Promise<void>;
  close(): void;
}

export interface FeishuClientDependencies {
  createApiClient(credentials: FeishuCredentialInput): FeishuApiClientAdapter;
  createEventDispatcher(): FeishuEventDispatcherAdapter;
  createWebSocketClient(
    credentials: FeishuCredentialInput,
    callbacks: FeishuWebSocketCallbacks
  ): FeishuWebSocketAdapter;
}

const defaultDependencies: FeishuClientDependencies = {
  createApiClient(credentials) {
    const client = new Client({ appId: credentials.appId, appSecret: credentials.appSecret });
    return {
      create: (payload) => client.im.v1.message.create(payload),
      patch: (payload) => client.im.v1.message.patch(payload),
      authenticate: (payload) => client.auth.v3.tenantAccessToken.internal(payload)
    };
  },
  createEventDispatcher() {
    const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error });
    return {
      raw: dispatcher,
      register: (handlers) => {
        dispatcher.register(handlers);
      }
    };
  },
  createWebSocketClient(credentials, callbacks) {
    const webSocket = new WSClient({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      loggerLevel: LoggerLevel.error,
      onReady: callbacks.onReady,
      onError: callbacks.onError,
      onReconnecting: callbacks.onReconnecting,
      onReconnected: callbacks.onReconnected
    });
    return {
      start: (dispatcher) => webSocket.start({
        eventDispatcher: (dispatcher.raw ?? dispatcher) as EventDispatcher
      }),
      close: () => webSocket.close({ force: true })
    };
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isAction = (value: unknown): value is FeishuCardAction["action"] =>
  value === "approve" || value === "reject" || value === "answer";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertCredentials(credentials: FeishuCredentialInput): void {
  if (!credentials.appId.trim() || !credentials.appSecret.trim()) {
    throw new Error("Feishu appId and appSecret are required");
  }
}

function assertApiSuccess(result: FeishuApiResult, operation: string): void {
  if (result.code !== undefined && result.code !== 0) {
    throw new Error(`${operation} failed: ${result.msg ?? `Feishu API error ${result.code}`}`);
  }
}

export class FeishuClient {
  private readonly messageListeners = new Set<(message: FeishuInboundMessage) => void>();
  private readonly cardActionListeners = new Set<(action: FeishuCardAction) => void>();
  private readonly statusListeners = new Set<(status: FeishuConnectionStatus) => void>();
  private apiClient?: FeishuApiClientAdapter;
  private dispatcher?: FeishuEventDispatcherAdapter;
  private webSocket?: FeishuWebSocketAdapter;
  private generation = 0;
  private status: FeishuConnectionStatus = { state: "disabled" };

  constructor(private readonly dependencies: FeishuClientDependencies = defaultDependencies) {}

  async start(credentials: FeishuCredentialInput): Promise<void> {
    assertCredentials(credentials);
    const previousWebSocket = this.webSocket;
    const generation = ++this.generation;
    this.apiClient = undefined;
    this.dispatcher = undefined;
    this.webSocket = undefined;
    previousWebSocket?.close();
    this.setStatus({ state: "connecting" });

    try {
      const apiClient = this.dependencies.createApiClient(credentials);
      const dispatcher = this.dependencies.createEventDispatcher();
      const webSocket = this.dependencies.createWebSocketClient(credentials, {
        onReady: () => this.handleStatusCallback(generation, { state: "connected" }),
        onError: (error) => this.handleStatusCallback(generation, { state: "error", error: error.message }),
        onReconnecting: () => this.handleStatusCallback(generation, { state: "connecting" }),
        onReconnected: () => this.handleStatusCallback(generation, { state: "connected" })
      });
      dispatcher.register({
        "im.message.receive_v1": (event) => this.handleMessage(generation, event),
        "card.action.trigger": (event) => this.handleCardAction(generation, event)
      });
      if (generation !== this.generation) {
        webSocket.close();
        throw new Error("Feishu connection changed");
      }
      this.apiClient = apiClient;
      this.dispatcher = dispatcher;
      this.webSocket = webSocket;
      await webSocket.start(dispatcher);
      if (generation !== this.generation || this.webSocket !== webSocket) {
        throw new Error("Feishu connection changed");
      }
      if (this.status.state === "connecting") this.setStatus({ state: "connected" });
    } catch (error: unknown) {
      if (generation === this.generation) {
        const webSocket = this.webSocket;
        this.apiClient = undefined;
        this.dispatcher = undefined;
        this.webSocket = undefined;
        webSocket?.close();
        this.setStatus({ state: "error", error: errorMessage(error) });
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.webSocket && this.status.state === "disabled") return;
    ++this.generation;
    const webSocket = this.webSocket;
    this.apiClient = undefined;
    this.dispatcher = undefined;
    this.webSocket = undefined;
    webSocket?.close();
    this.setStatus({ state: "disabled" });
  }

  async testConnection(credentials: FeishuCredentialInput): Promise<void> {
    assertCredentials(credentials);
    const client = this.dependencies.createApiClient(credentials);
    const result = await client.authenticate({
      data: { app_id: credentials.appId, app_secret: credentials.appSecret }
    });
    assertApiSuccess(result, "Feishu authentication");
  }

  async sendText(chatId: string, text: string): Promise<string> {
    const result = await this.requireApiClient().create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) }
    });
    return this.readMessageId(result, "Feishu text message");
  }

  async sendCard(chatId: string, card: FeishuCard): Promise<string> {
    const result = await this.requireApiClient().create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) }
    });
    return this.readMessageId(result, "Feishu card message");
  }

  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    const result = await this.requireApiClient().patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) }
    });
    assertApiSuccess(result, "Feishu card update");
  }

  onMessage(listener: (message: FeishuInboundMessage) => void): Unsubscribe {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onCardAction(listener: (action: FeishuCardAction) => void): Unsubscribe {
    this.cardActionListeners.add(listener);
    return () => this.cardActionListeners.delete(listener);
  }

  onStatus(listener: (status: FeishuConnectionStatus) => void): Unsubscribe {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private requireApiClient(): FeishuApiClientAdapter {
    if (!this.apiClient || !this.webSocket || this.status.state !== "connected") {
      throw new Error("Feishu client is not connected");
    }
    return this.apiClient;
  }

  private readMessageId(result: FeishuApiResult, operation: string): string {
    assertApiSuccess(result, operation);
    const messageId = result.data?.message_id;
    if (!messageId) throw new Error(`${operation} failed: response did not include message_id`);
    return messageId;
  }

  private handleStatusCallback(generation: number, status: FeishuConnectionStatus): void {
    if (generation === this.generation) this.setStatus(status);
  }

  private handleMessage(generation: number, event: unknown): void {
    if (generation !== this.generation || !isRecord(event) || !isRecord(event.sender) ||
        !isRecord(event.sender.sender_id) || !isRecord(event.message)) return;
    const senderId = event.sender.sender_id.open_id;
    const message = event.message;
    if (!isString(senderId) || !isString(message.message_id) || !isString(message.chat_id) ||
        message.chat_type !== "group" || message.message_type !== "text" || !isString(message.content)) return;

    let content: unknown;
    try {
      content = JSON.parse(message.content);
    } catch {
      return;
    }
    if (!isRecord(content) || !isString(content.text)) return;
    const chatName = isString(message.chat_name) ? message.chat_name : "";
    this.emit(this.messageListeners, {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatName,
      senderId,
      text: content.text
    });
  }

  private handleCardAction(generation: number, event: unknown): void {
    if (generation !== this.generation || !isRecord(event) || !isRecord(event.operator) ||
        !isRecord(event.action) || event.action.tag !== "button" || !isRecord(event.action.value)) return;
    const context = isRecord(event.context) ? event.context : undefined;
    const chatId = context?.open_chat_id ?? event.open_chat_id;
    const senderId = event.operator.open_id;
    const action = event.action.value.action;
    const interactionId = event.action.value.interactionId;
    const value = event.action.value.value;
    if (!isString(chatId) || !isString(senderId) || !isAction(action) || !isString(interactionId) ||
        (value !== undefined && !isString(value))) return;
    this.emit(this.cardActionListeners, {
      chatId,
      senderId,
      action,
      interactionId,
      ...(isString(value) ? { value } : {})
    });
  }

  private setStatus(status: FeishuConnectionStatus): void {
    if (this.status.state === status.state && this.status.error === status.error) return;
    this.status = status;
    this.emit(this.statusListeners, status);
  }

  private emit<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of listeners) {
      try {
        listener(value);
      } catch {}
    }
  }
}
