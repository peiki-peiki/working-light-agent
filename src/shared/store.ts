import { promises as fs } from "node:fs";
import {
  AgentId,
  AgentState,
  AGENTS,
  AppState,
  Preferences,
  StateRevision,
  StateUpdateOwner,
  applyStateExpiry,
  assertAgentId,
  assertAgentState,
  createDefaultState,
  normalizePreferences,
  normalizeState
} from "./state";
import { AppPaths, getAppPaths } from "./paths";
import { atomicWriteJson, readJson } from "./jsonStore";

export interface Store {
  readState(): Promise<AppState>;
  writeState(state: AppState): Promise<void>;
  updateAgentState(agent: AgentId, state: AgentState, message?: string, owner?: StateUpdateOwner): Promise<AppState>;
  conditionalUpdateAgentState(
    agent: AgentId,
    state: AgentState,
    message: string | undefined,
    expectedRevision: number,
    owner: StateUpdateOwner
  ): Promise<AppState | undefined>;
  getStateRevision(agent: AgentId): Promise<StateRevision>;
  readPreferences(): Promise<Preferences>;
  writePreferences(preferences: Preferences): Promise<void>;
  setMuted(muted: boolean): Promise<Preferences>;
  requestQuit(): Promise<void>;
  readCommand(): Promise<{ command: "quit"; updatedAt: number } | null>;
  clearCommand(): Promise<void>;
}

export function createStore(paths: AppPaths = getAppPaths()): Store {
  const stateLockFile = `${paths.stateFile}.lock`;
  const staleStateLockMs = 30_000;

  async function withStateLock<T>(operation: () => Promise<T>): Promise<T> {
    await fs.mkdir(paths.dataDir, { recursive: true });
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      try {
        handle = await fs.open(stateLockFile, "wx");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const stat = await fs.stat(stateLockFile);
          if (Date.now() - stat.mtimeMs >= staleStateLockMs) {
            await fs.unlink(stateLockFile);
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    if (!handle) throw new Error("timed out waiting for state update lock");
    try {
      return await operation();
    } finally {
      await handle.close();
      try {
        await fs.unlink(stateLockFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  async function readPreferences(): Promise<Preferences> {
    return readJson(paths.preferencesFile, normalizePreferences(undefined), normalizePreferences);
  }

  async function writePreferences(preferences: Preferences): Promise<void> {
    await atomicWriteJson(paths.preferencesFile, normalizePreferences(preferences));
  }

  async function readStoredState(): Promise<AppState> {
    return readJson(paths.stateFile, createDefaultState(), normalizeState);
  }

  function revisionOf(state: AppState, agent: AgentId): StateRevision {
    const revision = state.stateRevision?.[agent];
    return revision ? { ...revision } : { revision: 0 };
  }

  function withNextRevision(state: AppState, agent: AgentId, owner: StateUpdateOwner): AppState {
    return {
      ...state,
      stateRevision: {
        ...state.stateRevision,
        [agent]: { revision: revisionOf(state, agent).revision + 1, owner }
      }
    };
  }

  async function readState(): Promise<AppState> {
    const [rawState, preferences] = await Promise.all([
      readStoredState(),
      readPreferences()
    ]);
    const next = applyStateExpiry(rawState, preferences);
    if (next !== rawState) {
      return withStateLock(async () => {
        const latest = await readStoredState();
        const expired = applyStateExpiry(latest, await readPreferences());
        if (expired === latest) return latest;
        let revised = expired;
        for (const agent of AGENTS) {
          if (expired.agents[agent] !== latest.agents[agent]) revised = withNextRevision(revised, agent, "app");
        }
        await atomicWriteJson(paths.stateFile, revised);
        return revised;
      });
    }
    return next;
  }

  async function writeState(state: AppState): Promise<void> {
    await withStateLock(async () => {
      const current = await readStoredState();
      let next = normalizeState(state);
      next.stateRevision = { ...current.stateRevision };
      for (const agent of AGENTS) next = withNextRevision(next, agent, "app");
      await atomicWriteJson(paths.stateFile, next);
    });
  }

  async function updateAgentStateLocked(
    agent: AgentId,
    state: AgentState,
    message: string | undefined,
    owner: StateUpdateOwner,
    expectedRevision?: number
  ): Promise<AppState | undefined> {
    assertAgentId(agent);
    assertAgentState(state);
    return withStateLock(async () => {
      const current = await readStoredState();
      if (expectedRevision !== undefined && revisionOf(current, agent).revision !== expectedRevision) return undefined;
      const next = withNextRevision({
        version: 1,
        agents: {
          ...current.agents,
          [agent]: {
            state,
            updatedAt: Date.now(),
            message
          }
        },
        ...(current.stateRevision ? { stateRevision: current.stateRevision } : {})
      }, agent, owner);
      await atomicWriteJson(paths.stateFile, next);
      return next;
    });
  }

  return {
    readState,
    writeState,
    async updateAgentState(agent, state, message, owner = "app") {
      return (await updateAgentStateLocked(agent, state, message, owner)) as AppState;
    },
    conditionalUpdateAgentState(agent, state, message, expectedRevision, owner) {
      return updateAgentStateLocked(agent, state, message, owner, expectedRevision);
    },
    async getStateRevision(agent) {
      assertAgentId(agent);
      return revisionOf(await readState(), agent);
    },
    readPreferences,
    writePreferences,
    async setMuted(muted) {
      const preferences = await readPreferences();
      const next = { ...preferences, muted };
      await writePreferences(next);
      return next;
    },
    async requestQuit() {
      await atomicWriteJson(paths.commandFile, { command: "quit", updatedAt: Date.now() });
    },
    async readCommand() {
      return readJson(paths.commandFile, null, (value) => {
        if (!value || typeof value !== "object") {
          return null;
        }
        const command = value as { command?: unknown; updatedAt?: unknown };
        return command.command === "quit" && typeof command.updatedAt === "number"
          ? { command: "quit", updatedAt: command.updatedAt }
          : null;
      });
    },
    async clearCommand() {
      try {
        await fs.unlink(paths.commandFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
  };
}
