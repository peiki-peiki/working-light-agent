import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertTrustedSender, withTrustedSender } from "../src/main/ipcSecurity";

function windowFor(sender: object): { webContents: object; isDestroyed: () => boolean } {
  return { webContents: sender, isDestroyed: () => false };
}

function eventFor(sender: object, url: string): Electron.IpcMainInvokeEvent {
  return {
    sender,
    senderFrame: { url }
  } as unknown as Electron.IpcMainInvokeEvent;
}

describe("IPC sender security", () => {
  it("allows trusted main and settings windows from the expected origin", () => {
    const mainSender = {};
    const settingsSender = {};
    const windows = [windowFor(mainSender), windowFor(settingsSender)];

    expect(() => assertTrustedSender(eventFor(mainSender, "http://localhost:5173/"), windows, "http://localhost:5173"))
      .not.toThrow();
    expect(() => assertTrustedSender(eventFor(settingsSender, "http://localhost:5173/settings.html"), windows, "http://localhost:5173"))
      .not.toThrow();
  });

  it("rejects an untrusted sender or a navigated sender", () => {
    const trustedSender = {};
    const windows = [windowFor(trustedSender)];

    expect(() => assertTrustedSender(eventFor({}, "http://localhost:5173/"), windows, "http://localhost:5173"))
      .toThrowError("untrusted IPC sender");
    expect(() => assertTrustedSender(eventFor(trustedSender, "https://evil.example/"), windows, "http://localhost:5173"))
      .toThrowError("untrusted IPC sender");
    expect(() => assertTrustedSender(eventFor(trustedSender, "http://localhost:5173/evil"), windows, "http://localhost:5173"))
      .toThrowError("untrusted IPC sender");
  });

  it("allows packaged renderer file URLs only", () => {
    const sender = {};
    const windows = [windowFor(sender)];

    const rendererPaths = ["/app/dist/renderer/index.html", "/app/dist/renderer/settings.html"];
    expect(() => assertTrustedSender(eventFor(sender, "file:///app/dist/renderer/settings.html"), windows, undefined, rendererPaths))
      .not.toThrow();
    expect(() => assertTrustedSender(eventFor(sender, "file:///tmp/dist/renderer/index.html"), windows, undefined, rendererPaths))
      .toThrowError("untrusted IPC sender");
    expect(() => assertTrustedSender(eventFor(sender, "file:///app/evil.html"), windows, undefined, rendererPaths))
      .toThrowError("untrusted IPC sender");
  });

  it("can restrict a handler to the settings window", () => {
    const mainSender = {};
    const settingsSender = {};
    const settingsWindow = windowFor(settingsSender);
    const handler = withTrustedSender(
      () => [settingsWindow],
      () => "ok",
      () => "http://localhost:5173"
    );

    expect(handler(eventFor(settingsSender, "http://localhost:5173/settings.html"))).toBe("ok");
    expect(() => handler(eventFor(mainSender, "http://localhost:5173/")))
      .toThrowError("untrusted IPC sender");
  });

  it("allows the floating renderer to read integration status but keeps integration mutations settings-only", () => {
    const source = readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8");

    expect(source).toMatch(
      /ipcMain\.handle\("agent-light:get-integration-view", trustedHandler\(/
    );
    for (const channel of [
      "save-integration-preferences",
      "test-feishu-connection",
      "choose-directory",
      "bind-chat",
      "remove-binding",
      "clear-chat-session",
      "restart-codex-app-server"
    ]) {
      expect(source).toMatch(new RegExp(
        `ipcMain\\.handle\\("agent-light:${channel}", settingsTrustedHandler\\(`
      ));
    }

    const mainSender = {};
    const settingsSender = {};
    const mainWindow = windowFor(mainSender);
    const settingsWindow = windowFor(settingsSender);
    const readHandler = withTrustedSender(
      () => [mainWindow, settingsWindow],
      () => "view",
      () => "http://localhost:5173"
    );
    const saveHandler = withTrustedSender(
      () => [settingsWindow],
      () => "saved",
      () => "http://localhost:5173"
    );

    expect(readHandler(eventFor(mainSender, "http://localhost:5173/"))).toBe("view");
    expect(() => saveHandler(eventFor(mainSender, "http://localhost:5173/")))
      .toThrowError("untrusted IPC sender");
    expect(() => readHandler(eventFor({}, "http://localhost:5173/")))
      .toThrowError("untrusted IPC sender");
  });
});
