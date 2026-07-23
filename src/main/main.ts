import path from "node:path";
import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, safeStorage, screen } from "electron";
import { AgentId, AgentState, AGENT_STATES, assertAgentId, assertAgentState } from "../shared/state";
import { createStore } from "../shared/store";
import { FLOATING_WINDOW_HEIGHT, createFloatingWindow, resolveFloatingWindowWidth } from "./window";
import { createTray } from "./tray";
import { playAttentionSound, shouldPlayAttentionSound } from "./sound";
import { AgentDetection, detectAgents } from "../shared/detector";
import { createIntegrationStore } from "../shared/integrationStore";
import { createIntegrationService, IntegrationService } from "./integration/service";
import { SecretStore } from "./integration/secretStore";
import type {
  FeishuCredentialInput,
  IntegrationPreferencesInput
} from "../shared/integration";
import { createOrShowSettingsWindow, getSettingsWindow } from "./settingsWindow";
import { withTrustedSender } from "./ipcSecurity";

function log(message: string): void {
  console.log(`[agent-light:main] ${message}`);
}

process.on("unhandledRejection", (reason) => {
  console.error("[agent-light:main] unhandled rejection:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("[agent-light:main] uncaught exception:", error);
});

const store = createStore();
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let previousStates: Partial<Record<AgentId, AgentState>> = {};
let integrationService: IntegrationService | null = null;
let integrationStore: ReturnType<typeof createIntegrationStore> | null = null;
let quitCleanupStarted = false;
let quitAfterCleanup = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  return value.trim();
}

function validatePreferencesInput(value: unknown): IntegrationPreferencesInput {
  if (!isRecord(value)) throw new TypeError("preferences must be an object");
  if (typeof value.enabled !== "boolean") throw new TypeError("enabled must be boolean");
  if (!Array.isArray(value.allowedDirectories) || value.allowedDirectories.some((item) => typeof item !== "string")) {
    throw new TypeError("allowedDirectories must be an array of strings");
  }
  if (!isRecord(value.codex)) throw new TypeError("codex must be an object");
  const reasoningEfforts = ["low", "medium", "high", "xhigh"] as const;
  if (!reasoningEfforts.includes(value.codex.reasoningEffort as (typeof reasoningEfforts)[number])) {
    throw new TypeError("codex.reasoningEffort is invalid");
  }
  const reasoningEffort = value.codex.reasoningEffort as (typeof reasoningEfforts)[number];
  if (value.codex.sandbox !== "workspace-write") throw new TypeError("codex.sandbox is invalid");
  if (value.appSecret !== undefined && typeof value.appSecret !== "string") {
    throw new TypeError("appSecret must be a string");
  }
  return {
    enabled: value.enabled,
    appId: stringValue(value.appId, "appId"),
    ...(value.appSecret === undefined ? {} : { appSecret: value.appSecret }),
    allowedDirectories: value.allowedDirectories.map((item) => item.trim()).filter(Boolean),
    codex: {
      executable: nonEmptyString(value.codex.executable, "codex.executable"),
      model: typeof value.codex.model === "string" ? value.codex.model : "",
      reasoningEffort,
      sandbox: "workspace-write"
    }
  };
}

function validateFeishuCredentials(value: unknown): FeishuCredentialInput {
  if (!isRecord(value)) throw new TypeError("credentials must be an object");
  return {
    appId: nonEmptyString(value.appId, "appId"),
    appSecret: nonEmptyString(value.appSecret, "appSecret")
  };
}

function validateChatInput(value: unknown): { chatId: string; chatName: string; workDir: string } {
  if (!isRecord(value)) throw new TypeError("binding must be an object");
  return {
    chatId: nonEmptyString(value.chatId, "chatId"),
    chatName: nonEmptyString(value.chatName, "chatName"),
    workDir: nonEmptyString(value.workDir, "workDir")
  };
}

function validateChatId(value: unknown): string {
  return nonEmptyString(value, "chatId");
}

function requireIntegrationService(): IntegrationService {
  if (!integrationService) throw new Error("集成服务尚未启动");
  return integrationService;
}

function trustedHandler<TArgs extends unknown[], TResult>(
  handler: Parameters<typeof withTrustedSender<TArgs, TResult>>[1]
): ReturnType<typeof withTrustedSender<TArgs, TResult>> {
  return withTrustedSender(
    () => [mainWindow, getSettingsWindow()].filter((window): window is BrowserWindow => Boolean(window)),
    handler,
    () => process.env.VITE_DEV_SERVER_URL,
    () => [
      path.resolve(app.getAppPath(), "dist/renderer/index.html"),
      path.resolve(app.getAppPath(), "dist/renderer/settings.html")
    ]
  );
}

function settingsTrustedHandler<TArgs extends unknown[], TResult>(
  handler: Parameters<typeof withTrustedSender<TArgs, TResult>>[1]
): ReturnType<typeof withTrustedSender<TArgs, TResult>> {
  return withTrustedSender(
    () => [getSettingsWindow()].filter((window): window is BrowserWindow => Boolean(window)),
    handler,
    () => process.env.VITE_DEV_SERVER_URL,
    () => [
      path.resolve(app.getAppPath(), "dist/renderer/index.html"),
      path.resolve(app.getAppPath(), "dist/renderer/settings.html")
    ]
  );
}

function broadcastState(state: Awaited<ReturnType<typeof store.readState>>): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("agent-light:state-changed", state);
  }
}

function broadcastDetections(detections: AgentDetection[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("agent-light:detections-changed", detections);
  }
}

function resizeFloatingWindowForDetections(detections: AgentDetection[]): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  const visibleAgentCount = detections.filter((detection) => detection.detected).length;
  const nextWidth = resolveFloatingWindowWidth(Math.max(visibleAgentCount, 1));
  const current = mainWindow.getBounds();

  if (current.width === nextWidth && current.height === FLOATING_WINDOW_HEIGHT) {
    return;
  }

  const display = screen.getDisplayMatching(current);
  const right = current.x + current.width;
  const minX = display.workArea.x;
  const maxX = display.workArea.x + display.workArea.width - nextWidth;
  const nextX = Math.min(Math.max(right - nextWidth, minX), maxX);

  mainWindow.setBounds({
    x: nextX,
    y: current.y,
    width: nextWidth,
    height: FLOATING_WINDOW_HEIGHT
  });
}

async function pollState(): Promise<void> {
  const [state, preferences, command] = await Promise.all([store.readState(), store.readPreferences(), store.readCommand()]);
  const detections = detectAgents();

  if (command?.command === "quit") {
    await store.clearCommand();
    app.quit();
    return;
  }

  for (const [agent, status] of Object.entries(state.agents) as [AgentId, { state: AgentState }][]) {
    if (!preferences.muted && shouldPlayAttentionSound(previousStates[agent], status.state)) {
      playAttentionSound(mainWindow, agent, status.state);
    }
    previousStates[agent] = status.state;
  }

  broadcastState(state);
  resizeFloatingWindowForDetections(detections);
  broadcastDetections(detections);
}

function showAgentMenu(agent: AgentId): void {
  assertAgentId(agent);
  const template = AGENT_STATES.map((state) => ({
    label: state,
    click: async () => {
      await store.updateAgentState(agent, state, "menu");
      await pollState();
    }
  }));
  Menu.buildFromTemplate(template).popup({ window: mainWindow ?? undefined });
}

function registerIpc(): void {
  ipcMain.handle("agent-light:get-state", trustedHandler((_event) => store.readState()));
  ipcMain.handle("agent-light:get-preferences", trustedHandler((_event) => store.readPreferences()));
  ipcMain.handle("agent-light:get-detections", trustedHandler((_event) => detectAgents()));
  ipcMain.handle("agent-light:set-muted", trustedHandler(async (_event, muted: boolean) => {
    const next = await store.setMuted(Boolean(muted));
    return next;
  }));
  ipcMain.handle("agent-light:set-agent-state", trustedHandler(async (_event, agent: AgentId, state: AgentState, message?: string) => {
    assertAgentId(agent);
    assertAgentState(state);
    const next = await store.updateAgentState(agent, state, message ?? "ui");
    broadcastState(next);
    return next;
  }));
  ipcMain.handle("agent-light:show-agent-menu", trustedHandler((_event, agent: AgentId) => showAgentMenu(agent)));
  ipcMain.handle("agent-light:close-window", trustedHandler((_event) => mainWindow?.close()));
  ipcMain.handle("agent-light:hide-window", trustedHandler((_event) => mainWindow?.hide()));
  ipcMain.handle("agent-light:get-integration-view", settingsTrustedHandler((_event) => requireIntegrationService().getStatus()));
  ipcMain.handle("agent-light:save-integration-preferences", settingsTrustedHandler((_event, input: unknown) =>
    requireIntegrationService().applyPreferences(validatePreferencesInput(input))
  ));
  ipcMain.handle("agent-light:test-feishu-connection", settingsTrustedHandler((_event, input: unknown) =>
    requireIntegrationService().testFeishu(validateFeishuCredentials(input))
  ));
  ipcMain.handle("agent-light:choose-directory", settingsTrustedHandler(async (_event) => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  }));
  ipcMain.handle("agent-light:bind-chat", settingsTrustedHandler(async (_event, input: unknown) => {
    const binding = validateChatInput(input);
    await requireIntegrationService().bindChat(binding);
    return requireIntegrationService().getStatus();
  }));
  ipcMain.handle("agent-light:remove-binding", settingsTrustedHandler(async (_event, chatId: unknown) => {
    await requireIntegrationService().removeBinding(validateChatId(chatId));
    return requireIntegrationService().getStatus();
  }));
  ipcMain.handle("agent-light:clear-chat-session", settingsTrustedHandler(async (_event, chatId: unknown) => {
    await requireIntegrationService().clearChatSession(validateChatId(chatId));
    return requireIntegrationService().getStatus();
  }));
  ipcMain.handle("agent-light:restart-codex-app-server", settingsTrustedHandler(async (_event) => {
    await requireIntegrationService().restart();
    return requireIntegrationService().getStatus();
  }));
  ipcMain.handle("agent-light:open-settings", trustedHandler((_event) => {
    createOrShowSettingsWindow();
  }));
}

app.whenReady().then(async () => {
  log("Electron app ready");
  integrationStore = createIntegrationStore();
  integrationService = createIntegrationService(
    integrationStore,
    store,
    new SecretStore(safeStorage)
  );
  try {
    await integrationService.start();
  } catch {}
  registerIpc();
  log("IPC handlers registered");
  mainWindow = createFloatingWindow();
  tray = createTray(mainWindow, store, createOrShowSettingsWindow);
  log("tray created");
  mainWindow.on("closed", () => {
    log("floating window closed");
    mainWindow = null;
  });

  await pollState();
  log("initial state loaded");
  pollTimer = setInterval(() => {
    void pollState().catch((error) => console.error(error));
  }, 1000);
  log("state polling started");
}).catch((error) => {
  console.error("[agent-light:main] failed during app startup:", error);
  app.quit();
});

app.on("before-quit", (event) => {
  log("app before-quit");
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  tray = null;
  if (quitAfterCleanup) return;
  event.preventDefault();
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  const stopping = integrationService?.stop() ?? Promise.resolve();
  void stopping.catch(() => undefined).finally(() => {
    integrationService = null;
    integrationStore = null;
    quitAfterCleanup = true;
    app.quit();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
