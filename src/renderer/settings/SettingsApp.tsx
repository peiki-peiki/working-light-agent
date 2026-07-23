import { useEffect, useState } from "react";
import { FolderKanban, Link2, Terminal } from "lucide-react";
import type { IntegrationPreferencesInput, IntegrationView } from "../../shared/integration";
import { CodexSettings } from "./CodexSettings";
import { FeishuSettings } from "./FeishuSettings";
import { GroupBindings } from "./GroupBindings";

export type SettingsApi = Pick<
  NonNullable<Window["agentLight"]>,
  | "saveIntegrationPreferences"
  | "testFeishuConnection"
  | "chooseDirectory"
  | "bindChat"
  | "removeBinding"
  | "clearChatSession"
  | "restartCodexAppServer"
>;

type TabId = "feishu" | "groups" | "codex";

const TABS: Array<{ id: TabId; label: string; icon: typeof Link2 }> = [
  { id: "feishu", label: "飞书连接", icon: Link2 },
  { id: "groups", label: "群与项目", icon: FolderKanban },
  { id: "codex", label: "Codex 设置", icon: Terminal }
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SettingsApp() {
  const [activeTab, setActiveTab] = useState<TabId>("feishu");
  const [view, setView] = useState<IntegrationView>();
  const [loadError, setLoadError] = useState("");
  const api = window.agentLight;

  useEffect(() => {
    let mounted = true;
    if (!api?.getIntegrationView) {
      setLoadError("设置服务不可用");
      return () => { mounted = false; };
    }
    api.getIntegrationView().then(
      (next) => { if (mounted) setView(next); },
      (error: unknown) => { if (mounted) setLoadError(messageOf(error)); }
    );
    return () => { mounted = false; };
  }, [api]);

  async function savePreferences(input: IntegrationPreferencesInput): Promise<IntegrationView> {
    if (!api) throw new Error("设置服务不可用");
    const next = await api.saveIntegrationPreferences(input);
    setView(next);
    return next;
  }

  if (loadError) {
    return (
      <main className="settings-state">
        <p className="inline-message error" role="alert">{loadError}</p>
      </main>
    );
  }

  if (!view || !api) {
    return <main className="settings-state" aria-busy="true">正在读取设置...</main>;
  }

  return (
    <div className="settings-shell">
      <aside className="settings-sidebar">
        <div className="settings-brand">Agent Light</div>
        <nav className="settings-nav" aria-label="设置分类" role="tablist" aria-orientation="vertical">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={activeTab === id ? "active" : ""}
              onClick={() => setActiveTab(id)}
            >
              <Icon aria-hidden="true" size={16} />
              {label}
            </button>
          ))}
        </nav>
      </aside>
      <main className="settings-content">
        {activeTab === "feishu" && (
          <FeishuSettings view={view} api={api} onSave={savePreferences} />
        )}
        {activeTab === "groups" && (
          <GroupBindings view={view} api={api} onSave={savePreferences} onViewChange={setView} />
        )}
        {activeTab === "codex" && (
          <CodexSettings view={view} api={api} onSave={savePreferences} onViewChange={setView} />
        )}
      </main>
    </div>
  );
}
