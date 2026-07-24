import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentState } from "../src/shared/state";
import type {
  ChatBinding,
  ChatBindings,
  IntegrationPreferences
} from "../src/shared/integration";
import type { FeishuInboundMessage } from "../src/main/feishu/types";
import { DEFAULT_INTEGRATION_PREFERENCES } from "../src/shared/integration";
import {
  IntegrationService,
  type IntegrationServiceDependencies
} from "../src/main/integration/service";
import { createStore } from "../src/shared/store";
import { createDefaultState } from "../src/shared/state";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function createHarness(
  initial: Partial<IntegrationPreferences> = {},
  appStoreOverride?: IntegrationServiceDependencies["appStore"]
) {
  let preferences: IntegrationPreferences = {
    ...DEFAULT_INTEGRATION_PREFERENCES,
    ...initial,
    codex: { ...DEFAULT_INTEGRATION_PREFERENCES.codex, ...initial.codex }
  };
  let bindings: ChatBindings = { version: 1, bindings: {} };
  const calls: string[] = [];
  const messageListeners = new Set<(message: FeishuInboundMessage) => void>();
  const actionListeners = new Set<(action: never) => void>();
  const statusListeners = new Set<(status: { state: "disabled" | "connecting" | "connected" | "error"; error?: string }) => void>();
  const codex = {
    start: vi.fn(async () => { calls.push("codex:start"); }),
    stop: vi.fn(async () => { calls.push("codex:stop"); }),
    getVersion: vi.fn(() => "codex-cli/0.101.0"),
    startThread: vi.fn(),
    resumeThread: vi.fn(),
    startTurn: vi.fn(),
    interruptTurn: vi.fn(),
    resolveApproval: vi.fn(),
    resolveQuestion: vi.fn(),
    onEvent: vi.fn(() => vi.fn())
  };
  const feishu = {
    start: vi.fn(async () => { calls.push("feishu:start"); }),
    stop: vi.fn(async () => { calls.push("feishu:stop"); }),
    testConnection: vi.fn(async () => "测试机器人"),
    sendText: vi.fn(),
    sendCard: vi.fn(),
    updateCard: vi.fn(),
    onMessage: vi.fn((listener: (message: FeishuInboundMessage) => void) => {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    }),
    onCardAction: vi.fn((listener: (action: never) => void) => {
      actionListeners.add(listener);
      return () => actionListeners.delete(listener);
    }),
    onStatus: vi.fn((listener: (status: { state: "disabled" | "connecting" | "connected" | "error"; error?: string }) => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    })
  };
  const manager = {
    handleMessage: vi.fn(async () => undefined),
    handleCardAction: vi.fn(async () => undefined),
    rebind: vi.fn(async () => undefined),
    getTurnState: vi.fn(() => "idle" as const),
    dispose: vi.fn()
  };
  let capturedStateSink: Parameters<IntegrationServiceDependencies["createSessionManager"]>[0]["stateSink"] | undefined;
  let capturedStore: Parameters<IntegrationServiceDependencies["createSessionManager"]>[0]["store"] | undefined;
  const integrationStore = {
    readPreferences: vi.fn(async () => preferences),
    writePreferences: vi.fn(async (next: IntegrationPreferences) => { preferences = next; }),
    readBindings: vi.fn(async () => bindings),
    saveBinding: vi.fn(async (binding: ChatBinding) => {
      bindings = { version: 1, bindings: { ...bindings.bindings, [binding.chatId]: binding } };
    }),
    removeBinding: vi.fn(),
    setThreadId: vi.fn(async (chatId: string, threadId?: string) => {
      const binding = bindings.bindings[chatId];
      if (binding) bindings.bindings[chatId] = { ...binding, threadId, updatedAt: 100 };
    }),
    markMessageSeen: vi.fn()
  };
  const stateRevisions = {
    codex: { revision: 0, owner: undefined as "app" | "terminal" | "feishu" | undefined },
    claude: { revision: 0, owner: undefined as "app" | "terminal" | "feishu" | undefined }
  };
  const appStore = {
    updateAgentState: vi.fn(async (_agent: "codex", _state: AgentState, _message?: string) => undefined),
    getStateRevision: vi.fn(async (agent: "codex" | "claude") => ({ ...stateRevisions[agent] })),
    conditionalUpdateAgentState: vi.fn(async (
      agent: "codex",
      state: AgentState,
      message: string | undefined,
      expectedRevision: number,
      owner: "feishu"
    ) => {
      if (expectedRevision !== stateRevisions[agent].revision) return undefined;
      await appStore.updateAgentState(agent, state, message);
      stateRevisions[agent] = { revision: stateRevisions[agent].revision + 1, owner };
      const next = createDefaultState();
      next.agents.codex = { state, message, updatedAt: 100 };
      next.stateRevision = { [agent]: { ...stateRevisions[agent] } };
      return next;
    })
  };
  const secretStore = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => `encrypted:${value}`),
    decryptString: vi.fn((value: string) => value.replace("encrypted:", ""))
  };
  const validateBoundDirectory = vi.fn(async (candidate: string) => `/real${candidate}`);
  const dependencies: IntegrationServiceDependencies = {
    integrationStore,
    appStore: appStoreOverride ?? appStore,
    secretStore,
    createCodexClient: vi.fn(() => codex),
    createFeishuClient: vi.fn(() => feishu),
    createSessionManager: vi.fn((options) => {
      capturedStateSink = options.stateSink;
      capturedStore = options.store;
      return manager;
    }),
    validateBoundDirectory,
    now: () => 100
  };
  const service = new IntegrationService(dependencies);
  return {
    service, dependencies, integrationStore, appStore, secretStore, codex, feishu, manager,
    calls, validateBoundDirectory,
    get preferences() { return preferences; },
    get bindings() { return bindings; },
    get stateSink() { return capturedStateSink; }
    ,get sessionStore() { return capturedStore; },
    emitMessage(message: FeishuInboundMessage) {
      for (const listener of messageListeners) listener(message);
    }
  };
}

describe("IntegrationService", () => {
  it("returns the Codex version exposed by the initialized client", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();

    expect((await harness.service.getStatus()).status.codexVersion).toBe("codex-cli/0.101.0");
  });

  it("discovers unbound chats without blocking message handling", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();
    const message = {
      messageId: "m-discovered",
      chatId: "chat-new",
      chatName: "新群",
      senderId: "user-a",
      text: "请处理"
    };

    harness.emitMessage(message);

    expect((await harness.service.getStatus()).discoveredChats).toContainEqual({
      chatId: "chat-new",
      chatName: "新群"
    });
    expect(harness.manager.handleMessage).toHaveBeenCalledWith(message);
  });

  it("unions stored bindings into discovered chats and reports each active turn", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    harness.bindings.bindings["chat-bound"] = {
      chatId: "chat-bound", chatName: "已绑定群", workDir: "/repo", updatedAt: 1
    };
    harness.manager.getTurnState.mockReturnValue("waiting");
    await harness.service.start();

    const view = await harness.service.getStatus();

    expect(view.discoveredChats).toContainEqual({ chatId: "chat-bound", chatName: "已绑定群" });
    expect(view.status.turns["chat-bound"]).toBe("waiting");
  });

  it("clears unbound discoveries when Feishu credentials change but keeps stored bindings", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    });
    harness.bindings.bindings["chat-bound"] = {
      chatId: "chat-bound", chatName: "已绑定群", workDir: "/repo", updatedAt: 1
    };
    await harness.service.start();
    harness.emitMessage({
      messageId: "m-old", chatId: "chat-old", chatName: "旧租户群", senderId: "user-a", text: "hello"
    });

    const view = await harness.service.applyPreferences({
      enabled: true,
      appId: "cli_1111111111111111",
      appSecret: "new-secret",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    });

    expect(view.discoveredChats).toContainEqual({ chatId: "chat-bound", chatName: "已绑定群" });
    expect(view.discoveredChats).not.toContainEqual({ chatId: "chat-old", chatName: "旧租户群" });
  });

  it("does not start clients when integration is disabled", async () => {
    const harness = createHarness();
    await harness.service.start();
    expect(harness.dependencies.createCodexClient).not.toHaveBeenCalled();
    expect(harness.dependencies.createFeishuClient).not.toHaveBeenCalled();
    expect((await harness.service.getStatus()).status.connection).toBe("disabled");
  });

  it("starts Codex before Feishu and rolls both back if Feishu fails", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    harness.feishu.start.mockImplementationOnce(async () => {
      harness.calls.push("feishu:start");
      throw new Error("authentication failed");
    });

    await expect(harness.service.start()).rejects.toThrow("authentication failed");

    expect(harness.calls).toEqual(["codex:start", "feishu:start", "feishu:stop", "codex:stop"]);
    expect(harness.manager.dispose).toHaveBeenCalledOnce();
    expect((await harness.service.getStatus()).status).toMatchObject({
      connection: "error",
      codexRunning: false,
      lastError: "authentication failed"
    });
  });

  it("returns to disabled after stopping a failed startup", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    harness.feishu.start.mockRejectedValueOnce(new Error("startup failed"));
    await expect(harness.service.start()).rejects.toThrow("startup failed");
    await harness.service.stop();
    expect((await harness.service.getStatus()).status.connection).toBe("disabled");
  });

  it("serializes preference changes and restarts after changed configuration", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    });
    await harness.service.start();
    harness.calls.length = 0;
    const gate = deferred();
    const stopEntered = deferred();
    harness.feishu.stop.mockImplementationOnce(async () => {
      harness.calls.push("feishu:stop");
      stopEntered.resolve();
      await gate.promise;
    });

    const first = harness.service.applyPreferences({
      enabled: true,
      appId: "cli_1111111111111111",
      appSecret: "new-secret",
      allowedDirectories: ["/workspace"],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    });
    const second = harness.service.applyPreferences({
      enabled: false,
      appId: "cli_2222222222222222",
      appSecret: "",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    });
    await stopEntered.promise;
    expect(harness.integrationStore.writePreferences).toHaveBeenCalledTimes(1);
    gate.resolve();
    await Promise.all([first, second]);

    expect(harness.secretStore.encryptString).toHaveBeenCalledWith("new-secret");
    expect(harness.preferences.encryptedAppSecret).toBe("encrypted:new-secret");
    expect(harness.preferences.enabled).toBe(false);
    expect(harness.calls).toEqual([
      "feishu:stop", "codex:stop", "codex:start", "feishu:start", "feishu:stop", "codex:stop"
    ]);
  });

  it("restores old preferences and runtime when a replacement startup fails", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    });
    await harness.service.start();
    harness.feishu.start.mockRejectedValueOnce(new Error("replacement failed"));

    await expect(harness.service.applyPreferences({
      enabled: true,
      appId: "cli_1111111111111111",
      appSecret: "new-secret",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    })).rejects.toThrow("replacement failed");

    expect(harness.preferences).toMatchObject({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    });
    expect(harness.integrationStore.writePreferences).toHaveBeenLastCalledWith(expect.objectContaining({
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    }));
    expect(harness.codex.start).toHaveBeenCalledTimes(3);
  });

  it("does not start an old disabled runtime during rollback", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:old"
    });
    harness.feishu.start.mockRejectedValueOnce(new Error("replacement failed"));

    await expect(harness.service.applyPreferences({
      enabled: true,
      appId: "cli_1111111111111111",
      appSecret: "new-secret",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    })).rejects.toThrow("replacement failed");

    expect(harness.codex.start).toHaveBeenCalledOnce();
  });

  it("revalidates bindings through the SessionManager store gate", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret",
      allowedDirectories: ["/allowed"]
    });
    harness.bindings.bindings["chat-a"] = {
      chatId: "chat-a", chatName: "A", workDir: "/repo", updatedAt: 1
    };
    await harness.service.start();
    harness.validateBoundDirectory.mockRejectedValueOnce(new Error("目录已失效"));

    await expect(harness.sessionStore?.readBindings()).rejects.toThrow("目录已失效");
    expect(harness.validateBoundDirectory).toHaveBeenCalledWith("/repo", ["/allowed"]);
  });

  it("keeps the encrypted secret when an empty secret is applied", async () => {
    const harness = createHarness({ encryptedAppSecret: "encrypted:existing" });
    await harness.service.applyPreferences({
      enabled: false,
      appId: "cli_0123456789abcdef",
      appSecret: "",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    });
    expect(harness.preferences.encryptedAppSecret).toBe("encrypted:existing");
    expect(harness.secretStore.encryptString).not.toHaveBeenCalled();
  });

  it("refuses enabled preferences when safe storage is unavailable", async () => {
    const harness = createHarness();
    harness.secretStore.isEncryptionAvailable.mockReturnValue(false);
    await expect(harness.service.applyPreferences({
      enabled: true,
      appId: "cli_0123456789abcdef",
      appSecret: "secret",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    })).rejects.toThrow("安全存储不可用");
    expect(harness.integrationStore.writePreferences).not.toHaveBeenCalled();
  });

  it("refuses first-time enabled preferences without a secret before persisting", async () => {
    const harness = createHarness();
    await expect(harness.service.applyPreferences({
      enabled: true,
      appId: "cli_0123456789abcdef",
      appSecret: "",
      allowedDirectories: [],
      codex: DEFAULT_INTEGRATION_PREFERENCES.codex
    })).rejects.toThrow("密钥");
    expect(harness.integrationStore.writePreferences).not.toHaveBeenCalled();
  });

  it("stops idempotently and removes subscriptions", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();
    await Promise.all([harness.service.stop(), harness.service.stop()]);
    expect(harness.feishu.stop).toHaveBeenCalledOnce();
    expect(harness.codex.stop).toHaveBeenCalledOnce();
    expect(harness.manager.dispose).toHaveBeenCalledOnce();
  });

  it("tests credentials with a temporary Feishu client", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:running"
    });
    await harness.service.start();
    const temporaryFeishu = {
      testConnection: vi.fn(async () => "临时机器人"),
      stop: vi.fn(async () => undefined)
    };
    harness.dependencies.createFeishuClient.mockReturnValueOnce(temporaryFeishu as never);
    await expect(harness.service.testFeishu({ appId: "cli_1111111111111111", appSecret: "temporary" }))
      .resolves.toEqual({ botName: "临时机器人" });
    expect(temporaryFeishu.stop).toHaveBeenCalledOnce();
    expect(harness.feishu.stop).not.toHaveBeenCalled();
    expect(harness.dependencies.createFeishuClient).toHaveBeenCalledTimes(2);
    expect(temporaryFeishu.testConnection).toHaveBeenCalledWith({
      appId: "cli_1111111111111111",
      appSecret: "temporary"
    });
    expect(harness.feishu.start).toHaveBeenCalledOnce();
  });

  it("validates and saves a binding before rebinding the manager", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret",
      allowedDirectories: ["/allowed"]
    });
    await harness.service.start();

    const binding = await harness.service.bindChat({ chatId: "chat-a", chatName: "A", workDir: "/repo" });

    expect(harness.validateBoundDirectory).toHaveBeenCalledWith("/repo", ["/allowed"]);
    expect(binding.workDir).toBe("/real/repo");
    expect(harness.integrationStore.saveBinding.mock.invocationCallOrder[0])
      .toBeLessThan(harness.manager.rebind.mock.invocationCallOrder[0]);
    await harness.service.clearChatSession("chat-a");
    expect(harness.integrationStore.setThreadId).toHaveBeenCalledWith("chat-a", undefined);
    expect(harness.manager.rebind).toHaveBeenLastCalledWith(expect.objectContaining({
      chatId: "chat-a",
      threadId: undefined
    }));
  });

  it("cleans an active session before removing its binding", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret",
      allowedDirectories: ["/allowed"]
    });
    await harness.service.start();
    await harness.service.bindChat({ chatId: "chat-a", chatName: "A", workDir: "/repo" });

    await harness.service.removeBinding("chat-a");

    expect(harness.manager.rebind).toHaveBeenLastCalledWith(expect.objectContaining({
      chatId: "chat-a",
      threadId: undefined
    }));
    const lastRebindCall = harness.manager.rebind.mock.invocationCallOrder[
      harness.manager.rebind.mock.invocationCallOrder.length - 1
    ];
    expect(lastRebindCall).toBeLessThan(harness.integrationStore.removeBinding.mock.invocationCallOrder[0]);
    expect(harness.integrationStore.removeBinding).toHaveBeenCalledWith("chat-a");
  });

  it("ignores stale managed-state generations", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();
    await harness.stateSink?.setCodexState("working", "new", { owner: "feishu", generation: 2 });
    await harness.stateSink?.setCodexState("done", "stale", { owner: "feishu", generation: 1 });
    expect(harness.appStore.updateAgentState).toHaveBeenCalledTimes(1);
    expect(harness.appStore.updateAgentState).toHaveBeenCalledWith("codex", "working", "new");
  });

  it("does not flush queued state writes after stop invalidates their owner", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();
    const gate = deferred();
    harness.appStore.updateAgentState.mockImplementationOnce(async () => gate.promise);
    const first = harness.stateSink?.setCodexState("working", "first", { owner: "feishu", generation: 1 });
    const second = harness.stateSink?.setCodexState("done", "second", { owner: "feishu", generation: 2 });
    await Promise.resolve();
    await harness.service.stop();
    gate.resolve();
    await Promise.all([first, second]);

    expect(harness.appStore.updateAgentState).toHaveBeenCalledTimes(1);
  });

  it("invalidates the previous managed-state owner across restarts", async () => {
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    });
    await harness.service.start();
    const previousSink = harness.stateSink;
    await previousSink?.setCodexState("working", "previous", { owner: "feishu", generation: 2 });
    await harness.service.restart();
    const currentSink = harness.stateSink;

    await previousSink?.setCodexState("done", "late previous", { owner: "feishu", generation: 3 });
    await currentSink?.setCodexState("working", "current", { owner: "feishu", generation: 1 });

    expect(harness.appStore.updateAgentState).toHaveBeenCalledTimes(2);
    expect(harness.appStore.updateAgentState).toHaveBeenLastCalledWith("codex", "working", "current");
  });

  it("does not let a delayed managed write overwrite a newer terminal update in the real store", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-managed-race-"));
    const paths = {
      dataDir: tempDir,
      stateFile: path.join(tempDir, "state.json"),
      preferencesFile: path.join(tempDir, "preferences.json"),
      commandFile: path.join(tempDir, "command.json"),
      integrationPreferencesFile: path.join(tempDir, "integration-preferences.json"),
      chatBindingsFile: path.join(tempDir, "chat-bindings.json"),
      integrationRuntimeFile: path.join(tempDir, "integration-runtime.json")
    };
    const serviceStore = createStore(paths);
    const terminalStore = createStore(paths);
    const entered = deferred();
    const release = deferred();
    const delayedStore: IntegrationServiceDependencies["appStore"] = {
      getStateRevision: (agent) => serviceStore.getStateRevision(agent),
      conditionalUpdateAgentState: async (...args) => {
        entered.resolve();
        await release.promise;
        return serviceStore.conditionalUpdateAgentState(...args);
      }
    };
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    }, delayedStore);

    try {
      await harness.service.start();
      const pending = harness.stateSink?.setCodexState(
        "done",
        "late Feishu completion",
        { owner: "feishu", generation: 1 }
      );
      await entered.promise;
      await terminalStore.updateAgentState("codex", "error", "terminal hook", "terminal");
      release.resolve();
      await pending;

      expect((await serviceStore.readState()).agents.codex).toMatchObject({
        state: "error",
        message: "terminal hook"
      });
    } finally {
      release.resolve();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("lets a new managed generation reclaim Codex after terminal invalidates the current generation", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-managed-generation-"));
    const paths = {
      dataDir: tempDir,
      stateFile: path.join(tempDir, "state.json"),
      preferencesFile: path.join(tempDir, "preferences.json"),
      commandFile: path.join(tempDir, "command.json"),
      integrationPreferencesFile: path.join(tempDir, "integration-preferences.json"),
      chatBindingsFile: path.join(tempDir, "chat-bindings.json"),
      integrationRuntimeFile: path.join(tempDir, "integration-runtime.json")
    };
    const serviceStore = createStore(paths);
    const terminalStore = createStore(paths);
    const harness = createHarness({
      enabled: true,
      appId: "cli_0123456789abcdef",
      encryptedAppSecret: "encrypted:secret"
    }, serviceStore);

    try {
      await harness.service.start();
      await harness.stateSink?.setCodexState("working", "generation one", { owner: "feishu", generation: 1 });
      await terminalStore.updateAgentState("codex", "error", "terminal hook", "terminal");

      await expect(harness.stateSink?.setCodexState(
        "done",
        "stale generation one",
        { owner: "feishu", generation: 1 }
      )).resolves.toBe(false);
      expect((await serviceStore.readState()).agents.codex.state).toBe("error");

      await expect(harness.stateSink?.setCodexState(
        "working",
        "generation two",
        { owner: "feishu", generation: 2 }
      )).resolves.toBe(true);
      expect((await serviceStore.readState()).agents.codex).toMatchObject({
        state: "working",
        message: "generation two"
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
