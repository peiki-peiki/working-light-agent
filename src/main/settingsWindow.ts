import path from "node:path";
import { BrowserWindow } from "electron";

export const SETTINGS_WINDOW_WIDTH = 760;
export const SETTINGS_WINDOW_HEIGHT = 560;

export function settingsWindowOptions(preloadPath: string): Electron.BrowserWindowConstructorOptions {
  return {
    width: SETTINGS_WINDOW_WIDTH,
    height: SETTINGS_WINDOW_HEIGHT,
    minWidth: 640,
    minHeight: 480,
    show: false,
    frame: true,
    resizable: true,
    title: "Code Agent Traffic Light Settings",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false
    }
  };
}

let settingsWindow: BrowserWindow | null = null;

function settingsUrl(): string {
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    return `${devServerUrl.replace(/\/$/, "")}/settings.html`;
  }
  return path.join(__dirname, "../renderer/settings.html");
}

export function createOrShowSettingsWindow(): BrowserWindow {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }

  const window = new BrowserWindow(settingsWindowOptions(path.join(__dirname, "preload.js")));
  settingsWindow = window;
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    if (settingsWindow === window) {
      settingsWindow = null;
    }
  });

  const target = settingsUrl();
  if (process.env.VITE_DEV_SERVER_URL) {
    void window.loadURL(target);
  } else {
    void window.loadFile(target);
  }
  return window;
}

export function getSettingsWindow(): BrowserWindow | null {
  return settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : null;
}
