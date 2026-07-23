import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

const TRUSTED_DEV_PATHS = new Set(["/", "/index.html", "/settings.html"]);

function fail(): never {
  throw new Error("untrusted IPC sender");
}

function isTrustedWindow(sender: object, windows: readonly BrowserWindow[]): boolean {
  return windows.some((window) => {
    if (!window || (typeof window.isDestroyed === "function" && window.isDestroyed())) {
      return false;
    }
    return window.webContents === sender;
  });
}

function isExpectedRendererUrl(
  url: string,
  devServerUrl: string | undefined,
  productionRendererPaths: readonly string[]
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (devServerUrl) {
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(devServerUrl).origin;
    } catch {
      return false;
    }
    const pathname = parsed.pathname.replace(/\/{2,}/g, "/");
    return parsed.origin === expectedOrigin && TRUSTED_DEV_PATHS.has(pathname);
  }

  if (parsed.protocol !== "file:") {
    return false;
  }
  let actualPath: string;
  try {
    actualPath = path.resolve(fileURLToPath(parsed));
  } catch {
    return false;
  }
  return productionRendererPaths.some((expectedPath) => path.resolve(expectedPath) === actualPath);
}

export function assertTrustedSender(
  event: IpcMainInvokeEvent,
  windows: readonly BrowserWindow[],
  devServerUrl?: string,
  productionRendererPaths: readonly string[] = []
): void {
  if (!event || !event.sender || !isTrustedWindow(event.sender, windows)) {
    fail();
  }
  const senderFrameUrl = event.senderFrame?.url ?? event.sender.getURL();
  if (!isExpectedRendererUrl(senderFrameUrl, devServerUrl, productionRendererPaths)) {
    fail();
  }
}

export function withTrustedSender<TArgs extends unknown[], TResult>(
  windows: () => readonly BrowserWindow[],
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult,
  devServerUrl: () => string | undefined = () => process.env.VITE_DEV_SERVER_URL,
  productionRendererPaths: () => readonly string[] = () => []
): (event: IpcMainInvokeEvent, ...args: TArgs) => TResult {
  return (event, ...args) => {
    assertTrustedSender(event, windows(), devServerUrl(), productionRendererPaths());
    return handler(event, ...args);
  };
}
