import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_INTEGRATION_PREFERENCES } from "../src/shared/integration";
import { createIntegrationStore } from "../src/shared/integrationStore";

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

describe("integration store", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-integration-"));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("returns safe defaults for missing files", async () => {
    const store = createIntegrationStore(pathsFor(tempDir));

    expect(await store.readPreferences()).toEqual(DEFAULT_INTEGRATION_PREFERENCES);
    expect(await store.readBindings()).toEqual({ version: 1, bindings: {} });
  });

  it("returns safe defaults for damaged files", async () => {
    const paths = pathsFor(tempDir);
    await fs.writeFile(paths.integrationPreferencesFile, "{damaged", "utf8");
    await fs.writeFile(paths.chatBindingsFile, "{damaged", "utf8");
    const store = createIntegrationStore(paths);

    expect(await store.readPreferences()).toEqual(DEFAULT_INTEGRATION_PREFERENCES);
    expect(await store.readBindings()).toEqual({ version: 1, bindings: {} });
  });

  it("saves normalized preferences", async () => {
    const store = createIntegrationStore(pathsFor(tempDir));
    const preferences = {
      ...DEFAULT_INTEGRATION_PREFERENCES,
      enabled: true,
      appId: "cli_a",
      allowedDirectories: ["/repo"]
    };

    await store.writePreferences(preferences);

    expect(await store.readPreferences()).toEqual(preferences);
  });

  it("saves a chat binding and updates its thread ID", async () => {
    const store = createIntegrationStore(pathsFor(tempDir), () => 10_000);
    await store.saveBinding({ chatId: "oc_1", chatName: "项目群", workDir: "/repo", updatedAt: 10_000 });

    await store.setThreadId("oc_1", "thread-1");

    expect((await store.readBindings()).bindings.oc_1).toEqual({
      chatId: "oc_1",
      chatName: "项目群",
      workDir: "/repo",
      threadId: "thread-1",
      updatedAt: 10_000
    });
  });

  it("removes a chat binding", async () => {
    const store = createIntegrationStore(pathsFor(tempDir));
    await store.saveBinding({ chatId: "oc_1", chatName: "项目群", workDir: "/repo", updatedAt: 10_000 });

    await store.removeBinding("oc_1");

    expect((await store.readBindings()).bindings.oc_1).toBeUndefined();
  });

  it("serializes concurrent binding saves without losing data", async () => {
    const store = createIntegrationStore(pathsFor(tempDir));

    await Promise.all([
      store.saveBinding({ chatId: "oc_1", chatName: "项目群", workDir: "/repo/one", updatedAt: 10_000 }),
      store.saveBinding({ chatId: "oc_2", chatName: "发布群", workDir: "/repo/two", updatedAt: 10_001 })
    ]);

    expect(Object.keys((await store.readBindings()).bindings).sort()).toEqual(["oc_1", "oc_2"]);
  });

  it("deduplicates messages until their record expires", async () => {
    let now = 10_000;
    const store = createIntegrationStore(pathsFor(tempDir), () => now);

    expect(await store.markMessageSeen("m1", 60_000)).toBe(true);
    expect(await store.markMessageSeen("m1", 60_000)).toBe(false);
    now = 70_001;
    expect(await store.markMessageSeen("m1", 60_000)).toBe(true);
  });

  it("accepts a concurrently delivered message only once", async () => {
    const store = createIntegrationStore(pathsFor(tempDir), () => 10_000);

    const results = await Promise.all([
      store.markMessageSeen("m1", 60_000),
      store.markMessageSeen("m1", 60_000)
    ]);

    expect(results.sort()).toEqual([false, true]);
  });

  it("retains at most 500 unexpired message records", async () => {
    let now = 10_000;
    const store = createIntegrationStore(pathsFor(tempDir), () => now);
    for (let index = 0; index <= 500; index += 1) {
      now += 1;
      expect(await store.markMessageSeen(`m${index}`, 60_000)).toBe(true);
    }

    expect(await store.markMessageSeen("m0", 60_000)).toBe(true);
    expect(await store.markMessageSeen("m500", 60_000)).toBe(false);
  });

  it("retains the newly accepted message when all expiry times match", async () => {
    const store = createIntegrationStore(pathsFor(tempDir), () => 10_000);
    for (let index = 0; index <= 500; index += 1) {
      expect(await store.markMessageSeen(`m${index}`, 60_000)).toBe(true);
    }

    expect(await store.markMessageSeen("m500", 60_000)).toBe(false);
  });
});
