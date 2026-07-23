import { contextBridge, ipcRenderer } from "electron";
import type { AgentDetection } from "../shared/detector";
import type { AgentId, AgentState, AppState } from "../shared/state";
import type {
  FeishuCredentialInput,
  IntegrationPreferencesInput,
  IntegrationView
} from "../shared/integration";

contextBridge.exposeInMainWorld("agentLight", {
  getState: () => ipcRenderer.invoke("agent-light:get-state"),
  getPreferences: () => ipcRenderer.invoke("agent-light:get-preferences"),
  getDetections: () => ipcRenderer.invoke("agent-light:get-detections"),
  setAgentState: (agent: AgentId, state: AgentState, message?: string) =>
    ipcRenderer.invoke("agent-light:set-agent-state", agent, state, message),
  setMuted: (muted: boolean) => ipcRenderer.invoke("agent-light:set-muted", muted),
  showAgentMenu: (agent: AgentId) => ipcRenderer.invoke("agent-light:show-agent-menu", agent),
  closeWindow: () => ipcRenderer.invoke("agent-light:close-window"),
  hideWindow: () => ipcRenderer.invoke("agent-light:hide-window"),
  getIntegrationView: (): Promise<IntegrationView> => ipcRenderer.invoke("agent-light:get-integration-view"),
  saveIntegrationPreferences: (input: IntegrationPreferencesInput): Promise<IntegrationView> =>
    ipcRenderer.invoke("agent-light:save-integration-preferences", input),
  testFeishuConnection: (input: FeishuCredentialInput): Promise<{ botName: string }> =>
    ipcRenderer.invoke("agent-light:test-feishu-connection", input),
  chooseDirectory: (): Promise<string | null> => ipcRenderer.invoke("agent-light:choose-directory"),
  bindChat: (input: { chatId: string; chatName: string; workDir: string }): Promise<IntegrationView> =>
    ipcRenderer.invoke("agent-light:bind-chat", input),
  removeBinding: (chatId: string): Promise<IntegrationView> => ipcRenderer.invoke("agent-light:remove-binding", chatId),
  clearChatSession: (chatId: string): Promise<IntegrationView> =>
    ipcRenderer.invoke("agent-light:clear-chat-session", chatId),
  restartCodexAppServer: (): Promise<IntegrationView> => ipcRenderer.invoke("agent-light:restart-codex-app-server"),
  openSettings: (): Promise<void> => ipcRenderer.invoke("agent-light:open-settings"),
  onStateChanged: (listener: (state: AppState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: AppState) => listener(state);
    ipcRenderer.on("agent-light:state-changed", wrapped);
    return () => ipcRenderer.off("agent-light:state-changed", wrapped);
  },
  onDetectionsChanged: (listener: (detections: AgentDetection[]) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, detections: AgentDetection[]) => listener(detections);
    ipcRenderer.on("agent-light:detections-changed", wrapped);
    return () => ipcRenderer.off("agent-light:detections-changed", wrapped);
  },
  onPlaySound: (listener: (payload: { agent: AgentId; state: AgentState }) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: { agent: AgentId; state: AgentState }) => listener(payload);
    ipcRenderer.on("agent-light:play-sound", wrapped);
    return () => ipcRenderer.off("agent-light:play-sound", wrapped);
  }
});
