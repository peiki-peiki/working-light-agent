import { describe, expect, it, vi } from "vitest";
import { FeishuClient, type FeishuClientDependencies } from "../src/main/feishu/client";
import type { FeishuCard, FeishuCredentialInput } from "../src/main/feishu/types";

interface WebSocketCallbacks {
  onReady: () => void;
  onError: (error: Error) => void;
  onReconnecting: () => void;
  onReconnected: () => void;
}

function createHarness() {
  const handlers: Record<string, (event: unknown) => unknown> = {};
  const apiClients: Array<ReturnType<typeof makeApiClient>> = [];
  const webSockets: Array<{
    callbacks: WebSocketCallbacks;
    start: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];

  function makeApiClient() {
    return {
      create: vi.fn(async () => ({ data: { message_id: `message-${apiClients.length + 1}` } })),
      patch: vi.fn(async () => ({ code: 0 })),
      authenticate: vi.fn(async () => ({ code: 0 })),
      getChat: vi.fn(async () => ({ code: 0, data: { name: "研发群" } }))
    };
  }

  const dependencies: FeishuClientDependencies = {
    createApiClient: vi.fn((_credentials: FeishuCredentialInput) => {
      const client = makeApiClient();
      apiClients.push(client);
      return client;
    }),
    createEventDispatcher: vi.fn(() => ({
      register: (registered) => Object.assign(handlers, registered)
    })),
    createWebSocketClient: vi.fn((_credentials, callbacks) => {
      const webSocket = {
        callbacks,
        start: vi.fn(async () => undefined),
        close: vi.fn()
      };
      webSockets.push(webSocket);
      return webSocket;
    })
  };

  return { apiClients, dependencies, handlers, webSockets };
}

const credentials = { appId: "cli_0123456789abcdef", appSecret: "secret" };

describe("FeishuClient", () => {
  it("stays connecting until the WebSocket handshake is confirmed", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const statuses: unknown[] = [];
    client.onStatus((status) => statuses.push(status));

    await client.start(credentials);

    expect(harness.dependencies.createApiClient).toHaveBeenCalledWith(credentials);
    expect(harness.dependencies.createWebSocketClient).toHaveBeenCalledWith(credentials, expect.any(Object));
    expect(Object.keys(harness.handlers).sort()).toEqual(["card.action.trigger", "im.message.receive_v1"]);
    expect(statuses).toEqual([{ state: "connecting" }]);
    await expect(client.sendText("oc_chat", "too early")).rejects.toThrow("not connected");

    harness.webSockets[0].callbacks.onReady();

    expect(statuses).toEqual([{ state: "connecting" }, { state: "connected" }]);
  });

  it("emits normalized group text messages", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const messages: unknown[] = [];
    client.onMessage((message) => messages.push(message));
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();

    await harness.handlers["im.message.receive_v1"]({
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: "om_message",
        chat_id: "oc_chat",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "你好，Codex" })
      }
    });

    expect(messages).toEqual([{
      messageId: "om_message",
      chatId: "oc_chat",
      chatName: "研发群",
      senderId: "ou_sender",
      text: "你好，Codex"
    }]);
    expect(harness.apiClients[0].getChat).toHaveBeenCalledWith({ path: { chat_id: "oc_chat" } });
  });

  it("caches chat names by chatId", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const messages: Array<{ chatName: string }> = [];
    client.onMessage((message) => messages.push(message));
    await client.start(credentials);
    const receive = harness.handlers["im.message.receive_v1"];
    const event = {
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: "om_message",
        chat_id: "oc_chat",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hello" })
      }
    };

    await receive(event);
    await receive({ ...event, message: { ...event.message, message_id: "om_second" } });

    expect(messages.map(({ chatName }) => chatName)).toEqual(["研发群", "研发群"]);
    expect(harness.apiClients[0].getChat).toHaveBeenCalledTimes(1);
  });

  it("shares an in-flight chat lookup and delivers concurrent messages in order", async () => {
    const harness = createHarness();
    let resolveLookup: ((value: { code: number; data: { name: string } }) => void) | undefined;
    const lookup = new Promise<{ code: number; data: { name: string } }>((resolve) => {
      resolveLookup = resolve;
    });
    const client = new FeishuClient(harness.dependencies);
    const messageIds: string[] = [];
    client.onMessage((message) => messageIds.push(message.messageId));
    await client.start(credentials);
    harness.apiClients[0].getChat.mockReturnValue(lookup);
    const receive = harness.handlers["im.message.receive_v1"];
    const event = {
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: "om_first",
        chat_id: "oc_chat",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "first" })
      }
    };

    const first = receive(event);
    const second = receive({ ...event, message: { ...event.message, message_id: "om_second", content: JSON.stringify({ text: "second" }) } });
    await Promise.resolve();
    expect(harness.apiClients[0].getChat).toHaveBeenCalledTimes(1);
    resolveLookup?.({ code: 0, data: { name: "研发群" } });
    await Promise.all([second, first]);

    expect(messageIds).toEqual(["om_first", "om_second"]);
  });

  it("preserves receive order when independent chat lookups resolve in reverse", async () => {
    const harness = createHarness();
    let resolveFirst: ((value: { code: number; data: { name: string } }) => void) | undefined;
    let resolveSecond: ((value: { code: number; data: { name: string } }) => void) | undefined;
    const firstLookup = new Promise<{ code: number; data: { name: string } }>((resolve) => { resolveFirst = resolve; });
    const secondLookup = new Promise<{ code: number; data: { name: string } }>((resolve) => { resolveSecond = resolve; });
    const client = new FeishuClient(harness.dependencies);
    const messageIds: string[] = [];
    client.onMessage((message) => messageIds.push(message.messageId));
    await client.start(credentials);
    harness.apiClients[0].getChat.mockImplementation(({ path }) =>
      path.chat_id === "oc_first" ? firstLookup : secondLookup);
    const receive = harness.handlers["im.message.receive_v1"];
    const makeEvent = (messageId: string, chatId: string) => ({
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: messageId })
      }
    });

    const first = receive(makeEvent("om_first", "oc_first"));
    const second = receive(makeEvent("om_second", "oc_second"));
    resolveSecond?.({ code: 0, data: { name: "第二群" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(messageIds).toEqual([]);
    resolveFirst?.({ code: 0, data: { name: "第一群" } });
    await Promise.all([first, second]);

    expect(messageIds).toEqual(["om_first", "om_second"]);
  });

  it("falls back safely when chat lookup fails", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const messages: Array<{ chatName: string }> = [];
    const statuses: unknown[] = [];
    client.onMessage((message) => messages.push(message));
    client.onStatus((status) => statuses.push(status));
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();
    harness.apiClients[0].getChat.mockRejectedValueOnce(new Error("chat unavailable"));

    await harness.handlers["im.message.receive_v1"]({
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: "om_message",
        chat_id: "oc_chat",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hello" })
      }
    });

    expect(messages).toEqual([{ messageId: "om_message", chatId: "oc_chat", chatName: "", senderId: "ou_sender", text: "hello" }]);
    expect(statuses.at(-1)).toEqual({ state: "connected" });
  });

  it("filters private, non-text, and malformed message events", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const messages: unknown[] = [];
    client.onMessage((message) => messages.push(message));
    await client.start(credentials);
    const receive = harness.handlers["im.message.receive_v1"];
    const base = {
      sender: { sender_id: { open_id: "ou_sender" } },
      message: {
        message_id: "om_message",
        chat_id: "oc_chat",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "valid" })
      }
    };

    await receive({ ...base, message: { ...base.message, chat_type: "p2p" } });
    await receive({ ...base, message: { ...base.message, message_type: "image" } });
    await receive({ ...base, message: { ...base.message, content: "not-json" } });
    await receive({ ...base, sender: { sender_id: {} } });
    await receive({ ...base, message: { ...base.message, content: JSON.stringify({ text: 1 }) } });

    expect(messages).toEqual([]);
  });

  it("normalizes multi-question actions and ignores malformed answers", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const actions: unknown[] = [];
    client.onCardAction((action) => actions.push(action));
    await client.start(credentials);
    const trigger = harness.handlers["card.action.trigger"];

    await trigger({
      context: { open_chat_id: "oc_chat", open_message_id: "om_card" },
      operator: { open_id: "ou_sender" },
      action: {
        tag: "button",
        value: { action: "answer", interactionId: "interaction-1", questionId: "mode", value: "Safe" }
      }
    });
    await trigger({
      context: { open_chat_id: "oc_chat", open_message_id: "om_card" },
      operator: { open_id: "ou_sender" },
      action: {
        tag: "button",
        value: { action: "answer", interactionId: "interaction-1", questionId: "target", value: "Tests" }
      }
    });
    await trigger({
      context: { open_chat_id: "oc_chat", open_message_id: "om_card" },
      operator: { open_id: "ou_sender" },
      action: { tag: "button", value: { action: "answer", interactionId: "interaction-1", value: "missing id" } }
    });
    await trigger({
      context: { open_chat_id: "oc_chat", open_message_id: "om_card" },
      operator: { open_id: "ou_sender" },
      action: { tag: "button", value: { action: "answer", interactionId: "interaction-1", questionId: "mode", value: "" } }
    });
    await trigger({
      context: { open_chat_id: "oc_chat" },
      operator: { open_id: "ou_sender" },
      action: { tag: "button", value: { action: "unknown", interactionId: "interaction-2" } }
    });
    await trigger({
      context: {},
      operator: { open_id: "ou_sender" },
      action: { tag: "button", value: { action: "approve", interactionId: "interaction-3" } }
    });

    expect(actions).toEqual([{
      chatId: "oc_chat",
      senderId: "ou_sender",
      action: "answer",
      interactionId: "interaction-1",
      questionId: "mode",
      value: "Safe"
    }, {
      chatId: "oc_chat",
      senderId: "ou_sender",
      action: "answer",
      interactionId: "interaction-1",
      questionId: "target",
      value: "Tests"
    }]);
  });

  it("rejects invalid app IDs before starting or testing a connection", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const statuses: unknown[] = [];
    client.onStatus((status) => statuses.push(status));
    const invalid = { appId: "cli_app", appSecret: "secret" };

    await expect(client.start(invalid)).rejects.toThrow("appId");
    await expect(client.testConnection(invalid)).rejects.toThrow("appId");

    expect(harness.dependencies.createApiClient).not.toHaveBeenCalled();
    expect(statuses).toEqual([expect.objectContaining({ state: "error", error: expect.stringContaining("appId") })]);
  });

  it("accepts the hexadecimal app ID format enforced by the SDK", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const legal = { appId: "cli_ABCDEF0123456789", appSecret: "secret" };

    await expect(client.testConnection(legal)).resolves.toBe("cli_ABCDEF0123456789");

    expect(harness.dependencies.createApiClient).toHaveBeenCalledWith(legal);
  });

  it("returns the bot name from the authentication response", async () => {
    const harness = createHarness();
    const api = {
      create: vi.fn(async () => ({ data: { message_id: "message-1" } })),
      patch: vi.fn(async () => ({ code: 0 })),
      authenticate: vi.fn(async () => ({ code: 0, data: { app_name: "研发助手" } })),
      getChat: vi.fn(async () => ({ code: 0, data: { name: "研发群" } }))
    };
    harness.dependencies.createApiClient.mockReturnValueOnce(api);
    const client = new FeishuClient(harness.dependencies);

    await expect(client.testConnection(credentials)).resolves.toBe("研发助手");
  });

  it("uses the Feishu message create and patch APIs", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const card: FeishuCard = { elements: [{ tag: "div", text: { tag: "plain_text", content: "card" } }] };
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();

    await expect(client.sendText("oc_chat", "hello")).resolves.toBe("message-2");
    await expect(client.sendCard("oc_chat", card)).resolves.toBe("message-2");
    await client.updateCard("om_card", card);

    const api = harness.apiClients[0];
    expect(api.create).toHaveBeenNthCalledWith(1, {
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "hello" }) }
    });
    expect(api.create).toHaveBeenNthCalledWith(2, {
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "oc_chat", msg_type: "interactive", content: JSON.stringify(card) }
    });
    expect(api.patch).toHaveBeenCalledWith({
      path: { message_id: "om_card" },
      data: { content: JSON.stringify(card) }
    });
  });

  it("splits oversized text into ordered platform-safe API calls", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();
    const text = Array.from({ length: 20_000 }, (_, index) => `${index % 10}好`).join("");

    await client.sendText("oc_chat", text);

    const payloads = harness.apiClients[0].create.mock.calls.map(([payload]) => payload);
    expect(payloads.length).toBeGreaterThan(1);
    const chunks = payloads.map(({ data }) => JSON.parse(data.content).text as string);
    expect(chunks.join("")).toBe(text);
    expect(payloads.every(({ data }) => Buffer.byteLength(data.content, "utf8") <= 30_000)).toBe(true);
  });

  it("tests credentials with an isolated REST client", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();

    await client.testConnection({ appId: "cli_fedcba9876543210", appSecret: "other-secret" });
    await client.sendText("oc_chat", "still current");

    expect(harness.webSockets).toHaveLength(1);
    expect(harness.apiClients).toHaveLength(2);
    expect(harness.apiClients[1].authenticate).toHaveBeenCalledWith({
      data: { app_id: "cli_fedcba9876543210", app_secret: "other-secret" }
    });
    expect(harness.apiClients[0].create).toHaveBeenCalledTimes(1);
  });

  it("reports asynchronous authentication failures and prevents sending", async () => {
    const harness = createHarness();
    const client = new FeishuClient(harness.dependencies);
    const statuses: unknown[] = [];
    client.onStatus((status) => statuses.push(status));

    await client.start(credentials);
    expect(statuses).toEqual([{ state: "connecting" }]);
    await expect(client.sendText("oc_chat", "not ready")).rejects.toThrow("not connected");

    harness.webSockets[0].callbacks.onError(new Error("invalid app credentials"));

    expect(statuses).toEqual([
      { state: "connecting" },
      { state: "error", error: "invalid app credentials" }
    ]);
    await expect(client.sendText("oc_chat", "no connection")).rejects.toThrow("not connected");
  });

  it("stops idempotently and ignores events from an old generation", async () => {
    const firstHandlers: Record<string, (event: unknown) => unknown> = {};
    const allHandlers: Array<Record<string, (event: unknown) => unknown>> = [];
    const harness = createHarness();
    harness.dependencies.createEventDispatcher = vi.fn(() => {
      const generationHandlers = allHandlers.length === 0 ? firstHandlers : {};
      allHandlers.push(generationHandlers);
      return { register: (registered) => Object.assign(generationHandlers, registered) };
    });
    const client = new FeishuClient(harness.dependencies);
    const messages: unknown[] = [];
    const statuses: unknown[] = [];
    client.onMessage((message) => messages.push(message));
    client.onStatus((status) => statuses.push(status));
    await client.start(credentials);
    harness.webSockets[0].callbacks.onReady();

    await client.stop();
    await client.stop();
    expect(harness.webSockets[0].close).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toEqual({ state: "disabled" });

    await client.start(credentials);
    harness.webSockets[1].callbacks.onReady();
    harness.webSockets[0].callbacks.onReady();
    harness.webSockets[0].callbacks.onError(new Error("old failure"));
    await firstHandlers["im.message.receive_v1"]({
      sender: { sender_id: { open_id: "ou_old" } },
      message: {
        message_id: "om_old",
        chat_id: "oc_old",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "old" })
      }
    });

    expect(messages).toEqual([]);
    expect(statuses.at(-1)).toEqual({ state: "connected" });
  });

  it("drops a chat lookup that resolves after the connection generation changes", async () => {
    const harness = createHarness();
    let resolveLookup: ((value: { code: number; data: { name: string } }) => void) | undefined;
    const client = new FeishuClient(harness.dependencies);
    const messages: unknown[] = [];
    client.onMessage((message) => messages.push(message));
    await client.start(credentials);
    harness.apiClients[0].getChat.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLookup = resolve;
    }));
    const receive = harness.handlers["im.message.receive_v1"];

    const pending = receive({
      sender: { sender_id: { open_id: "ou_old" } },
      message: {
        message_id: "om_old",
        chat_id: "oc_old",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "old" })
      }
    });
    await Promise.resolve();
    await client.start(credentials);
    resolveLookup?.({ code: 0, data: { name: "旧群" } });
    await pending;

    expect(messages).toEqual([]);
  });
});
