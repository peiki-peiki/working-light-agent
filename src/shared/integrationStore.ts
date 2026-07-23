import {
  ChatBinding,
  ChatBindings,
  IntegrationPreferences,
  normalizeChatBindings,
  normalizeIntegrationPreferences
} from "./integration";
import { atomicWriteJson, readJson } from "./jsonStore";
import { AppPaths, getAppPaths } from "./paths";

interface IntegrationRuntime {
  version: 1;
  seenMessages: Record<string, number>;
}

export interface IntegrationStore {
  readPreferences(): Promise<IntegrationPreferences>;
  writePreferences(value: IntegrationPreferences): Promise<void>;
  readBindings(): Promise<ChatBindings>;
  saveBinding(binding: ChatBinding): Promise<void>;
  removeBinding(chatId: string): Promise<void>;
  setThreadId(chatId: string, threadId?: string): Promise<void>;
  markMessageSeen(messageId: string, ttlMs: number): Promise<boolean>;
}

function normalizeRuntime(value: unknown): IntegrationRuntime {
  const runtime: IntegrationRuntime = { version: 1, seenMessages: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return runtime;
  }
  const seenMessages = (value as { seenMessages?: unknown }).seenMessages;
  if (!seenMessages || typeof seenMessages !== "object" || Array.isArray(seenMessages)) {
    return runtime;
  }
  for (const [messageId, expiresAt] of Object.entries(seenMessages)) {
    if (messageId && typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
      runtime.seenMessages[messageId] = expiresAt;
    }
  }
  return runtime;
}

async function readSafely<T>(filePath: string, fallback: T, normalize: (value: unknown) => T): Promise<T> {
  try {
    return await readJson(filePath, fallback, normalize);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return fallback;
    }
    throw error;
  }
}

export function createIntegrationStore(paths: AppPaths = getAppPaths(), now: () => number = Date.now): IntegrationStore {
  const emptyBindings = (): ChatBindings => normalizeChatBindings(undefined);
  const emptyRuntime = (): IntegrationRuntime => normalizeRuntime(undefined);

  async function readPreferences(): Promise<IntegrationPreferences> {
    return readSafely(paths.integrationPreferencesFile, normalizeIntegrationPreferences(undefined), normalizeIntegrationPreferences);
  }

  async function readBindings(): Promise<ChatBindings> {
    return readSafely(paths.chatBindingsFile, emptyBindings(), normalizeChatBindings);
  }

  async function writeBindings(bindings: ChatBindings): Promise<void> {
    await atomicWriteJson(paths.chatBindingsFile, normalizeChatBindings(bindings));
  }

  return {
    readPreferences,
    async writePreferences(value) {
      await atomicWriteJson(paths.integrationPreferencesFile, normalizeIntegrationPreferences(value));
    },
    readBindings,
    async saveBinding(binding) {
      const current = await readBindings();
      await writeBindings({ version: 1, bindings: { ...current.bindings, [binding.chatId]: binding } });
    },
    async removeBinding(chatId) {
      const current = await readBindings();
      delete current.bindings[chatId];
      await writeBindings(current);
    },
    async setThreadId(chatId, threadId) {
      const current = await readBindings();
      const binding = current.bindings[chatId];
      if (!binding) {
        return;
      }
      await writeBindings({
        version: 1,
        bindings: { ...current.bindings, [chatId]: { ...binding, threadId, updatedAt: now() } }
      });
    },
    async markMessageSeen(messageId, ttlMs) {
      const currentTime = now();
      const runtime = await readSafely(paths.integrationRuntimeFile, emptyRuntime(), normalizeRuntime);
      const unexpired = Object.entries(runtime.seenMessages).filter(([, expiresAt]) => expiresAt > currentTime);
      if (unexpired.some(([seenMessageId]) => seenMessageId === messageId)) {
        return false;
      }

      unexpired.push([messageId, currentTime + Math.max(0, ttlMs)]);
      unexpired.sort((left, right) => right[1] - left[1]);
      await atomicWriteJson(paths.integrationRuntimeFile, {
        version: 1,
        seenMessages: Object.fromEntries(unexpired.slice(0, 500))
      });
      return true;
    }
  };
}
