import { useEffect, useState } from "react";
import { RefreshCw, Save } from "lucide-react";
import type {
  CodexIntegrationPreferences,
  IntegrationPreferencesInput,
  IntegrationView
} from "../../shared/integration";
import type { SettingsApi } from "./SettingsApp";

interface CodexSettingsProps {
  view: IntegrationView;
  api: SettingsApi;
  onSave(input: IntegrationPreferencesInput): Promise<IntegrationView>;
  onViewChange(view: IntegrationView): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function CodexSettings({ view, api, onSave, onViewChange }: CodexSettingsProps) {
  const [executable, setExecutable] = useState(view.preferences.codex.executable);
  const [model, setModel] = useState(view.preferences.codex.model);
  const [reasoningEffort, setReasoningEffort] = useState(view.preferences.codex.reasoningEffort);
  const [busy, setBusy] = useState<"save" | "restart" | "">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setExecutable(view.preferences.codex.executable);
    setModel(view.preferences.codex.model);
    setReasoningEffort(view.preferences.codex.reasoningEffort);
  }, [view.preferences.codex]);

  async function save() {
    if (busy) return;
    setBusy("save");
    setError("");
    setNotice("");
    try {
      await onSave({
        enabled: view.preferences.enabled,
        appId: view.preferences.appId,
        allowedDirectories: view.preferences.allowedDirectories,
        codex: {
          executable: executable.trim() || "codex",
          model: model.trim(),
          reasoningEffort,
          sandbox: "workspace-write"
        }
      });
      setNotice("Codex 设置已保存");
    } catch (nextError: unknown) {
      setError(messageOf(nextError));
    } finally {
      setBusy("");
    }
  }

  async function restart() {
    if (busy) return;
    setBusy("restart");
    setError("");
    setNotice("");
    try {
      onViewChange(await api.restartCodexAppServer());
      setNotice("app-server 已重启");
    } catch (nextError: unknown) {
      setError(messageOf(nextError));
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="settings-page">
      <header className="page-header">
        <div>
          <h1>Codex 设置</h1>
          <p>管理本机 Codex app-server 的启动参数。</p>
        </div>
        <span className={`status-badge ${view.status.codexRunning ? "success" : "neutral"}`}>
          {view.status.codexRunning ? "运行中" : "未运行"}
        </span>
      </header>

      <section className="settings-section" aria-labelledby="codex-runtime-heading">
        <h2 id="codex-runtime-heading">运行环境</h2>
        <dl className="runtime-details">
          <div><dt>版本</dt><dd>{view.status.codexVersion || "未知"}</dd></div>
          <div><dt>app-server</dt><dd>{view.status.codexRunning ? "运行中" : "未运行"}</dd></div>
        </dl>
      </section>

      <section className="settings-section" aria-labelledby="codex-options-heading">
        <h2 id="codex-options-heading">启动设置</h2>
        <div className="form-grid">
          <label className="field-row">
            <span>可执行文件</span>
            <input value={executable} onChange={(event) => setExecutable(event.target.value)} />
          </label>
          <label className="field-row">
            <span>模型</span>
            <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="使用 Codex 默认模型" />
          </label>
          <label className="field-row">
            <span>推理强度</span>
            <select value={reasoningEffort} onChange={(event) => setReasoningEffort(event.target.value as CodexIntegrationPreferences["reasoningEffort"])}>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
            </select>
          </label>
          <div className="field-row readonly-row">
            <span>安全策略</span>
            <output>workspace-write + 交互审批</output>
          </div>
        </div>
      </section>

      {(error || notice) && (
        <p className={`inline-message ${error ? "error" : "success"}`} role={error ? "alert" : "status"}>
          {error || notice}
        </p>
      )}
      <div className="page-actions split-actions">
        <button className="button secondary" type="button" disabled={Boolean(busy)} onClick={restart}>
          <RefreshCw aria-hidden="true" size={15} />
          {busy === "restart" ? "重启中..." : "重启 app-server"}
        </button>
        <button className="button primary" type="button" disabled={Boolean(busy)} onClick={save}>
          <Save aria-hidden="true" size={15} />
          {busy === "save" ? "保存中..." : "保存 Codex 设置"}
        </button>
      </div>
    </div>
  );
}
