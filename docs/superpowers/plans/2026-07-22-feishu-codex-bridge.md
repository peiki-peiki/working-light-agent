# 飞书 Codex 双向桥接实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 Code Agent Traffic Light 增加可视化配置的飞书群聊双向 Codex 会话能力，支持群目录绑定、多轮会话、审批和问题回答。

**Architecture:** Electron 主进程维护飞书 WebSocket、`codex app-server` stdio JSON-RPC 和每群会话队列；共享模块负责配置、绑定、目录安全和协议类型；独立设置窗口通过受限 IPC 管理配置。现有悬浮窗只增加设置入口，并复用现有 Codex 状态灯展示托管任务状态。

**Tech Stack:** Electron 31、React 18、TypeScript 5、Vitest、`@larksuiteoapi/node-sdk`、Electron `safeStorage`、Codex app-server JSON-RPC

---

## 文件结构

新增文件按职责拆分：

- `src/shared/integration.ts`：集成配置、群绑定、连接状态和 IPC DTO 类型及校验。
- `src/shared/integrationStore.ts`：集成配置、群绑定和去重状态的原子持久化。
- `src/shared/pathPolicy.ts`：目录白名单的真实路径校验。
- `src/main/codex/rpcTransport.ts`：JSONL JSON-RPC 请求、响应和通知传输。
- `src/main/codex/appServerClient.ts`：Codex app-server 子进程、thread、turn、审批和问题 API。
- `src/main/feishu/client.ts`：飞书 SDK 适配、收发消息和卡片回调。
- `src/main/feishu/messages.ts`：长消息分片和飞书卡片模型构建。
- `src/main/integration/sessionManager.ts`：群绑定解析、队列、命令和 Codex/飞书事件编排。
- `src/main/integration/service.ts`：飞书、Codex 和会话管理器生命周期门面。
- `src/main/settingsWindow.ts`：独立设置窗口生命周期。
- `src/renderer/settings/SettingsApp.tsx`：设置窗口路由和数据加载。
- `src/renderer/settings/FeishuSettings.tsx`：飞书连接页。
- `src/renderer/settings/GroupBindings.tsx`：群与项目页。
- `src/renderer/settings/CodexSettings.tsx`：Codex 页。
- `src/renderer/settings/settings.css`：设置窗口样式。
- `settings.html`、`src/renderer/settings-main.tsx`：第二个 Vite renderer 入口。

现有文件只承担集成点：

- `src/shared/paths.ts` 增加三个集成数据文件路径。
- `src/main/main.ts` 初始化服务并注册 IPC。
- `src/main/preload.ts` 暴露设置 IPC，不暴露明文密钥。
- `src/main/window.ts`、`src/main/tray.ts` 增加设置窗口入口。
- `src/renderer/App.tsx` 增加齿轮按钮和配置提示点。
- `src/vite-env.d.ts` 声明新的 renderer API。
- `vite.config.ts` 增加多页面构建入口。
- `package.json`、`pnpm-lock.yaml` 增加飞书 SDK 和 renderer 测试依赖。

## Task 1：安装依赖并定义集成领域类型

**Files:**
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`
- Create: `src/shared/integration.ts`
- Create: `tests/integrationState.test.ts`

- [ ] **Step 1: 安装运行时和 UI 测试依赖**

Run:

```bash
pnpm add @larksuiteoapi/node-sdk
pnpm add -D @testing-library/react @testing-library/user-event jsdom
```

Expected: `package.json` 出现上述依赖，`pnpm-lock.yaml` 更新且命令退出码为 0。

- [ ] **Step 2: 编写领域类型规范化失败测试**

在 `tests/integrationState.test.ts` 添加：

```ts
import { describe, expect, it } from "vitest";
import { normalizeIntegrationPreferences, normalizeChatBindings } from "../src/shared/integration";

describe("integration state", () => {
  it("uses safe defaults and never returns a plaintext secret", () => {
    expect(normalizeIntegrationPreferences(undefined)).toEqual({
      version: 1,
      enabled: false,
      appId: "",
      encryptedAppSecret: "",
      allowedRoots: [],
      codex: { executable: "codex", model: "", reasoningEffort: "medium", sandbox: "workspace-write" }
    });
  });

  it("drops malformed bindings", () => {
    expect(normalizeChatBindings({ version: 1, bindings: { bad: { workDir: 7 } } })).toEqual({
      version: 1,
      bindings: {}
    });
  });
});
```

- [ ] **Step 3: 运行测试并确认失败**

Run: `pnpm vitest run tests/integrationState.test.ts`

Expected: FAIL，提示无法解析 `../src/shared/integration`。

- [ ] **Step 4: 实现领域类型和规范化函数**

在 `src/shared/integration.ts` 定义并实现：

```ts
export type IntegrationConnectionState = "disabled" | "connecting" | "connected" | "error";
export type ManagedTurnState = "idle" | "working" | "waiting" | "error";

export interface CodexIntegrationPreferences {
  executable: string;
  model: string;
  reasoningEffort: "low" | "medium" | "high" | "xhigh";
  sandbox: "workspace-write";
}

export interface IntegrationPreferences {
  version: 1;
  enabled: boolean;
  appId: string;
  encryptedAppSecret: string;
  allowedRoots: string[];
  codex: CodexIntegrationPreferences;
}

export interface ChatBinding {
  chatId: string;
  chatName: string;
  workDir: string;
  threadId?: string;
  updatedAt: number;
}

export interface ChatBindings { version: 1; bindings: Record<string, ChatBinding>; }

export interface IntegrationStatus {
  connection: IntegrationConnectionState;
  botName?: string;
  lastError?: string;
  appServerRunning: boolean;
  codexVersion?: string;
  discoveredChats: Array<{ chatId: string; chatName: string; lastSeenAt: number }>;
}

export interface FeishuCredentialInput { appId: string; appSecret: string; }
export interface IntegrationPreferencesInput {
  enabled: boolean;
  appId: string;
  appSecret: string;
  allowedRoots: string[];
  codex: CodexIntegrationPreferences;
}
export interface IntegrationView {
  preferences: Omit<IntegrationPreferences, "encryptedAppSecret"> & { hasAppSecret: boolean };
  bindings: ChatBinding[];
  status: IntegrationStatus;
}

export const DEFAULT_INTEGRATION_PREFERENCES: IntegrationPreferences = {
  version: 1,
  enabled: false,
  appId: "",
  encryptedAppSecret: "",
  allowedRoots: [],
  codex: { executable: "codex", model: "", reasoningEffort: "medium", sandbox: "workspace-write" }
};

export function normalizeIntegrationPreferences(value: unknown): IntegrationPreferences {
  if (!value || typeof value !== "object") return structuredClone(DEFAULT_INTEGRATION_PREFERENCES);
  const raw = value as Record<string, unknown>;
  const codex = raw.codex && typeof raw.codex === "object" ? raw.codex as Record<string, unknown> : {};
  const effort = ["low", "medium", "high", "xhigh"].includes(String(codex.reasoningEffort))
    ? codex.reasoningEffort as CodexIntegrationPreferences["reasoningEffort"] : "medium";
  return {
    version: 1,
    enabled: raw.enabled === true,
    appId: typeof raw.appId === "string" ? raw.appId.trim() : "",
    encryptedAppSecret: typeof raw.encryptedAppSecret === "string" ? raw.encryptedAppSecret : "",
    allowedRoots: Array.isArray(raw.allowedRoots) ? raw.allowedRoots.filter((item): item is string => typeof item === "string") : [],
    codex: {
      executable: typeof codex.executable === "string" && codex.executable ? codex.executable : "codex",
      model: typeof codex.model === "string" ? codex.model : "",
      reasoningEffort: effort,
      sandbox: "workspace-write"
    }
  };
}
```

同时实现 `normalizeChatBindings`：只保留包含非空 `chatId`、`workDir` 和数字 `updatedAt` 的记录，并强制 map key 等于 `chatId`。

- [ ] **Step 5: 验证并提交**

Run: `pnpm vitest run tests/integrationState.test.ts && pnpm run typecheck`

Expected: 测试 PASS，两个 TypeScript 类型检查均通过。

```bash
git add package.json pnpm-lock.yaml src/shared/integration.ts tests/integrationState.test.ts
git commit -m "feat: define Feishu integration state"
```

## Task 2：持久化配置、群绑定和消息去重

**Files:**
- Modify: `src/shared/paths.ts`
- Create: `src/shared/integrationStore.ts`
- Create: `tests/integrationStore.test.ts`

- [ ] **Step 1: 编写存储失败测试**

测试必须覆盖缺失文件默认值、保存配置、保存群绑定、更新 thread ID、删除绑定，以及去重记录过期：

```ts
const store = createIntegrationStore(pathsFor(tempDir), () => 10_000);
expect((await store.readPreferences()).enabled).toBe(false);
await store.saveBinding({ chatId: "oc_1", chatName: "项目群", workDir: "/repo", updatedAt: 10_000 });
await store.setThreadId("oc_1", "thread-1");
expect((await store.readBindings()).bindings.oc_1.threadId).toBe("thread-1");
expect(await store.markMessageSeen("m1", 60_000)).toBe(true);
expect(await store.markMessageSeen("m1", 60_000)).toBe(false);
```

- [ ] **Step 2: 运行测试并确认失败**

Run: `pnpm vitest run tests/integrationStore.test.ts`

Expected: FAIL，模块和新增路径字段尚不存在。

- [ ] **Step 3: 扩展应用路径**

在 `AppPaths` 和 `getAppPaths()` 增加：

```ts
integrationPreferencesFile: path.join(dataDir, "integration-preferences.json"),
chatBindingsFile: path.join(dataDir, "chat-bindings.json"),
integrationRuntimeFile: path.join(dataDir, "integration-runtime.json")
```

同步更新 `tests/store.test.ts` 的 `pathsFor`，保证旧存储测试继续编译。

- [ ] **Step 4: 实现 IntegrationStore**

导出接口：

```ts
export interface IntegrationStore {
  readPreferences(): Promise<IntegrationPreferences>;
  writePreferences(value: IntegrationPreferences): Promise<void>;
  readBindings(): Promise<ChatBindings>;
  saveBinding(binding: ChatBinding): Promise<void>;
  removeBinding(chatId: string): Promise<void>;
  setThreadId(chatId: string, threadId?: string): Promise<void>;
  markMessageSeen(messageId: string, ttlMs: number): Promise<boolean>;
}
```

复用 `store.ts` 的临时文件加 rename 语义；为避免复制，将 `readJson` 和 `atomicWriteJson` 移到新建 `src/shared/jsonStore.ts`，再让现有 `store.ts` 和 `integrationStore.ts` 共用。运行时去重文件只保留未过期记录，最多 500 条。

- [ ] **Step 5: 验证并提交**

Run: `pnpm vitest run tests/store.test.ts tests/integrationStore.test.ts && pnpm run typecheck`

Expected: 全部 PASS。

```bash
git add src/shared/paths.ts src/shared/jsonStore.ts src/shared/store.ts src/shared/integrationStore.ts tests/store.test.ts tests/integrationStore.test.ts
git commit -m "feat: persist Feishu integration data"
```

## Task 3：实现目录白名单安全校验

**Files:**
- Create: `src/shared/pathPolicy.ts`
- Create: `tests/pathPolicy.test.ts`

- [ ] **Step 1: 编写真实路径和符号链接测试**

```ts
it("accepts a directory below an allowed real root", async () => {
  expect(await validateBoundDirectory(projectDir, [rootDir])).toBe(await fs.realpath(projectDir));
});

it("rejects a symlink escaping the allowed root", async () => {
  await fs.symlink(outsideDir, path.join(rootDir, "escape"));
  await expect(validateBoundDirectory(path.join(rootDir, "escape"), [rootDir])).rejects.toThrow(/白名单/);
});
```

另加不存在路径、文件路径、前缀碰撞（`/repo` 不得包含 `/repo-other`）测试。

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/pathPolicy.test.ts`

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现规范化包含判断**

```ts
export async function validateBoundDirectory(candidate: string, roots: string[]): Promise<string> {
  const [realCandidate, ...realRoots] = await Promise.all([candidate, ...roots].map((item) => fs.realpath(item)));
  const stat = await fs.stat(realCandidate);
  if (!stat.isDirectory()) throw new Error("绑定路径必须是目录");
  const allowed = realRoots.some((root) => realCandidate === root || path.relative(root, realCandidate).split(path.sep)[0] !== "..");
  if (!allowed) throw new Error("绑定目录不在允许的白名单根目录中");
  return realCandidate;
}
```

实现时将包含判断写成独立的 `isPathInside(root, candidate)`，同时拒绝绝对 `relative` 结果，避免跨盘符问题。

- [ ] **Step 4: 验证并提交**

Run: `pnpm vitest run tests/pathPolicy.test.ts && pnpm run typecheck`

Expected: PASS。

```bash
git add src/shared/pathPolicy.ts tests/pathPolicy.test.ts
git commit -m "feat: enforce project directory allowlist"
```

## Task 4：实现 Codex JSON-RPC 传输层

**Files:**
- Create: `src/main/codex/rpcTransport.ts`
- Create: `tests/rpcTransport.test.ts`

- [ ] **Step 1: 编写内存流协议测试**

使用 `PassThrough` 验证请求 ID、响应解析、通知分发、错误响应、进程关闭时拒绝未完成请求：

```ts
const input = new PassThrough();
const output = new PassThrough();
const transport = new JsonRpcTransport(input, output);
const pending = transport.request("initialize", { clientInfo: { name: "agent-light", version: "0.1.0" } });
const sent = JSON.parse((await onceLine(output)));
expect(sent).toMatchObject({ id: 1, method: "initialize" });
input.write(`${JSON.stringify({ id: 1, result: { userAgent: "codex" } })}\n`);
await expect(pending).resolves.toEqual({ userAgent: "codex" });
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/rpcTransport.test.ts`

Expected: FAIL，`JsonRpcTransport` 不存在。

- [ ] **Step 3: 实现传输层**

`JsonRpcTransport` 必须提供：

```ts
request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
respond(id: string | number, result: unknown): void;
respondError(id: string | number, code: number, message: string): void;
onNotification(listener: (method: string, params: unknown) => void): () => void;
onRequest(listener: (id: string | number, method: string, params: unknown) => void): () => void;
close(error?: Error): void;
```

逐行解析 JSON；默认请求超时 30 秒；未知响应 ID 忽略并记录调试日志；JSON 畸形行触发协议错误事件但不得使主进程崩溃。

- [ ] **Step 4: 验证并提交**

Run: `pnpm vitest run tests/rpcTransport.test.ts && pnpm run typecheck`

Expected: PASS。

```bash
git add src/main/codex/rpcTransport.ts tests/rpcTransport.test.ts
git commit -m "feat: add Codex JSON-RPC transport"
```

## Task 5：实现 Codex app-server 客户端

**Files:**
- Create: `src/main/codex/appServerClient.ts`
- Create: `src/main/codex/types.ts`
- Create: `tests/appServerClient.test.ts`

- [ ] **Step 1: 生成并检查当前协议 schema**

Run:

```bash
mkdir -p .tmp/codex-schema
codex app-server generate-json-schema --experimental --out .tmp/codex-schema
rg -n 'thread/start|thread/resume|turn/start|turn/interrupt|Approval|request_user_input' .tmp/codex-schema
```

Expected: 找到 thread、turn、审批和用户输入相关 schema。不要提交 `.tmp/`。

- [ ] **Step 2: 编写假子进程客户端测试**

通过依赖注入 `spawnProcess` 返回内存流，覆盖：初始化、新 thread、恢复 thread、启动 turn、取消 turn、通知映射、服务端审批请求和关闭。

```ts
const client = new CodexAppServerClient({ executable: "codex", spawnProcess: fakeSpawn });
await client.start();
const threadId = await client.startThread({ cwd: "/repo", sandbox: "workspace-write" });
expect(threadId).toBe("thread-1");
await client.startTurn(threadId, "修复测试");
expect(receivedMethods).toEqual(expect.arrayContaining(["initialize", "thread/start", "turn/start"]));
```

- [ ] **Step 3: 运行并确认失败**

Run: `pnpm vitest run tests/appServerClient.test.ts`

Expected: FAIL，客户端不存在。

- [ ] **Step 4: 实现客户端和稳定内部事件**

对外只暴露内部接口，隔离实验性协议字段：

```ts
export type CodexManagedEvent =
  | { type: "text"; threadId: string; turnId: string; text: string }
  | { type: "approval"; requestId: string | number; threadId: string; turnId: string; summary: string }
  | { type: "question"; requestId: string | number; threadId: string; turnId: string; prompt: string; options?: string[] }
  | { type: "completed"; threadId: string; turnId: string }
  | { type: "failed"; threadId: string; turnId?: string; message: string };
```

客户端方法：`start`、`stop`、`startThread`、`resumeThread`、`startTurn`、`interruptTurn`、`resolveApproval`、`resolveQuestion`、`onEvent`。启动参数固定为 `["app-server", "--listen", "stdio://"]`；初始化声明 `experimentalApi: true`。根据 Task 5 Step 1 的本机 schema 填写准确方法名和载荷字段，不允许凭记忆猜测。

- [ ] **Step 5: 验证并提交**

Run: `pnpm vitest run tests/rpcTransport.test.ts tests/appServerClient.test.ts && pnpm run typecheck`

Expected: PASS。

```bash
git add src/main/codex/types.ts src/main/codex/appServerClient.ts tests/appServerClient.test.ts
git commit -m "feat: manage Codex app-server sessions"
```

## Task 6：实现飞书消息与 WebSocket 适配

**Files:**
- Create: `src/main/feishu/messages.ts`
- Create: `src/main/feishu/client.ts`
- Create: `src/main/feishu/types.ts`
- Create: `tests/feishuMessages.test.ts`
- Create: `tests/feishuClient.test.ts`

- [ ] **Step 1: 编写消息分片和卡片测试**

```ts
expect(splitFeishuText("a".repeat(8), 5)).toEqual(["aaaaa", "aaa"]);
expect(buildApprovalCard({ approvalId: "a1", summary: "npm test", workDir: "/repo" }))
  .toMatchObject({ header: { title: { content: "Codex 请求确认" } } });
```

另测换行优先拆分、空文本、审批卡片按钮包含单次 ID、处理后卡片不再包含按钮。

- [ ] **Step 2: 编写 FeishuClient SDK 边界测试**

注入假的 SDK 工厂，验证 `start()` 注册 `im.message.receive_v1` 和卡片回调、只接收群文本、规范化 `messageId/chatId/chatName/senderId/text`、调用发送 API、停止连接和鉴权错误状态。

- [ ] **Step 3: 运行并确认失败**

Run: `pnpm vitest run tests/feishuMessages.test.ts tests/feishuClient.test.ts`

Expected: FAIL，飞书模块不存在。

- [ ] **Step 4: 实现飞书内部接口**

```ts
export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  senderId: string;
  text: string;
}

export interface FeishuCardAction {
  chatId: string;
  senderId: string;
  action: "approve" | "reject" | "answer";
  interactionId: string;
  value?: string;
}
```

`FeishuClient` 暴露 `start(credentials)`、`stop()`、`testConnection(credentials)`、`sendText(chatId,text)`、`sendCard(chatId,card)`、`updateCard(messageId,card)`、`onMessage`、`onCardAction`、`onStatus`。所有 SDK 原始类型止于该文件，不泄漏到 session manager。

- [ ] **Step 5: 验证并提交**

Run: `pnpm vitest run tests/feishuMessages.test.ts tests/feishuClient.test.ts && pnpm run typecheck`

Expected: PASS。

```bash
git add src/main/feishu tests/feishuMessages.test.ts tests/feishuClient.test.ts
git commit -m "feat: add Feishu WebSocket adapter"
```

## Task 7：实现群会话管理器

**Files:**
- Create: `src/main/integration/sessionManager.ts`
- Create: `src/main/integration/types.ts`
- Create: `tests/sessionManager.test.ts`

- [ ] **Step 1: 编写核心编排失败测试**

使用假的 `IntegrationStore`、`FeishuClientPort`、`CodexClientPort` 和状态回调覆盖：

- 未绑定群收到提示且不调用 Codex。
- 首条消息创建 thread，后续消息恢复 thread。
- 每群一个 turn，额外五条排队，第六条返回繁忙。
- 不同群可以并发。
- `/status`、`/new`、`/cancel`。
- 审批第一个回调生效，重复或跨群回调拒绝。
- 自由文本优先回答 pending question。
- 重新绑定后旧 thread 不恢复。

示例：

```ts
await manager.handleMessage(message({ chatId: "oc_1", text: "修复测试" }));
expect(codex.startThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo" }));
codex.emit({ type: "approval", requestId: 7, threadId: "t1", turnId: "r1", summary: "npm test" });
expect(feishu.sendCard).toHaveBeenCalled();
await manager.handleCardAction({ chatId: "oc_1", senderId: "u1", action: "approve", interactionId: capturedId });
expect(codex.resolveApproval).toHaveBeenCalledWith(7, true);
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/sessionManager.test.ts`

Expected: FAIL，manager 不存在。

- [ ] **Step 3: 定义端口并实现最小编排**

在 `types.ts` 定义窄接口，禁止 session manager import 飞书 SDK 或 child process：

```ts
export interface ManagedStateSink { setCodexState(state: AgentState, message: string): Promise<void>; }
export interface InteractionRecord {
  id: string;
  chatId: string;
  threadId: string;
  turnId: string;
  kind: "approval" | "question";
  requestId: string | number;
  resolved: boolean;
}
```

为每个群维护 `{ activeTurnId, queue, pendingInteraction }`。交互 ID 使用 `randomUUID()`。完成事件后按 FIFO 启动下一条任务。只有存在活动托管 turn 时才写入状态灯，避免常驻飞书连接覆盖普通终端 hook 状态。

- [ ] **Step 4: 验证并提交**

Run: `pnpm vitest run tests/sessionManager.test.ts tests/state.test.ts && pnpm run typecheck`

Expected: PASS。

```bash
git add src/main/integration/types.ts src/main/integration/sessionManager.ts tests/sessionManager.test.ts
git commit -m "feat: orchestrate Feishu Codex sessions"
```

## Task 8：实现集成服务生命周期和主进程接入

**Files:**
- Create: `src/main/integration/service.ts`
- Create: `src/main/secretStore.ts`
- Modify: `src/main/main.ts`
- Modify: `src/main/tray.ts`
- Create: `tests/integrationService.test.ts`
- Create: `tests/secretStore.test.ts`

- [ ] **Step 1: 编写 secretStore 测试**

注入假的 `safeStorage`，验证加密值以 base64 保存、解密只发生在主进程服务层、不可用时拒绝启用飞书而不是明文回退：

```ts
const secretStore = createSecretStore(fakeSafeStorage);
expect(secretStore.encrypt("sec_x")).toBe(Buffer.from("encrypted").toString("base64"));
expect(secretStore.decrypt(secretStore.encrypt("sec_x"))).toBe("sec_x");
```

- [ ] **Step 2: 编写生命周期测试**

覆盖 disabled 不启动、enabled 依次启动 Codex 和飞书、配置变化重连、鉴权失败停止重试、app-server 退出标记活动任务失败、`stop()` 清理两端资源。

- [ ] **Step 3: 运行并确认失败**

Run: `pnpm vitest run tests/secretStore.test.ts tests/integrationService.test.ts`

Expected: FAIL，模块不存在。

- [ ] **Step 4: 实现服务门面**

```ts
export interface IntegrationService {
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  applyPreferences(input: IntegrationPreferencesInput): Promise<void>;
  getStatus(): IntegrationStatus;
  testFeishu(input: FeishuCredentialInput): Promise<{ botName: string }>;
  bindChat(chatId: string, chatName: string, workDir: string): Promise<void>;
  clearChatSession(chatId: string): Promise<void>;
}
```

`applyPreferences` 对空 secret 表示保留原密钥；非空 secret 加密覆盖。服务负责把 manager 的状态 sink 接到 `store.updateAgentState("codex", ...)`。

- [ ] **Step 5: 在主进程注册生命周期**

在 `app.whenReady()` 创建并启动服务；在 `before-quit` await/触发一次幂等 `stop()`。调整 `createTray` 接收 `onOpenSettings` 回调并新增“设置”菜单项；设置窗口在 Task 9 接入，当前回调可先记录未实现日志。

- [ ] **Step 6: 验证并提交**

Run: `pnpm vitest run tests/secretStore.test.ts tests/integrationService.test.ts && pnpm run test && pnpm run typecheck`

Expected: 全部 PASS。

```bash
git add src/main/integration/service.ts src/main/secretStore.ts src/main/main.ts src/main/tray.ts tests/secretStore.test.ts tests/integrationService.test.ts
git commit -m "feat: run Feishu Codex integration service"
```

## Task 9：增加设置窗口和安全 IPC

**Files:**
- Create: `src/main/settingsWindow.ts`
- Modify: `src/main/main.ts`
- Modify: `src/main/preload.ts`
- Modify: `src/vite-env.d.ts`
- Modify: `vite.config.ts`
- Create: `settings.html`
- Create: `tests/settingsWindow.test.ts`

- [ ] **Step 1: 编写窗口配置测试**

将纯配置提取为 `settingsWindowOptions(preloadPath)` 并断言：标准 frame、`760 x 560`、可调整大小、`contextIsolation: true`、`nodeIntegration: false`。

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/settingsWindow.test.ts`

Expected: FAIL，设置窗口模块不存在。

- [ ] **Step 3: 实现单例设置窗口**

`createOrShowSettingsWindow()` 重用现有窗口；开发模式加载 `${VITE_DEV_SERVER_URL}/settings.html`，生产模式加载 `dist/renderer/settings.html`。关闭后清除引用。齿轮和托盘都调用同一个函数。

- [ ] **Step 4: 注册最小权限 IPC**

preload 暴露：

```ts
getIntegrationView(): Promise<IntegrationView>;
saveIntegrationPreferences(input: IntegrationPreferencesInput): Promise<IntegrationView>;
testFeishuConnection(input: FeishuCredentialInput): Promise<{ botName: string }>;
chooseDirectory(): Promise<string | null>;
bindChat(input: { chatId: string; chatName: string; workDir: string }): Promise<IntegrationView>;
removeBinding(chatId: string): Promise<IntegrationView>;
clearChatSession(chatId: string): Promise<IntegrationView>;
restartCodexAppServer(): Promise<IntegrationView>;
openSettings(): Promise<void>;
```

`IntegrationView` 中只含 `hasAppSecret: boolean`，不得包含 `encryptedAppSecret`。`chooseDirectory` 使用 `dialog.showOpenDialog({ properties: ["openDirectory"] })`。

- [ ] **Step 5: 配置 Vite 多入口**

```ts
rollupOptions: {
  input: {
    main: path.resolve(__dirname, "index.html"),
    settings: path.resolve(__dirname, "settings.html")
  }
}
```

- [ ] **Step 6: 验证并提交**

Run: `pnpm vitest run tests/settingsWindow.test.ts && pnpm run build && pnpm run typecheck`

Expected: `dist/renderer/index.html` 和 `dist/renderer/settings.html` 均生成。

```bash
git add src/main/settingsWindow.ts src/main/main.ts src/main/preload.ts src/vite-env.d.ts vite.config.ts settings.html tests/settingsWindow.test.ts
git commit -m "feat: add integration settings window"
```

## Task 10：实现三页可视化设置界面

**Files:**
- Create: `src/renderer/settings-main.tsx`
- Create: `src/renderer/settings/SettingsApp.tsx`
- Create: `src/renderer/settings/FeishuSettings.tsx`
- Create: `src/renderer/settings/GroupBindings.tsx`
- Create: `src/renderer/settings/CodexSettings.tsx`
- Create: `src/renderer/settings/settings.css`
- Create: `tests/settingsApp.test.tsx`

- [ ] **Step 1: 配置单个 UI 测试的 jsdom 环境并写失败测试**

在测试文件顶部使用 `// @vitest-environment jsdom`，模拟 `window.agentLight`。覆盖：初次加载、密钥不回显、保存时空 secret 表示保留、测试连接、选择白名单目录、群绑定、清除会话、重启 app-server 和错误提示。

```tsx
render(<SettingsApp />);
await screen.findByText("飞书连接");
expect(screen.getByLabelText("App Secret")).toHaveValue("");
await userEvent.click(screen.getByRole("button", { name: "测试连接" }));
expect(window.agentLight?.testFeishuConnection).toHaveBeenCalled();
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/settingsApp.test.tsx`

Expected: FAIL，组件不存在。

- [ ] **Step 3: 实现设置框架和飞书页**

使用左侧紧凑导航或顶部 tabs，默认打开“飞书连接”。表单提供启用开关、App ID、App Secret、测试连接、保存按钮和连接状态。保存期间禁用重复提交；错误就地显示，不使用浏览器 alert。

- [ ] **Step 4: 实现群与项目页**

页面先显示白名单根目录列表和添加/删除操作，再显示已发现群。每行展示群名称、截断目录、thread 状态，并提供目录选择、重新绑定、清除会话。重新绑定和清除会话使用确认对话框。页面固定展示“群内所有成员均可提交任务和批准操作”的风险提示。

- [ ] **Step 5: 实现 Codex 页**

展示可执行文件、版本、app-server 状态；提供模型输入、推理强度菜单、只读的 `workspace-write + 交互审批` 沙箱说明和重启按钮。不要提供绕过沙箱的控件。

- [ ] **Step 6: 完成设置窗口样式**

采用安静、工具型布局：标准窗口背景、清晰分区、紧凑表单、8px 以下圆角；不复用透明悬浮窗玻璃背景，不使用营销式大标题或卡片嵌套。保证 `760 x 560` 下无重叠，最小宽度 `640px` 时表单可换行。

- [ ] **Step 7: 验证并提交**

Run: `pnpm vitest run tests/settingsApp.test.tsx && pnpm run build && pnpm run typecheck`

Expected: PASS，build 成功。

```bash
git add src/renderer/settings-main.tsx src/renderer/settings tests/settingsApp.test.tsx
git commit -m "feat: build visual integration settings"
```

## Task 11：接入悬浮窗入口、完整验证和用户文档

**Files:**
- Modify: `src/renderer/App.tsx`
- Modify: `src/renderer/styles.css`
- Modify: `src/main/window.ts`
- Modify: `README.md`
- Modify: `概要设计.md`
- Create: `tests/floatingSettings.test.tsx`

- [ ] **Step 1: 编写悬浮窗设置按钮测试**

模拟 `getIntegrationView()` 返回未配置状态，断言齿轮按钮存在、提示点可见、点击调用 `openSettings()`；再模拟已连接状态，断言提示点消失。

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm vitest run tests/floatingSettings.test.tsx`

Expected: FAIL，当前悬浮窗没有设置按钮。

- [ ] **Step 3: 添加设置按钮且保持窗口尺寸**

在 `App.tsx` 从 `lucide-react` 引入 `Settings`，放在静音按钮之前并添加 tooltip/`aria-label="设置"`。控制区按钮由 3 个增加到 4 个后，调整 `.window-controls` 宽度和窗口常量，使 agent 内容宽度不被压缩：单 agent 和双 agent 窗口各增加一个按钮占用的 26px，并同步更新原型尺寸说明、窗口测试和 README。不要让 hover 前后的窗口尺寸发生变化。

注意：设计文档要求以现有尺寸为基线，但四个 22px 按钮无法继续放入原 76px 控制区而不溢出。实现时应选择“固定增加 26px 窗口宽度”并在文档中记录新尺寸，不得压缩状态文案或让控件重叠。

- [ ] **Step 4: 更新使用文档**

README 增加：

- 飞书开放平台创建企业自建应用和启用机器人。
- 配置所需权限和 WebSocket 事件订阅。
- 在设置页填写 App ID/App Secret、目录白名单和群绑定。
- `/status`、`/new`、`/cancel`。
- 群内成员等权审批风险。
- 普通终端会话只监控，飞书会话由本应用创建。

在 `概要设计.md` 增加模块、数据文件和运行流程，并明确 app-server 为实验性协议适配边界。

- [ ] **Step 5: 运行完整自动验证**

Run:

```bash
pnpm run test
pnpm run typecheck
pnpm run build
```

Expected: 所有测试 PASS，类型检查和构建退出码为 0。

- [ ] **Step 6: 启动应用做桌面验证**

Run: `pnpm run dev`

Expected:

- 悬浮窗显示且无控件重叠。
- 齿轮打开独立设置窗口。
- 设置窗口三页在 `760 x 560` 和 `640 x 480` 下无截断或重叠。
- App Secret 不回显。
- 未配置飞书时原状态灯仍可正常使用。

验证完成后停止 dev server，不把运行时配置或截图提交到仓库。

- [ ] **Step 7: 使用测试飞书应用做真实链路验收**

依次验证：连接、群发现、目录绑定、新任务、多轮恢复、审批允许、审批拒绝、自由文本回答、选择题、`/cancel`、`/new`、应用重启恢复、重复消息去重、断网重连。记录任何需要用户提供的飞书权限或 Codex 登录前置条件。

- [ ] **Step 8: 提交最终接入和文档**

```bash
git add src/renderer/App.tsx src/renderer/styles.css src/main/window.ts tests/floatingSettings.test.tsx README.md 概要设计.md docs/superpowers/specs/2026-07-22-feishu-codex-bridge-design.md
git commit -m "feat: expose Feishu bridge configuration"
```

Run: `git status --short`

Expected: 工作树干净；如存在用户原有无关改动，不得加入提交。

## 最终验收标准

- 飞书群消息只在完成目录绑定后启动 Codex。
- 每群持久化一个独立 thread，不同群可以并发，同群严格串行。
- 审批和 `request_user_input` 可在飞书中完整往返，重复操作无效。
- App Secret 不进入 renderer DTO、普通日志或明文配置。
- 目录绑定无法越过真实路径白名单。
- 飞书或 app-server 故障不会破坏原有终端状态灯功能。
- 应用重启不重放未完成任务，但可恢复已完成 turn 的 thread。
- 设置窗口可以完成全部第一版配置，不要求手工编辑 JSON。
- 完整测试、类型检查和生产构建通过。
