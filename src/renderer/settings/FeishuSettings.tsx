import { useEffect, useState } from "react";
import { Save, TestTube2 } from "lucide-react";
import type { IntegrationPreferencesInput, IntegrationView } from "../../shared/integration";
import type { SettingsApi } from "./SettingsApp";

interface FeishuSettingsProps {
  view: IntegrationView;
  api: SettingsApi;
  onSave(input: IntegrationPreferencesInput): Promise<IntegrationView>;
}

const CONNECTION_LABELS = {
  disabled: "未启用",
  connecting: "连接中",
  connected: "已连接",
  error: "连接异常"
} as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FeishuSettings({ view, api, onSave }: FeishuSettingsProps) {
  const [enabled, setEnabled] = useState(view.preferences.enabled);
  const [appId, setAppId] = useState(view.preferences.appId);
  const [appSecret, setAppSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setEnabled(view.preferences.enabled);
    setAppId(view.preferences.appId);
  }, [view.preferences.enabled, view.preferences.appId]);

  async function save() {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const input: IntegrationPreferencesInput = {
        enabled,
        appId: appId.trim(),
        allowedDirectories: view.preferences.allowedDirectories,
        codex: view.preferences.codex
      };
      if (appSecret) input.appSecret = appSecret;
      await onSave(input);
      setAppSecret("");
      setNotice("飞书设置已保存");
    } catch (nextError: unknown) {
      setError(messageOf(nextError));
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (testing) return;
    if (!appId.trim() || !appSecret) {
      setError("请输入 App ID 和 App Secret 后测试连接");
      setNotice("");
      return;
    }
    setTesting(true);
    setError("");
    setNotice("");
    try {
      const result = await api.testFeishuConnection({ appId: appId.trim(), appSecret });
      setNotice(`连接成功：${result.botName}`);
    } catch (nextError: unknown) {
      setError(messageOf(nextError));
    } finally {
      setTesting(false);
    }
  }

  const statusClass = view.status.connection === "connected" ? "success" : view.status.connection === "error" ? "danger" : "neutral";

  return (
    <div className="settings-page">
      <header className="page-header">
        <div>
          <h1>飞书连接</h1>
          <p>配置飞书应用凭据和长连接状态。</p>
        </div>
        <span className={`status-badge ${statusClass}`}>{CONNECTION_LABELS[view.status.connection]}</span>
      </header>

      <section className="settings-section" aria-labelledby="feishu-account-heading">
        <div className="section-heading">
          <h2 id="feishu-account-heading">应用凭据</h2>
          <label className="switch-control">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            <span aria-hidden="true" className="switch-track"><span /></span>
            启用飞书集成
          </label>
        </div>
        <div className="form-grid">
          <label className="field-row">
            <span>App ID</span>
            <input value={appId} onChange={(event) => setAppId(event.target.value)} autoComplete="off" />
          </label>
          <label className="field-row">
            <span>App Secret</span>
            <span className="secret-field">
              <input
                aria-label="App Secret"
                type="password"
                value={appSecret}
                onChange={(event) => setAppSecret(event.target.value)}
                placeholder={view.preferences.hasAppSecret ? "留空以保留现有密钥" : "输入应用密钥"}
                autoComplete="new-password"
              />
              {view.preferences.hasAppSecret && <small>密钥已安全保存</small>}
            </span>
          </label>
        </div>
      </section>

      <section className="settings-section status-detail" aria-labelledby="feishu-status-heading">
        <h2 id="feishu-status-heading">连接状态</h2>
        <dl>
          <div><dt>机器人</dt><dd>{view.status.botName || "-"}</dd></div>
          <div><dt>状态</dt><dd>{CONNECTION_LABELS[view.status.connection]}</dd></div>
        </dl>
        {view.status.lastError && <p className="inline-message error" role="alert">{view.status.lastError}</p>}
      </section>

      {(error || notice) && (
        <p className={`inline-message ${error ? "error" : "success"}`} role={error ? "alert" : "status"}>
          {error || notice}
        </p>
      )}
      <div className="page-actions">
        <button className="button secondary" type="button" disabled={testing || saving} onClick={testConnection}>
          <TestTube2 aria-hidden="true" size={15} />
          {testing ? "测试中..." : "测试连接"}
        </button>
        <button className="button primary" type="button" disabled={saving || testing} onClick={save}>
          <Save aria-hidden="true" size={15} />
          {saving ? "保存中..." : "保存飞书设置"}
        </button>
      </div>
    </div>
  );
}
