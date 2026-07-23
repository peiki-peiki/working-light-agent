export type IntegrationConnectionState = "disabled" | "connecting" | "connected" | "error";

export type ManagedTurnState = "idle" | "working" | "waiting" | "error";

export interface CodexIntegrationPreferences {
  executable: string;
  model: string;
  reasoningEffort: "low" | "medium" | "high" | "xhigh";
  sandbox: "workspace-write";
}

export interface IntegrationPreferences {
  version: 1;
  enabled: boolean;
  appId: string;
  encryptedAppSecret: string;
  allowedDirectories: string[];
  codex: CodexIntegrationPreferences;
}

export interface ChatBinding {
  chatId: string;
  chatName: string;
  workDir: string;
  threadId?: string;
  updatedAt: number;
}

export interface ChatBindings {
  version: 1;
  bindings: Record<string, ChatBinding>;
}

export interface DiscoveredChat {
  chatId: string;
  chatName: string;
}

export interface IntegrationStatus {
  connection: IntegrationConnectionState;
  botName?: string;
  lastError?: string;
  codexRunning: boolean;
  codexVersion?: string;
  turns: Record<string, ManagedTurnState>;
}

export interface FeishuCredentialInput {
  appId: string;
  appSecret: string;
}

export interface IntegrationPreferencesInput {
  enabled: boolean;
  appId: string;
  appSecret?: string;
  allowedDirectories: string[];
  codex: CodexIntegrationPreferences;
}

export interface IntegrationView {
  preferences: Omit<IntegrationPreferences, "encryptedAppSecret"> & { hasAppSecret: boolean };
  bindings: ChatBinding[];
  discoveredChats: DiscoveredChat[];
  status: IntegrationStatus;
}

export const DEFAULT_INTEGRATION_PREFERENCES: IntegrationPreferences = {
  version: 1,
  enabled: false,
  appId: "",
  encryptedAppSecret: "",
  allowedDirectories: [],
  codex: {
    executable: "codex",
    model: "",
    reasoningEffort: "medium",
    sandbox: "workspace-write"
  }
};

const REASONING_EFFORTS: CodexIntegrationPreferences["reasoningEffort"][] = ["low", "medium", "high", "xhigh"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeIntegrationPreferences(value: unknown): IntegrationPreferences {
  const maybe = isRecord(value) ? value : {};
  const codex = isRecord(maybe.codex) ? maybe.codex : {};

  return {
    version: 1,
    enabled: typeof maybe.enabled === "boolean" ? maybe.enabled : DEFAULT_INTEGRATION_PREFERENCES.enabled,
    appId: typeof maybe.appId === "string" ? maybe.appId : DEFAULT_INTEGRATION_PREFERENCES.appId,
    encryptedAppSecret:
      typeof maybe.encryptedAppSecret === "string"
        ? maybe.encryptedAppSecret
        : DEFAULT_INTEGRATION_PREFERENCES.encryptedAppSecret,
    allowedDirectories: Array.isArray(maybe.allowedDirectories)
      ? maybe.allowedDirectories.filter(isNonEmptyString)
      : [...DEFAULT_INTEGRATION_PREFERENCES.allowedDirectories],
    codex: {
      executable: isNonEmptyString(codex.executable)
        ? codex.executable
        : DEFAULT_INTEGRATION_PREFERENCES.codex.executable,
      model: typeof codex.model === "string" ? codex.model : DEFAULT_INTEGRATION_PREFERENCES.codex.model,
      reasoningEffort: REASONING_EFFORTS.includes(
        codex.reasoningEffort as CodexIntegrationPreferences["reasoningEffort"]
      )
        ? (codex.reasoningEffort as CodexIntegrationPreferences["reasoningEffort"])
        : DEFAULT_INTEGRATION_PREFERENCES.codex.reasoningEffort,
      sandbox: "workspace-write"
    }
  };
}

export function normalizeChatBindings(value: unknown): ChatBindings {
  const normalized: ChatBindings = { version: 1, bindings: {} };
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.bindings)) {
    return normalized;
  }

  for (const [key, rawBinding] of Object.entries(value.bindings)) {
    if (!isRecord(rawBinding)) {
      continue;
    }
    if (
      !isNonEmptyString(rawBinding.chatId) ||
      rawBinding.chatId !== key ||
      !isNonEmptyString(rawBinding.workDir) ||
      typeof rawBinding.updatedAt !== "number"
    ) {
      continue;
    }

    normalized.bindings[key] = {
      chatId: rawBinding.chatId,
      chatName: typeof rawBinding.chatName === "string" ? rawBinding.chatName : "",
      workDir: rawBinding.workDir,
      threadId: typeof rawBinding.threadId === "string" ? rawBinding.threadId : undefined,
      updatedAt: rawBinding.updatedAt
    };
  }

  return normalized;
}
