import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStore } from "../src/shared/store";

let tempDir = "";

function pathsFor(dir: string) {
  return {
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    preferencesFile: path.join(dir, "preferences.json"),
    commandFile: path.join(dir, "command.json"),
    integrationPreferencesFile: path.join(dir, "integration-preferences.json"),
    chatBindingsFile: path.join(dir, "chat-bindings.json"),
    integrationRuntimeFile: path.join(dir, "integration-runtime.json")
  };
}

describe("store", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-"));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("initializes missing state and preferences", async () => {
    const store = createStore(pathsFor(tempDir));
    const [state, preferences] = await Promise.all([store.readState(), store.readPreferences()]);
    expect(state.agents.codex.state).toBe("idle");
    expect(state.agents.claude.state).toBe("idle");
    expect(preferences.doneAutoIdleSeconds).toBe(600);
  });

  it("updates agents independently", async () => {
    const store = createStore(pathsFor(tempDir));
    await store.updateAgentState("codex", "working", "PreToolUse");
    const state = await store.updateAgentState("claude", "waiting", "PermissionRequest");

    expect(state.agents.codex.state).toBe("working");
    expect(state.agents.claude.state).toBe("waiting");
    expect(state.agents.codex.message).toBe("PreToolUse");
  });

  it("rejects a stale conditional write after a terminal owner advances the global revision", async () => {
    const managedStore = createStore(pathsFor(tempDir));
    const terminalStore = createStore(pathsFor(tempDir));
    const arbiter = managedStore as unknown as {
      getStateRevision(agent: "codex" | "claude"): Promise<{ revision: number; owner?: string }>;
      conditionalUpdateAgentState(
        agent: "codex",
        state: "done",
        message: string,
        expectedRevision: number,
        owner: "feishu"
      ): Promise<unknown>;
    };

    expect(typeof arbiter.getStateRevision).toBe("function");
    expect(typeof arbiter.conditionalUpdateAgentState).toBe("function");
    const baseline = await arbiter.getStateRevision("codex");
    await (terminalStore.updateAgentState as unknown as (
      agent: "codex",
      state: "error",
      message: string,
      owner: "terminal"
    ) => Promise<unknown>)("codex", "error", "terminal hook", "terminal");

    await expect(arbiter.conditionalUpdateAgentState(
      "codex",
      "done",
      "late Feishu completion",
      baseline.revision,
      "feishu"
    )).resolves.toBeUndefined();
    expect((await managedStore.readState()).agents.codex).toMatchObject({
      state: "error",
      message: "terminal hook"
    });
    expect(await arbiter.getStateRevision("codex")).toEqual({ revision: 1, owner: "terminal" });
  });

  it("does not invalidate a Codex conditional write when only Claude advances", async () => {
    const managedStore = createStore(pathsFor(tempDir));
    const terminalStore = createStore(pathsFor(tempDir));
    const baseline = await managedStore.getStateRevision("codex");

    await terminalStore.updateAgentState("claude", "working", "Claude hook", "terminal");
    const applied = await managedStore.conditionalUpdateAgentState(
      "codex", "done", "Feishu completion", baseline.revision, "feishu"
    );

    expect(applied?.agents.codex.state).toBe("done");
    expect(await managedStore.getStateRevision("claude")).toEqual({ revision: 1, owner: "terminal" });
    expect(await managedStore.getStateRevision("codex")).toEqual({ revision: 1, owner: "feishu" });
  });

  it("recovers an abandoned state lock", async () => {
    const store = createStore(pathsFor(tempDir));
    const lockFile = `${pathsFor(tempDir).stateFile}.lock`;
    await fs.writeFile(lockFile, "abandoned", "utf8");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockFile, old, old);
    const update = store.updateAgentState("codex", "working", "recovered");
    const outcome = await Promise.race([
      update.then(() => "updated" as const),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100))
    ]);
    if (outcome === "blocked") {
      await fs.unlink(lockFile);
      await update;
    }

    expect(outcome).toBe("updated");
  });

  it("persists mute and quit command", async () => {
    const store = createStore(pathsFor(tempDir));
    await store.setMuted(true);
    expect((await store.readPreferences()).muted).toBe(true);

    await store.requestQuit();
    expect((await store.readCommand())?.command).toBe("quit");
    await store.clearCommand();
    expect(await store.readCommand()).toBeNull();
  });
});
