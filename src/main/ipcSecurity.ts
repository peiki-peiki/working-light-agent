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

function isExpectedRendererUrl(url: string, devServerUrl?: string): boolean {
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
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname).replace(/\/{2,}/g, "/");
  } catch {
    return false;
  }
  return /(?:^|\/)dist\/renderer\/(?:index|settings)\.html$/.test(pathname);
}

export function assertTrustedSender(
  event: IpcMainInvokeEvent,
  windows: readonly BrowserWindow[],
  devServerUrl?: string
): void {
  if (!event || !event.sender || !isTrustedWindow(event.sender, windows)) {
    fail();
  }
  const senderFrameUrl = event.senderFrame?.url ?? event.sender.getURL();
  if (!isExpectedRendererUrl(senderFrameUrl, devServerUrl)) {
    fail();
  }
}

export function withTrustedSender<TArgs extends unknown[], TResult>(
  windows: () => readonly BrowserWindow[],
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult,
  devServerUrl: () => string | undefined = () => process.env.VITE_DEV_SERVER_URL
): (event: IpcMainInvokeEvent, ...args: TArgs) => TResult {
  return (event, ...args) => {
    assertTrustedSender(event, windows(), devServerUrl());
    return handler(event, ...args);
  };
}
