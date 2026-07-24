import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const windows: Array<{ options: Record<string, unknown> }> = [];

  class BrowserWindow {
    readonly options: Record<string, unknown>;
    readonly webContents = {
      getURL: vi.fn().mockReturnValue(""),
      on: vi.fn()
    };

    constructor(options: Record<string, unknown>) {
      this.options = options;
      windows.push(this);
    }

    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    once = vi.fn();
    loadURL = vi.fn().mockResolvedValue(undefined);
    loadFile = vi.fn().mockResolvedValue(undefined);
  }

  return {
    BrowserWindow,
    screen: {
      getPrimaryDisplay: vi.fn().mockReturnValue({
        workArea: { x: 0, y: 0, width: 1440, height: 900 }
      })
    },
    windows
  };
});

vi.mock("electron", () => ({ BrowserWindow: electron.BrowserWindow, screen: electron.screen }));

import {
  DOUBLE_AGENT_WINDOW_WIDTH,
  FLOATING_WINDOW_HEIGHT,
  SINGLE_AGENT_WINDOW_WIDTH,
  createFloatingWindow,
  resolveFloatingWindowWidth
} from "../src/main/window";

function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`));
  expect(match, `missing CSS rule: ${selector}`).not.toBeNull();
  return match![1];
}

describe("floating window layout", () => {
  it("uses the documented 228/318 by 68 window dimensions", () => {
    expect(SINGLE_AGENT_WINDOW_WIDTH).toBe(228);
    expect(DOUBLE_AGENT_WINDOW_WIDTH).toBe(318);
    expect(FLOATING_WINDOW_HEIGHT).toBe(68);
    expect(resolveFloatingWindowWidth(0)).toBe(228);
    expect(resolveFloatingWindowWidth(1)).toBe(228);
    expect(resolveFloatingWindowWidth(2)).toBe(318);

    createFloatingWindow();
    expect(electron.windows.at(-1)?.options).toMatchObject({ width: 318, height: 68 });
  });

  it("reserves a fixed controls track without a width transition", () => {
    const source = readFileSync(new URL("../src/renderer/styles.css", import.meta.url), "utf8");
    const shell = cssRule(source, ".shell");
    const agents = cssRule(source, ".agent-grid");
    const controls = cssRule(source, ".window-controls");

    expect(shell).toMatch(/display:\s*flex/);
    expect(agents).toMatch(/min-width:\s*0/);
    expect(agents).toMatch(/flex:\s*1/);
    expect(controls).toMatch(/width:\s*102px/);
    expect(controls).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(controls).not.toMatch(/transition:[^}]*\bwidth\b/);
  });

  it("keeps responsive prototype widths aligned with the real window", () => {
    const source = readFileSync(new URL("../prototype-transparent-widget.html", import.meta.url), "utf8");
    const controls = cssRule(source, ".controls");

    expect(source.match(/\.agent-widget\.single\s*\{[^}]*width:\s*228px/gs)).toHaveLength(2);
    expect(source.match(/\.agent-widget\.double\s*\{[^}]*width:\s*318px/gs)).toHaveLength(2);
    expect(controls).toMatch(/width:\s*102px/);
    expect(controls).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(controls).not.toMatch(/transition:[^}]*\bwidth\b/);
    expect(source).not.toMatch(/\b(?:76|202|286|292)px\b/);
  });
});
