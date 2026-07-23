// @vitest-environment jsdom

import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationView } from "../src/shared/integration";
import { SettingsApp } from "../src/renderer/settings/SettingsApp";

const initialView: IntegrationView = {
  preferences: {
    version: 1,
    enabled: true,
    appId: "cli_a1b2c3",
    hasAppSecret: true,
    allowedDirectories: ["/workspace"],
    codex: {
      executable: "/usr/local/bin/codex",
      model: "gpt-5.1-codex",
      reasoningEffort: "high",
      sandbox: "workspace-write"
    }
  },
  bindings: [
    {
      chatId: "oc_team",
      chatName: "研发一组",
      workDir: "/workspace/agent-light",
      threadId: "thread-12",
      updatedAt: 1
    }
  ],
  discoveredChats: [
    { chatId: "oc_team", chatName: "研发一组" },
    { chatId: "oc_new", chatName: "新群" }
  ],
  status: {
    connection: "connected",
    botName: "工作灯",
    codexRunning: true,
    codexVersion: "codex-cli/0.101.0",
    turns: { oc_team: "waiting" }
  }
};

function makeApi() {
  return {
    getIntegrationView: vi.fn().mockResolvedValue(initialView),
    saveIntegrationPreferences: vi.fn().mockResolvedValue(initialView),
    testFeishuConnection: vi.fn().mockResolvedValue({ botName: "工作灯" }),
    chooseDirectory: vi.fn().mockResolvedValue("/workspace/new-project"),
    bindChat: vi.fn().mockResolvedValue(initialView),
    removeBinding: vi.fn().mockResolvedValue({ ...initialView, bindings: [] }),
    clearChatSession: vi.fn().mockResolvedValue(initialView),
    restartCodexAppServer: vi.fn().mockResolvedValue(initialView)
  };
}

describe("SettingsApp", () => {
  beforeEach(() => {
    window.agentLight = makeApi() as unknown as NonNullable<typeof window.agentLight>;
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads Feishu settings without revealing a stored secret", async () => {
    render(<SettingsApp />);

    expect(await screen.findByRole("heading", { name: "飞书连接" })).toBeTruthy();
    expect((screen.getByLabelText("App ID") as HTMLInputElement).value).toBe("cli_a1b2c3");
    expect((screen.getByLabelText("App Secret") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("密钥已安全保存")).toBeTruthy();
    expect(screen.getAllByText("已连接").length).toBeGreaterThan(0);
  });

  it("omits an empty secret when saving and prevents duplicate submissions", async () => {
    const api = window.agentLight!;
    let resolveSave: ((view: IntegrationView) => void) | undefined;
    vi.mocked(api.saveIntegrationPreferences).mockImplementation(
      () => new Promise((resolve) => { resolveSave = resolve; })
    );
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByDisplayValue("cli_a1b2c3");

    const save = screen.getByRole("button", { name: "保存飞书设置" });
    await user.click(save);
    await user.click(save);

    expect(api.saveIntegrationPreferences).toHaveBeenCalledTimes(1);
    expect(api.saveIntegrationPreferences).toHaveBeenCalledWith(expect.not.objectContaining({ appSecret: expect.anything() }));
    expect((save as HTMLButtonElement).disabled).toBe(true);
    resolveSave?.(initialView);
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  });

  it("tests the entered Feishu credentials", async () => {
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByDisplayValue("cli_a1b2c3");
    await user.type(screen.getByLabelText("App Secret"), "new-secret");
    await user.click(screen.getByRole("button", { name: "测试连接" }));

    expect(window.agentLight!.testFeishuConnection).toHaveBeenCalledWith({
      appId: "cli_a1b2c3",
      appSecret: "new-secret"
    });
    expect(await screen.findByText("连接成功：工作灯")).toBeTruthy();
  });

  it("adds roots and manages group bindings", async () => {
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByRole("heading", { name: "飞书连接" });
    await user.click(screen.getByRole("tab", { name: "群与项目" }));

    expect(screen.getByText("群内所有成员均可提交任务和批准操作")).toBeTruthy();
    expect(screen.getByText("等待操作")).toBeTruthy();
    expect(screen.getByText("thread thread-12")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "添加根目录" }));
    expect(window.agentLight!.chooseDirectory).toHaveBeenCalled();
    expect(window.agentLight!.saveIntegrationPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ allowedDirectories: ["/workspace", "/workspace/new-project"] })
    );

    await user.click(screen.getByRole("button", { name: "重新绑定 研发一组" }));
    expect(window.confirm).toHaveBeenCalled();
    expect(window.agentLight!.bindChat).toHaveBeenCalledWith({
      chatId: "oc_team",
      chatName: "研发一组",
      workDir: "/workspace/new-project"
    });

    await user.click(screen.getByRole("button", { name: "清除会话 研发一组" }));
    expect(window.agentLight!.clearChatSession).toHaveBeenCalledWith("oc_team");
    await user.click(screen.getByRole("button", { name: "移除绑定 研发一组" }));
    expect(window.agentLight!.removeBinding).toHaveBeenCalledWith("oc_team");
  });

  it("binds a newly discovered chat", async () => {
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByRole("heading", { name: "飞书连接" });
    await user.click(screen.getByRole("tab", { name: "群与项目" }));
    await user.click(screen.getByRole("button", { name: "选择目录并绑定 新群" }));

    expect(window.agentLight!.bindChat).toHaveBeenCalledWith({
      chatId: "oc_new",
      chatName: "新群",
      workDir: "/workspace/new-project"
    });
  });

  it("removes allowed roots after confirmation", async () => {
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByRole("heading", { name: "飞书连接" });
    await user.click(screen.getByRole("tab", { name: "群与项目" }));
    await user.click(screen.getByRole("button", { name: "删除根目录 /workspace" }));

    expect(window.confirm).toHaveBeenCalled();
    expect(window.agentLight!.saveIntegrationPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ allowedDirectories: [] })
    );
  });

  it("shows directory picker failures inline", async () => {
    vi.mocked(window.agentLight!.chooseDirectory).mockRejectedValue(new Error("无法选择目录"));
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByRole("heading", { name: "飞书连接" });
    await user.click(screen.getByRole("tab", { name: "群与项目" }));
    await user.click(screen.getByRole("button", { name: "重新绑定 研发一组" }));

    expect((await screen.findByRole("alert")).textContent).toContain("无法选择目录");
  });

  it("shows Codex details and restarts the app-server", async () => {
    const user = userEvent.setup();
    render(<SettingsApp />);
    await screen.findByRole("heading", { name: "飞书连接" });
    await user.click(screen.getByRole("tab", { name: "Codex 设置" }));

    expect(screen.getByDisplayValue("/usr/local/bin/codex")).toBeTruthy();
    expect(screen.getByText("codex-cli/0.101.0")).toBeTruthy();
    expect(screen.getByText("workspace-write + 交互审批")).toBeTruthy();
    expect(screen.getByRole("option", { name: "xhigh" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "重启 app-server" }));
    expect(window.agentLight!.restartCodexAppServer).toHaveBeenCalled();
  });

  it("renders API failures inline", async () => {
    vi.mocked(window.agentLight!.getIntegrationView).mockRejectedValue(new Error("读取失败"));
    render(<SettingsApp />);

    expect((await screen.findByRole("alert")).textContent).toContain("读取失败");
  });

  it("polls for newly discovered chats and turn-state changes", async () => {
    vi.useFakeTimers();
    try {
      const updatedView: IntegrationView = {
        ...initialView,
        discoveredChats: [...initialView.discoveredChats, { chatId: "oc_live", chatName: "实时群" }],
        status: { ...initialView.status, turns: { ...initialView.status.turns, oc_live: "working" } }
      };
      vi.mocked(window.agentLight!.getIntegrationView)
        .mockResolvedValueOnce(initialView)
        .mockResolvedValueOnce(updatedView);
      render(<SettingsApp />);
      await act(async () => { await Promise.resolve(); });
      fireEvent.click(screen.getByRole("tab", { name: "群与项目" }));

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

      expect(screen.getByText("实时群")).toBeTruthy();
      expect(screen.getByText("执行中")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the integration polling timer on unmount", async () => {
    vi.useFakeTimers();
    try {
      const api = window.agentLight!;
      const clearInterval = vi.spyOn(window, "clearInterval");
      const rendered = render(<SettingsApp />);
      await act(async () => { await Promise.resolve(); });

      rendered.unmount();
      await vi.advanceTimersByTimeAsync(4_000);

      expect(clearInterval).toHaveBeenCalled();
      expect(api.getIntegrationView).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps polling single-flight and does not overwrite an action with an older response", async () => {
    vi.useFakeTimers();
    try {
      let resolvePoll: ((view: IntegrationView) => void) | undefined;
      const staleView: IntegrationView = {
        ...initialView,
        discoveredChats: [...initialView.discoveredChats, { chatId: "oc_stale", chatName: "旧轮询群" }]
      };
      const actionView: IntegrationView = {
        ...initialView,
        discoveredChats: [...initialView.discoveredChats, { chatId: "oc_action", chatName: "动作结果群" }]
      };
      const api = window.agentLight!;
      vi.mocked(api.getIntegrationView)
        .mockResolvedValueOnce(initialView)
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePoll = resolve; }));
      vi.mocked(api.bindChat).mockResolvedValueOnce(actionView);
      render(<SettingsApp />);
      await act(async () => { await Promise.resolve(); });
      fireEvent.click(screen.getByRole("tab", { name: "群与项目" }));

      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(api.getIntegrationView).toHaveBeenCalledTimes(2);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "选择目录并绑定 新群" }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("动作结果群")).toBeTruthy();

      await act(async () => { resolvePoll?.(staleView); await Promise.resolve(); });
      expect(screen.getByText("动作结果群")).toBeTruthy();
      expect(screen.queryByText("旧轮询群")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
