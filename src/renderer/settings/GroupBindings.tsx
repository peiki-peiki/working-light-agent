import { useState } from "react";
import { FolderPlus, Link, RotateCcw, Trash2, Unlink } from "lucide-react";
import type { IntegrationPreferencesInput, IntegrationView } from "../../shared/integration";
import type { SettingsApi } from "./SettingsApp";

interface GroupBindingsProps {
  view: IntegrationView;
  api: SettingsApi;
  onSave(input: IntegrationPreferencesInput): Promise<IntegrationView>;
  onViewChange(view: IntegrationView): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TURN_LABELS = {
  idle: "空闲",
  working: "执行中",
  waiting: "等待操作",
  error: "异常"
} as const;

export function GroupBindings({ view, api, onSave, onViewChange }: GroupBindingsProps) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const bindingsByChatId = new Map(view.bindings.map((binding) => [binding.chatId, binding]));

  function preferencesWithRoots(allowedDirectories: string[]): IntegrationPreferencesInput {
    return {
      enabled: view.preferences.enabled,
      appId: view.preferences.appId,
      allowedDirectories,
      codex: view.preferences.codex
    };
  }

  async function run(key: string, operation: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      await operation();
    } catch (nextError: unknown) {
      setError(messageOf(nextError));
    } finally {
      setBusy("");
    }
  }

  async function addRoot() {
    await run("add-root", async () => {
      const directory = await api.chooseDirectory();
      if (!directory || view.preferences.allowedDirectories.includes(directory)) return;
      await onSave(preferencesWithRoots([...view.preferences.allowedDirectories, directory]));
    });
  }

  async function removeRoot(directory: string) {
    if (!window.confirm(`从白名单移除 ${directory}？`)) return;
    await run(`root:${directory}`, async () => {
      await onSave(preferencesWithRoots(view.preferences.allowedDirectories.filter((root) => root !== directory)));
    });
  }

  async function rebind(chatId: string, chatName: string, currentDirectory: string) {
    await run(`bind:${chatId}`, async () => {
      const directory = await api.chooseDirectory();
      if (!directory) return;
      if (currentDirectory && !window.confirm(`将 ${chatName || chatId} 重新绑定到 ${directory}？当前会话将被清除。`)) return;
      onViewChange(await api.bindChat({ chatId, chatName, workDir: directory }));
    });
  }

  async function clearSession(chatId: string, chatName: string) {
    if (!window.confirm(`清除 ${chatName || chatId} 的 Codex 会话？`)) return;
    await run(`clear:${chatId}`, async () => {
      onViewChange(await api.clearChatSession(chatId));
    });
  }

  async function removeBinding(chatId: string, chatName: string) {
    if (!window.confirm(`移除 ${chatName || chatId} 的项目绑定？`)) return;
    await run(`remove:${chatId}`, async () => {
      onViewChange(await api.removeBinding(chatId));
    });
  }

  return (
    <div className="settings-page">
      <header className="page-header">
        <div>
          <h1>群与项目</h1>
          <p>限制可绑定的目录，并维护飞书群与项目的对应关系。</p>
        </div>
      </header>

      <section className="settings-section" aria-labelledby="roots-heading">
        <div className="section-heading">
          <h2 id="roots-heading">白名单根目录</h2>
          <button className="button secondary compact" type="button" disabled={Boolean(busy)} onClick={addRoot}>
            <FolderPlus aria-hidden="true" size={15} />
            添加根目录
          </button>
        </div>
        {view.preferences.allowedDirectories.length === 0 ? (
          <p className="empty-copy">尚未添加根目录</p>
        ) : (
          <ul className="directory-list">
            {view.preferences.allowedDirectories.map((directory) => (
              <li key={directory}>
                <code title={directory}>{directory}</code>
                <button
                  className="icon-action"
                  type="button"
                  aria-label={`删除根目录 ${directory}`}
                  title="删除根目录"
                  disabled={Boolean(busy)}
                  onClick={() => removeRoot(directory)}
                >
                  <Trash2 aria-hidden="true" size={15} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-section" aria-labelledby="bindings-heading">
        <div className="section-heading">
          <h2 id="bindings-heading">群绑定</h2>
          <span className="count-label">{view.discoveredChats.length} 个</span>
        </div>
        {view.discoveredChats.length === 0 ? (
          <p className="empty-copy">收到群消息后，可在此选择项目目录。</p>
        ) : (
          <div className="binding-list">
            {view.discoveredChats.map((chat) => {
              const binding = bindingsByChatId.get(chat.chatId);
              const chatName = chat.chatName || chat.chatId;
              const turnState = view.status.turns[chat.chatId] ?? "idle";
              return (
              <article className="binding-row" key={chat.chatId}>
                <div className="binding-copy">
                  <div className="binding-identity">
                    <strong>{chatName}</strong>
                    <code title={chat.chatId}>{chat.chatId}</code>
                  </div>
                  {binding ? <code title={binding.workDir}>{binding.workDir}</code> : <span>未绑定项目</span>}
                  <span>{TURN_LABELS[turnState]}</span>
                  <span>{binding?.threadId ? `thread ${binding.threadId}` : "未建立 thread"}</span>
                </div>
                <div className="binding-actions">
                  {binding ? <>
                    <button className="button quiet compact" type="button" disabled={Boolean(busy)} aria-label={`重新绑定 ${chatName}`} onClick={() => rebind(binding.chatId, binding.chatName, binding.workDir)}>
                      <Link aria-hidden="true" size={14} />重新绑定
                    </button>
                    <button className="icon-action" type="button" disabled={Boolean(busy) || !binding.threadId} aria-label={`清除会话 ${chatName}`} title="清除会话" onClick={() => clearSession(binding.chatId, binding.chatName)}>
                      <RotateCcw aria-hidden="true" size={15} />
                    </button>
                    <button className="icon-action danger" type="button" disabled={Boolean(busy)} aria-label={`移除绑定 ${chatName}`} title="移除绑定" onClick={() => removeBinding(binding.chatId, binding.chatName)}>
                      <Unlink aria-hidden="true" size={15} />
                    </button>
                  </> : (
                    <button className="button quiet compact" type="button" disabled={Boolean(busy)} aria-label={`选择目录并绑定 ${chatName}`} onClick={() => rebind(chat.chatId, chat.chatName, "")}>
                      <Link aria-hidden="true" size={14} />选择目录并绑定
                    </button>
                  )}
                </div>
              </article>
              );
            })}
          </div>
        )}
      </section>

      <p className="risk-notice">群内所有成员均可提交任务和批准操作</p>
      {error && <p className="inline-message error" role="alert">{error}</p>}
    </div>
  );
}
