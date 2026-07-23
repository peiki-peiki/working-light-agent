import { describe, expect, it } from "vitest";
import {
  normalizeChatBindings,
  normalizeIntegrationPreferences
} from "../src/shared/integration";

describe("integration state", () => {
  it("uses safe defaults when preferences are missing", () => {
    expect(normalizeIntegrationPreferences(undefined)).toEqual({
      version: 1,
      enabled: false,
      appId: "",
      encryptedAppSecret: "",
      allowedDirectories: [],
      codex: {
        executable: "codex",
        model: "",
        reasoningEffort: "medium",
        sandbox: "workspace-write"
      }
    });
  });

  it("falls back from malformed or unsafe preference values", () => {
    expect(
      normalizeIntegrationPreferences({
        version: 1,
        enabled: "yes",
        appId: 7,
        encryptedAppSecret: null,
        allowedDirectories: ["/repo", "", 42],
        codex: {
          executable: "",
          model: 3,
          reasoningEffort: "unlimited",
          sandbox: "danger-full-access"
        }
      })
    ).toEqual({
      version: 1,
      enabled: false,
      appId: "",
      encryptedAppSecret: "",
      allowedDirectories: ["/repo"],
      codex: {
        executable: "codex",
        model: "",
        reasoningEffort: "medium",
        sandbox: "workspace-write"
      }
    });
  });

  it("preserves a complete valid configuration including xhigh reasoning", () => {
    const preferences = {
      version: 1,
      enabled: true,
      appId: "cli_app-id",
      encryptedAppSecret: "encrypted-secret",
      allowedDirectories: ["/repo", "/workspace"],
      codex: {
        executable: "/usr/local/bin/codex",
        model: "gpt-5",
        reasoningEffort: "xhigh",
        sandbox: "workspace-write"
      }
    };

    expect(normalizeIntegrationPreferences(preferences)).toEqual(preferences);
  });

  it("removes malformed bindings and entries whose key differs from chatId", () => {
    const valid = {
      chatId: "chat-1",
      chatName: "Team",
      workDir: "/repo",
      threadId: "thread-1",
      updatedAt: 123
    };

    expect(
      normalizeChatBindings({
        version: 1,
        bindings: {
          "chat-1": valid,
          mismatch: { ...valid, chatId: "chat-2" },
          "bad-work-dir": { ...valid, chatId: "bad-work-dir", workDir: "" },
          "bad-updated-at": { ...valid, chatId: "bad-updated-at", updatedAt: "now" }
        }
      })
    ).toEqual({ version: 1, bindings: { "chat-1": valid } });
  });
});
