import type { AgentState, AppState, StateRevision } from "../../shared/state";
import type { Store } from "../../shared/store";
import type {
  ChatBinding,
  ChatBindings,
  DiscoveredChat,
  FeishuCredentialInput,
  IntegrationPreferences,
  IntegrationPreferencesInput,
  IntegrationStatus,
  IntegrationView,
  ManagedTurnState
} from "../../shared/integration";
import type { IntegrationStore } from "../../shared/integrationStore";
import { validateBoundDirectory } from "../../shared/pathPolicy";
import { CodexAppServerClient } from "../codex/appServerClient";
import type { CodexSessionPort, ManagedStateSink, SessionManagerOptions, SessionStorePort } from "./types";
import type {
  FeishuCardAction,
  FeishuConnectionStatus,
  FeishuInboundMessage,
  Unsubscribe
} from "../feishu/types";
import { FeishuClient } from "../feishu/client";
import { SessionManager } from "./sessionManager";
import type { SecretStore } from "./secretStore";

interface CodexServicePort extends CodexSessionPort {
  stop(): Promise<void>;
  getVersion(): string | undefined;
}

interface FeishuServicePort {
  start(credentials: FeishuCredentialInput): Promise<void>;
  stop(): Promise<void>;
  testConnection(credentials: FeishuCredentialInput): Promise<string>;
  sendText: SessionManagerOptions["messenger"]["sendText"];
  sendCard: SessionManagerOptions["messenger"]["sendCard"];
  updateCard: SessionManagerOptions["messenger"]["updateCard"];
  onMessage(listener: (message: FeishuInboundMessage) => void): Unsubscribe;
  onCardAction(listener: (action: FeishuCardAction) => void): Unsubscribe;
  onStatus(listener: (status: FeishuConnectionStatus) => void): Unsubscribe;
}

interface SessionManagerPort {
  handleMessage(message: FeishuInboundMessage): Promise<void>;
  handleCardAction(action: FeishuCardAction): Promise<void>;
  rebind(binding: ChatBinding): Promise<void>;
  getTurnState(chatId: string): ManagedTurnState;
  dispose(): void;
}

interface AppStateStorePort {
  conditionalUpdateAgentState(
    agent: "codex",
    state: AgentState,
    message: string | undefined,
    expectedRevision: number,
    owner: "feishu"
  ): Promise<AppState | undefined>;
  getStateRevision(agent: "codex"): Promise<StateRevision>;
}

interface SecretStorePort {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): string;
  decryptString(encrypted: string): string;
}

export interface IntegrationServiceDependencies {
  integrationStore: IntegrationStore;
  appStore: AppStateStorePort;
  secretStore: SecretStorePort;
  createCodexClient(preferences: IntegrationPreferences["codex"]): CodexServicePort;
  createFeishuClient(): FeishuServicePort;
  createSessionManager(options: SessionManagerOptions): SessionManagerPort;
  validateBoundDirectory(candidate: string, roots: string[]): Promise<string>;
  now(): number;
}

export interface BindChatInput {
  chatId: string;
  chatName: string;
  workDir: string;
}

interface Runtime {
  codex: CodexServicePort;
  feishu: FeishuServicePort;
  manager: SessionManagerPort;
  subscriptions: Unsubscribe[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function preferencesEqual(left: IntegrationPreferences, right: IntegrationPreferences): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class IntegrationService {
  private runtime?: Runtime;
  private operationQueue: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private nextManagedStateEpoch = 0;
  private activeManagedStateEpoch?: number;
  private managedStateGeneration = 0;
  private managedStateQueue: Promise<void> = Promise.resolve();
  private readonly discoveredChats = new Map<string, DiscoveredChat>();
  private status: IntegrationStatus = {
    connection: "disabled",
    codexRunning: false,
    turns: {}
  };

  constructor(private readonly dependencies: IntegrationServiceDependencies) {}

  start(): Promise<void> {
    return this.enqueue(() => this.startInternal());
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.stopInternal());
  }

  restart(): Promise<void> {
    return this.enqueue(async () => {
      await this.stopInternal();
      await this.startInternal();
    });
  }

  applyPreferences(input: IntegrationPreferencesInput): Promise<IntegrationView> {
    return this.enqueue(async () => {
      const current = await this.dependencies.integrationStore.readPreferences();
      if (input.enabled && !this.dependencies.secretStore.isEncryptionAvailable()) {
        throw new Error("安全存储不可用，无法启用飞书集成");
      }
      if (input.enabled && !input.appSecret && !current.encryptedAppSecret) {
        throw new Error("飞书应用密钥尚未配置");
      }
      const encryptedAppSecret = input.appSecret
        ? this.dependencies.secretStore.encryptString(input.appSecret)
        : current.encryptedAppSecret;
      const next: IntegrationPreferences = {
        version: 1,
        enabled: input.enabled,
        appId: input.appId,
        encryptedAppSecret,
        allowedDirectories: [...input.allowedDirectories],
        codex: { ...input.codex, sandbox: "workspace-write" }
      };
      if (!preferencesEqual(current, next)) {
        const wasRunning = this.runtime !== undefined;
        const identityChanged = current.appId !== next.appId ||
          current.encryptedAppSecret !== next.encryptedAppSecret;
        const previousDiscoveries = identityChanged ? new Map(this.discoveredChats) : undefined;
        if (identityChanged) this.discoveredChats.clear();
        try {
          await this.dependencies.integrationStore.writePreferences(next);
          await this.stopInternal();
          await this.startInternal(next);
        } catch (error: unknown) {
          if (previousDiscoveries) {
            this.discoveredChats.clear();
            for (const [chatId, chat] of previousDiscoveries) this.discoveredChats.set(chatId, chat);
          }
          try { await this.dependencies.integrationStore.writePreferences(current); } catch {}
          await this.stopInternal();
          if (wasRunning) {
            try { await this.startInternal(current); } catch {}
          }
          throw error;
        }
      }
      return this.getStatusInternal(next);
    });
  }

  getStatus(): Promise<IntegrationView> {
    return this.enqueue(() => this.getStatusInternal());
  }

  async testFeishu(credentials: FeishuCredentialInput): Promise<{ botName: string }> {
    const temporaryClient = this.dependencies.createFeishuClient();
    try {
      const botName = await temporaryClient.testConnection(credentials);
      return { botName };
    } finally {
      try { await temporaryClient.stop(); } catch {}
    }
  }

  bindChat(input: BindChatInput): Promise<ChatBinding> {
    return this.enqueue(async () => {
      const preferences = await this.dependencies.integrationStore.readPreferences();
      const workDir = await this.dependencies.validateBoundDirectory(
        input.workDir,
        preferences.allowedDirectories
      );
      const binding: ChatBinding = {
        chatId: input.chatId,
        chatName: input.chatName,
        workDir,
        updatedAt: this.dependencies.now()
      };
      await this.dependencies.integrationStore.saveBinding(binding);
      if (this.runtime) await this.runtime.manager.rebind(binding);
      return binding;
    });
  }

  removeBinding(chatId: string): Promise<void> {
    return this.enqueue(async () => {
      const binding = (await this.dependencies.integrationStore.readBindings()).bindings[chatId];
      if (binding && this.runtime) {
        await this.runtime.manager.rebind({
          ...binding,
          threadId: undefined,
          updatedAt: this.dependencies.now()
        });
      }
      await this.dependencies.integrationStore.removeBinding(chatId);
    });
  }

  clearChatSession(chatId: string): Promise<void> {
    return this.enqueue(async () => {
      const binding = (await this.dependencies.integrationStore.readBindings()).bindings[chatId];
      if (!binding) throw new Error("飞书群尚未绑定工作目录");
      const cleared = { ...binding, threadId: undefined, updatedAt: this.dependencies.now() };
      await this.dependencies.integrationStore.setThreadId(chatId, undefined);
      if (this.runtime) await this.runtime.manager.rebind(cleared);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async startInternal(preferences?: IntegrationPreferences): Promise<void> {
    if (this.runtime) return;
    const current = preferences ?? await this.dependencies.integrationStore.readPreferences();
    if (!current.enabled) {
      this.status = { connection: "disabled", codexRunning: false, turns: {} };
      return;
    }
    if (!this.dependencies.secretStore.isEncryptionAvailable()) {
      const error = new Error("安全存储不可用，无法启用飞书集成");
      this.setStartError(error);
      throw error;
    }
    if (!current.encryptedAppSecret) {
      const error = new Error("飞书应用密钥尚未配置");
      this.setStartError(error);
      throw error;
    }

    const generation = ++this.lifecycleGeneration;
    const codex = this.dependencies.createCodexClient(current.codex);
    const feishu = this.dependencies.createFeishuClient();
    const subscriptions: Unsubscribe[] = [];
    let manager: SessionManagerPort | undefined;
    const managedStateEpoch = ++this.nextManagedStateEpoch;
    this.activeManagedStateEpoch = managedStateEpoch;
    this.managedStateGeneration = 0;
    this.status = { connection: "connecting", codexRunning: false, turns: {} };
    try {
      const appSecret = this.dependencies.secretStore.decryptString(current.encryptedAppSecret);
      await codex.start();
      this.status = { ...this.status, codexRunning: true, codexVersion: codex.getVersion() };
      manager = this.dependencies.createSessionManager({
        codex,
        messenger: feishu,
        store: this.createValidatedSessionStore(),
        stateSink: this.createManagedStateSink(managedStateEpoch),
        ...(current.codex.model ? { model: current.codex.model } : {}),
        reasoningEffort: current.codex.reasoningEffort
      });
      subscriptions.push(feishu.onMessage((message) => {
        this.discoveredChats.set(message.chatId, { chatId: message.chatId, chatName: message.chatName });
        void manager?.handleMessage(message).catch(() => undefined);
      }));
      subscriptions.push(feishu.onCardAction((action) => {
        void manager?.handleCardAction(action).catch(() => undefined);
      }));
      subscriptions.push(feishu.onStatus((next) => this.applyFeishuStatus(generation, next)));
      await feishu.start({ appId: current.appId, appSecret });
      this.runtime = { codex, feishu, manager, subscriptions };
    } catch (error: unknown) {
      ++this.lifecycleGeneration;
      if (this.activeManagedStateEpoch === managedStateEpoch) this.activeManagedStateEpoch = undefined;
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
      manager?.dispose();
      try { await feishu.stop(); } catch {}
      try { await codex.stop(); } catch {}
      this.setStartError(error);
      throw error;
    }
  }

  private async stopInternal(): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) {
      this.status = { connection: "disabled", codexRunning: false, turns: {} };
      return;
    }
    this.runtime = undefined;
    ++this.lifecycleGeneration;
    this.activeManagedStateEpoch = undefined;
    for (const unsubscribe of runtime.subscriptions.splice(0)) unsubscribe();
    runtime.manager.dispose();
    try { await runtime.feishu.stop(); } catch {}
    try { await runtime.codex.stop(); } catch {}
    this.status = { connection: "disabled", codexRunning: false, turns: {} };
  }

  private async getStatusInternal(preferences?: IntegrationPreferences): Promise<IntegrationView> {
    const [current, bindings] = await Promise.all([
      preferences ? Promise.resolve(preferences) : this.dependencies.integrationStore.readPreferences(),
      this.dependencies.integrationStore.readBindings()
    ]);
    const { encryptedAppSecret: _encryptedAppSecret, ...visiblePreferences } = current;
    const bindingList = Object.values(bindings.bindings);
    const chats = new Map(this.discoveredChats);
    for (const binding of bindingList) {
      chats.set(binding.chatId, { chatId: binding.chatId, chatName: binding.chatName });
    }
    const discoveredChats = [...chats.values()];
    const turns = Object.fromEntries(discoveredChats.map(({ chatId }) => [
      chatId,
      this.runtime?.manager.getTurnState(chatId) ?? "idle"
    ]));
    return {
      preferences: { ...visiblePreferences, hasAppSecret: Boolean(current.encryptedAppSecret) },
      bindings: bindingList,
      discoveredChats,
      status: { ...this.status, turns }
    };
  }

  private createManagedStateSink(epoch: number): ManagedStateSink {
    let expectedRevision: number | undefined;
    let invalidated = false;
    return {
      setCodexState: async (state, message, ownership) => {
        const lifecycle = this.lifecycleGeneration;
        const operation = this.managedStateQueue.then(async () => {
          if (ownership.owner !== "feishu" || epoch !== this.activeManagedStateEpoch ||
              lifecycle !== this.lifecycleGeneration || ownership.generation < this.managedStateGeneration) return false;
          if (ownership.generation > this.managedStateGeneration) {
            this.managedStateGeneration = ownership.generation;
            expectedRevision = (await this.dependencies.appStore.getStateRevision("codex")).revision;
            invalidated = false;
          }
          if (expectedRevision === undefined || invalidated) return false;
          const applied = await this.dependencies.appStore.conditionalUpdateAgentState(
            "codex",
            state,
            message,
            expectedRevision,
            "feishu"
          );
          const appliedRevision = applied?.stateRevision?.codex;
          if (!appliedRevision) {
            invalidated = true;
            return false;
          }
          expectedRevision = appliedRevision.revision;
          const current = await this.dependencies.appStore.getStateRevision("codex");
          const ownsState = epoch === this.activeManagedStateEpoch && lifecycle === this.lifecycleGeneration &&
            current.revision === expectedRevision && current.owner === "feishu";
          if (!ownsState) invalidated = true;
          return ownsState;
        });
        this.managedStateQueue = operation.then(() => undefined, () => undefined);
        return operation;
      }
    };
  }

  private createValidatedSessionStore(): SessionStorePort {
    const validateBindings = async (bindings: ChatBindings): Promise<ChatBindings> => {
      const preferences = await this.dependencies.integrationStore.readPreferences();
      await Promise.all(Object.values(bindings.bindings).map((binding) =>
        this.dependencies.validateBoundDirectory(binding.workDir, preferences.allowedDirectories)));
      return bindings;
    };
    return {
      readBindings: async () => validateBindings(await this.dependencies.integrationStore.readBindings()),
      setThreadId: (chatId, threadId) => this.dependencies.integrationStore.setThreadId(chatId, threadId),
      markMessageSeen: (messageId, ttlMs) => this.dependencies.integrationStore.markMessageSeen(messageId, ttlMs),
      saveBinding: async (binding) => {
        const preferences = await this.dependencies.integrationStore.readPreferences();
        await this.dependencies.validateBoundDirectory(binding.workDir, preferences.allowedDirectories);
        await this.dependencies.integrationStore.saveBinding(binding);
      }
    };
  }

  private applyFeishuStatus(generation: number, next: FeishuConnectionStatus): void {
    if (generation !== this.lifecycleGeneration) return;
    this.status = {
      ...this.status,
      connection: next.state,
      ...(next.error ? { lastError: next.error } : { lastError: undefined })
    };
  }

  private setStartError(error: unknown): void {
    this.status = {
      connection: "error",
      codexRunning: false,
      turns: {},
      lastError: errorMessage(error)
    };
  }
}

export function createIntegrationService(
  integrationStore: IntegrationStore,
  appStore: Store,
  secretStore: SecretStore
): IntegrationService {
  return new IntegrationService({
    integrationStore,
    appStore,
    secretStore,
    createCodexClient: (preferences) => new CodexAppServerClient({ executable: preferences.executable }),
    createFeishuClient: () => new FeishuClient(),
    createSessionManager: (options) => new SessionManager(options),
    validateBoundDirectory,
    now: Date.now
  });
}
