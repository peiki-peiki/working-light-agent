// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/renderer/App";
import type { IntegrationView } from "../src/shared/integration";
import { createDefaultState, DEFAULT_PREFERENCES } from "../src/shared/state";

function integrationView(connection: IntegrationView["status"]["connection"], configured = true): IntegrationView {
  return {
    preferences: {
      version: 1,
      enabled: configured,
      appId: configured ? "cli_test" : "",
      hasAppSecret: configured,
      allowedDirectories: configured ? ["/workspace"] : [],
      codex: { executable: "codex", model: "", reasoningEffort: "medium", sandbox: "workspace-write" }
    },
    bindings: [],
    discoveredChats: [],
    status: { connection, codexRunning: connection === "connected", turns: {} }
  };
}

function makeApi(view: IntegrationView | Error) {
  return {
    getState: vi.fn().mockResolvedValue(createDefaultState()),
    getPreferences: vi.fn().mockResolvedValue(DEFAULT_PREFERENCES),
    getDetections: vi.fn().mockResolvedValue([]),
    getIntegrationView: view instanceof Error ? vi.fn().mockRejectedValue(view) : vi.fn().mockResolvedValue(view),
    setMuted: vi.fn().mockResolvedValue(DEFAULT_PREFERENCES),
    onStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onDetectionsChanged: vi.fn().mockReturnValue(vi.fn()),
    onPlaySound: vi.fn().mockReturnValue(vi.fn()),
    openSettings: vi.fn().mockResolvedValue(undefined),
    hideWindow: vi.fn().mockResolvedValue(undefined),
    closeWindow: vi.fn().mockResolvedValue(undefined)
  };
}

describe("floating settings entry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens settings and marks an incomplete configuration", async () => {
    const api = makeApi(integrationView("disabled", false));
    window.agentLight = api as unknown as NonNullable<typeof window.agentLight>;
    render(<App />);

    const settings = screen.getByRole("button", { name: "设置" });
    expect(settings.getAttribute("title")).toBe("设置");
    await waitFor(() => expect(screen.getByTestId("settings-attention")).toBeTruthy());
    fireEvent.click(settings);
    expect(api.openSettings).toHaveBeenCalledTimes(1);
  });

  it("removes the error mark after a mounted instance polls a connected state", async () => {
    const api = makeApi(integrationView("error"));
    api.getIntegrationView
      .mockResolvedValueOnce(integrationView("error"))
      .mockResolvedValue(integrationView("connected"));
    window.agentLight = api as unknown as NonNullable<typeof window.agentLight>;
    render(<App />);

    await waitFor(() => expect(screen.getByTestId("settings-attention")).toBeTruthy());
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => expect(screen.queryByTestId("settings-attention")).toBeNull());
    expect(api.getIntegrationView).toHaveBeenCalledTimes(2);
  });

  it("keeps the original status light usable when integration polling fails", async () => {
    const api = makeApi(new Error("secret must not leak"));
    window.agentLight = api as unknown as NonNullable<typeof window.agentLight>;
    render(<App />);

    await waitFor(() => expect(api.getIntegrationView).toHaveBeenCalled());
    expect(screen.getByRole("heading", { name: "未连接" })).toBeTruthy();
    expect(screen.getByTestId("settings-attention")).toBeTruthy();
    expect(document.body.textContent).not.toContain("secret must not leak");
  });
});
