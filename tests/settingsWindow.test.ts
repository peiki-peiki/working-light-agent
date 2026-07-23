import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: class BrowserWindow {} }));

import { settingsWindowOptions } from "../src/main/settingsWindow";

describe("settings window", () => {
  it("uses a standard, resizable isolated window", () => {
    const options = settingsWindowOptions("/tmp/preload.js");

    expect(options).toMatchObject({
      frame: true,
      width: 760,
      height: 560,
      minWidth: 640,
      minHeight: 480,
      resizable: true,
      webPreferences: {
        preload: "/tmp/preload.js",
        contextIsolation: true,
        nodeIntegration: false
      }
    });
  });
});
