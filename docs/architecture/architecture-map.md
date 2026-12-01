# pico-harness 架构现状地图

> 审计日期：2026-11-30。范围：仓库当前工作树（`6b8bcea6` 及其未提交状态为空）。
> 证据来自源码、`package.json`、`scripts/check-architecture-boundaries.mjs`、`tests/integration/`
> 与现有文档；与旧文档冲突时以代码与门禁为准。
> 本文只描述事实，不建议；治理任务见 [`task-pool.md`](./task-pool.md)。

## 1. 一句话架构

pico-harness 是一个本地 Agent Harness：`packages/runtime` 提供与产品无关的 Agent 执行内核，
`packages/pico-host` 是唯一的产品装配/本机 daemon 边界，`packages/core|storage|protocol`
是稳定基础层，`packages/cli`（TUI）、`apps/desktop`（Electron）、`apps/mobile`（Expo）
与 `packages/remote-*` 是不同外壳；所有会话事实经 RuntimeEvent 持久化并可重建。

## 2. 技术栈

| 类别     | 事实                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时   | Node.js `>=22.19 <23 \|\| >=24.3 <25 \|\| >=26 <27`；ESM；npm workspaces（`apps/*`,`packages/*`）                                        |
| 语言     | TypeScript 5.9，`NodeNext` 模块解析；`strict`；部分包启用 `exactOptionalPropertyTypes`；React 19 JSX                                     |
| 构建     | 每包 `tsc -p tsconfig.json`；根 `tsc -p tsconfig.build.json`；esbuild 打 worker/desktop 辅助产物                                         |
| Desktop  | Electron 43 + Electron Forge 8 alpha + Vite 8；主进程/Preload/Renderer 三套 tsconfig；`contextIsolation` 边界                            |
| UI       | Astryx 设计系统 `@astryxdesign/core` 0.6 + 自有 CSS `@layer` + StyleX 依赖；react-router 7 HashRouter；lucide-react                      |
| TUI      | Ink 7 + React 19；`marked` 18 解析 Markdown；`wrap-ansi`/`string-width` 测宽                                                             |
| 模型     | Vercel AI SDK 7：`ai`、`@ai-sdk/openai`、`@ai-sdk/openai-compatible`、`@ai-sdk/anthropic`、`@ai-sdk/open-responses`、`@ai-sdk/code-mode` |
| 校验     | `ajv` 8（工具 JSON Schema）、手写协议 validator（`packages/protocol/src/runtime/validation.ts`）                                         |
| 持久化   | `node:sqlite` `DatabaseSync`；工作区 `pico.sqlite`，用户级 `memory.sqlite`；文件 blob、lease、journal                                    |
| 其它     | `pino` 10（仅 pico-host logger）、`gpt-tokenizer`、`web-tree-sitter`（bash parser）、`tweetnacl`（relay）、`ws` 8                        |
| 移动端   | Expo 57 / React Native 0.86 / expo-router；xterm.js；`@noble/hashes`；SecureStore                                                        |
| 原生     | Linux bubblewrap、Windows AppContainer broker、macOS computer-use（`native/` + `resources/`）                                            |
| 文档输入 | PDF (`pdfjs-dist`)、Office (`mammoth`/`exceljs`/`yauzl`)、图片 (`@napi-rs/canvas`)                                                       |

## 3. 仓库形态统计

生产源码（不含 `dist`、`*.generated.ts`）：**1080 个 `.ts/.tsx` 文件，107,674 行**。
CSS：**35 文件，14,841 行**。测试：**623 个 test 文件**（`tests/integration` 577、`tests/e2e` 46）。
文档：108 个 Markdown。

| 包/应用                    | 文件数 |    行数 | 公开 subpath exports | 一句话职责                                                                |
| -------------------------- | -----: | ------: | -------------------: | ------------------------------------------------------------------------- |
| `@pico/core`               |     71 |  11,462 |                   55 | 领域契约、身份、事件形状、纯策略与少量纯模型                              |
| `@pico/protocol`           |     35 |  11,739 |                    6 | 本机 RPC/事件方法、参数校验、Desktop/Remote allowlist                     |
| `@pico/storage`            |     68 |  37,460 |                   26 | SQLite schema/事务、Store、blob、lease、外部会话导入                      |
| `@pico/runtime`            |    169 |  45,636 |                  123 | Agent 循环、Run/Session 编排、上下文、压缩、工具调度、预算                |
| `@pico/runtime-host`       |     30 |   7,939 |                    3 | 通用进程/连接/传输/MCP wire（无产品语义）                                 |
| `@pico/pico-host`          |    313 | 126,113 |                  211 | 产品装配、daemon/RPC 服务、工具实现、Provider、MCP、Hook、沙箱、记忆/经验 |
| `@pico/cli`                |     91 |  19,604 |                   88 | argv、命令、Ink TUI、终端展示与客户端生命周期                             |
| `@pico/transcript-replica` |      2 |   1,053 |                    1 | 客户端 Transcript 副本与归并                                              |
| `@pico/remote-client`      |      3 |   1,243 |                    2 | 远程客户端传输/凭据封装                                                   |
| `@pico/remote-gateway`     |     17 |   4,074 |                    3 | HTTPS/WSS 网关、配对、授权、RuntimeAccessSession                          |
| `@pico/remote-relay`       |      5 |   1,081 |                    1 | 独立 WebSocket Relay 与被控端控制通道                                     |
| `apps/desktop`             |    213 |  51,725 |                    — | Electron Main/Preload/Renderer                                            |
| `apps/mobile`              |     51 |  12,810 |                    — | Expo 手机客户端                                                           |

`pico-host` 子域文件数：顶层 230、`code-intelligence/` 11、`hooks/` 14、`config/` 5、
`documents/` 7、`prompt/` 5、`internal/` 4、`plugins/` 14、`process-sandbox/` 9、`provider/` 14。

任务简报中列出的 `packages/file-worker`、`packages/code-intelligence-worker` **当前不存在**：
两者已收敛为 `pico-host` 内源码（`file-worker-main.ts`、`code-intelligence/worker-main.ts`），
由 `scripts/build-file-worker.mjs` / `scripts/build-code-intelligence-worker.mjs` 打成
`resources/file-worker/*.mjs`、`resources/code-intelligence-worker/worker.mjs`。

## 4. 包职责与边界

| 模块                 | 拥有                                                                                                                       | 明确不拥有                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `core`               | 跨层契约、消息/事件形状、权限策略类型、纯校验、纯搜索/策略                                                                 | I/O、产品配置、Provider SDK、UI                |
| `protocol`           | Runtime method map、参数/结果 validator、Desktop/Remote allowlist、wire normalize                                          | 执行、持久化、UI                               |
| `storage`            | SQLite schema/迁移、append-only event store、TaskRun/Control/Memory/工作区 Store、blob/lease/journal、外部会话适配         | Agent 循环、UI 状态、产品策略                  |
| `runtime`            | AgentEngine、RuntimeRun、Session 生命周期策略、ToolScheduler、压缩、预算、Provider 抽象、权限策略                          | 具体 Provider SDK、产品路径/凭证、工具物理实现 |
| `runtime-host`       | 本机 IPC/传输、连接、MCP 协议桥、终端/PTY 宿主能力                                                                         | Pico 产品配置、Session 语义                    |
| `pico-host`          | composition root、daemon、工具注册与物理实现、Provider 适配、MCP/Hook/Plugin、沙箱、工作区/审批/记忆编排、Desktop RPC 服务 | Agent 执行语义、SQLite schema 本体、UI 组件    |
| `cli`                | argv、Slash Command 模型、TUI 渲染、终端交互                                                                               | Agent 执行、Session 事实                       |
| `transcript-replica` | 客户端订阅帧 → 可重建 Transcript 副本                                                                                      | 会话事实、持久化                               |
| `remote-client`      | 设备身份/传输/重连、Relay 客户端                                                                                           | 网关授权、Agent 执行                           |
| `remote-gateway`     | 公网 HTTP/WSS、配对、设备授权、RuntimeAccessSession、事件订阅                                                              | Agent 内核、daemon 生命周期                    |
| `remote-relay`       | 盲中继、加密帧转发、被控端控制通道                                                                                         | 业务协议、授权决策                             |
| `desktop`            | Electron 生命周期、Renderer UI、桌面高权限能力（浏览器/Computer Use/artifact/terminal owner）                              | Agent 执行、daemon 内部状态                    |
| `mobile`             | 手机 UI、配对、SafeStore、可重建副本、前台终端轮询                                                                         | 会话事实、后台执行                             |

`core` 无 workspace 依赖；`storage → core`；`runtime → storage/core`；`runtime-host → runtime/core`；
`protocol → core`；`pico-host → runtime-host/runtime/storage/core/protocol`；外壳 → 下层。
实际边与例外见 [`dependency-graph.md`](./dependency-graph.md)。

## 5. 业务域 → 模块 → 入口

| 业务域               | 主要实现                                                                                                                                                        | 关键入口                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------- |
| Agent 执行循环       | `runtime/agent-engine.ts`(2473)、`runtime-run.ts`(3702)、`runtime/tool-scheduler.ts`                                                                            | `AgentEngine.run`、`RuntimeRun`                                             |
| Session/Run 编排     | `runtime/session-manager.ts`、`session-manager-state.ts`、`runtime-run*.ts`；host `session.ts`(2070)                                                            | `RuntimeSessionManager`、`WorkspaceRuntimeService`                          |
| Transcript/投影      | `storage/sqlite/sqlite-runtime-event-store.ts`(4953)、`pico-host/transcript-event-store.ts`(2046)、`transcript-replica/replica.ts`                              | `appendBatch`、`projectTranscriptEvents`、`TranscriptReplica`               |
| 工具与安全链         | `pico-host/tool-registry.ts`、各 `*-tool.ts`；`runtime/tool-scheduler.ts`、`approval-policy.ts`、`bash-hardline.ts`                                             | ToolRegistry → Permission → Trust → Approval → Hook → Sandbox               |
| Provider/模型        | `pico-host/provider/*`（factory、ai-sdk-provider、model-router、credential-vault）；`runtime/provider-*`、`pricing.ts`                                          | `createProvider`、`ModelRouter`、`runProviderAttempt`                       |
| 上下文/压缩          | `runtime/context-budget.ts`、`full-compactor.ts`、`safe-boundary-resume.ts`、`prompt-cache.ts`                                                                  | `AgentEngine` 读侧视图、compaction checkpoint                               |
| 长期记忆             | `runtime/atomic-memory/*`；`pico-host/atomic-memory-*`；`storage/sqlite/atomic-memory-schema.ts`、`sqlite-memory-item-store.ts`(3783)                           | `AtomicMemoryLifecycle`、`memory.*` RPC                                     |
| 任务经验/执行学习    | `core/*-contracts`；`pico-host/task-experience-*`、`execution-learning-*`、`experience-feedback-runtime.ts`；`storage/sqlite/execution-learning-store.ts`(2490) | `TaskExperienceRuntime`、`ExecutionLearningHost`、`memory.experience.*` RPC |
| 工作区/信任/注册     | `storage/pico-paths.ts`、`workspace-path.ts`、`workspace-trust-store.ts`；`pico-host/workspace-registry.ts`、`workspace-trust.ts`（daemon 适配）                | `resolvePicoPaths`、`WorkspaceRuntimeService`                               |
| 文件历史/回滚        | `pico-host/file-history.ts`、`file-history-runtime.ts`(2909)；`storage/file-history-*`                                                                          | `FileHistoryRuntime`、`rewind.*` RPC                                        |
| 后台任务/自动化/Cron | `pico-host/background-*`、`job-service`、`cron-*`；`runtime/schedule-task.ts`                                                                                   | `BackgroundTaskManager`、`CronRuntimeScheduler`                             |
| Plan/Graph/Swarm     | `runtime/plan-*`、`agent-graph-*`；`storage/sqlite/agent-graph-control-store.ts`(2774)                                                                          | `PlanCoordinator`、`AgentGraphService`                                      |
| Hooks/Plugins/MCP    | `pico-host/hooks/*`、`plugins/*`、`*-mcp-client.ts`、`mcp-connection-manager.ts`                                                                                | `HookService`、`PluginTrustStore`、`McpConnectionManager`                   |
| 代码智能             | `pico-host/code-intelligence/*` → `resources/code-intelligence-worker`                                                                                          | `CodeIntelligenceManager`、LSP/RepoMap                                      |
| 沙箱/进程            | `pico-host/process-sandbox/*`、`windows-atomic-file.ts`；`runtime/bash-*`；`runtime-host`                                                                       | `ProcessSandbox`、`managedProcessLauncher`                                  |
| 桌面 UI              | `apps/desktop/src/renderer`（46 顶层 + conversation/workbar/pages 子域）                                                                                        | `App.tsx` 路由、`useRuntimeStore`、`ConversationPage`                       |
| 手机连接             | `remote-gateway`、`mobile`、`remote-client`、`protocol/remote                                                                                                   | relay`                                                                      | `RemoteGatewayServer`、`RuntimeAccessSession` |
| CLI/TUI              | `packages/cli/src`                                                                                                                                              | `runCliEntrypoint`、`ClientRepl`、`CommandRegistry`                         |

## 6. 进程与发行产物

```text
根发行包 (package.json bin=pico)
  src/cli/main.ts ─────────────► @pico/cli/main
  src/daemon/main.ts ──────────► @pico/pico-host/daemon-main
  src/internal/headless-*.ts ──► @pico/pico-host/internal/*

Desktop (Electron Forge + Vite)
  main.cjs / preload.cjs / daemon.cjs / gateway.cjs / gateway-supervisor.cjs
  resources: sandbox, file-worker, code-intelligence-worker, computer-use, licenses

独立进程/服务
  remote-gateway (HTTPS/WSS)      remote-relay (WSS relay)
  file-worker.mjs                 code-intelligence worker.mjs
  execution-learning-reporter.mjs
```

Desktop Main 启动独立 `gateway.cjs` 作为 detached 子进程；daemon 由 Main 监督
（`runtime-supervisor.ts`），也可由 CLI 经 `LocalRuntimeClient` 自动拉起。
本机 IPC 仅当前用户，非网络服务；公网入口只属于 remote-gateway。

## 7. 核心数据流

### 7.1 一次对话/任务

```text
Desktop Renderer
  useRuntimeStore (renderer/runtime.ts)
  └─ 组合域 hook：usePendingSendActions / useProviderActions（稳定 RuntimePorts）
  └─ window.pico.runtime.invoke("session.send" | "run.start" | ...)
       └─ preload/bridge.ts (typed, allowlist)
            └─ Electron Main ipc.ts (DESKTOP_RUNTIME_METHODS 校验)
                 └─ RuntimeClientAdapter → LocalRuntimeClient
                      └─ current-user local daemon IPC
                           └─ pico-host/desktop-runtime-service.ts
                                └─ WorkspaceRuntimeService / AgentRuntime
                                     └─ RuntimeRun → AgentEngine
                                          ├─ PromptComposer / context projection
                                          ├─ Provider.generate/stream (AI SDK)
                                          ├─ ToolScheduler → ToolRegistry → 安全链
                                          └─ RuntimeEvent append (SQLite)

TUI
  ClientRepl → LocalRuntimeClient → 同一 daemon（不装配内核）
```

- 输入：`session.send`（提交用户输入/队列）与 `run.start`（运行控制）分开；运行终态由
  `run.*` 事件与 RuntimeEvent 表达。
- 事件：`events.subscribe` / `events.replay`；会话增量另有
  `session.subscription.open|close` 与 `session.transcript.page|anchors|search|advance`，
  返回结构化 `RuntimeSessionSubscriptionFrame`（`packages/protocol/src/runtime/transcript.ts`）。
- 订阅语义：先发布 subscription-open 答复，再交付建链期间帧；客户端不得把断线推断为任务取消。

### 7.2 工具调用安全链

```text
模型 Tool Call
  → ToolRegistry（schema/披露/绑定）
  → Permission Policy + Workspace Trust
  → Approval（human/graph/plan）
  → Hardline（bash/powershell/sensitive path）
  → Plan/Hook 改写与拒绝
  → Sandbox / RuntimeHost / 物理工具
  → ToolScheduler 资源冲突图（read/write 路径、exclusive_step）
  → T1 参数审计持久化 → 执行 → T2 结果持久化
  → Tool Result（≤1 MiB inline，超限合成错误+归档引用）
```

T1/T2 与恢复模式见 `docs/decisions/30-decision-tool-runtime.md`；工具结果入口约束见
`ARCHITECTURE.md §7.3`。

### 7.3 会话、Transcript 与投影

```text
canonical: workspace pico.sqlite
  RuntimeEventStore.appendBatch（唯一写原语）
    ├─ session/message/tool/approval/compaction/terminal/plan 事实
    └─ durable transcript event（core/durable-transcript-contract.ts）

可重建投影：
  Session 内存状态          runtime/session-runtime-projection.ts
  模型读取视图              runtime/session-runtime-read-model.ts
  Storage transcript page   sqlite-runtime-event-store.readTranscriptProjectionPage
  CLI TUI entries           transcript-replica.projectTranscriptEvents
  Desktop ViewModel         renderer/conversation/runtime-projection.ts
  手机副本                  transcript-replica.TranscriptReplica
```

会话状态损坏时从事件重建；第二套会话历史不允许存在。压缩只追加 checkpoint，不改写事件。

### 7.4 长期记忆、任务经验与执行学习

```text
Run 正常终态 / 合法 compaction checkpoint
  → admission（用户开关、信任、配置、删除代次）
  → memory_extraction_jobs（持久待办，可跨重启恢复）
  → runtime/atomic-memory/extraction-engine.ts（辅助模型）
  → storage/sqlite/sqlite-memory-item-store.ts（用户级 memory.sqlite）
      Item / keys / sources / revision / cursor / 提取回执

召回：
  ContextBuilder（自动召回 / 主动搜索 / 预览共用）
  → 本地词法索引 + 原文窗口 + 方法/case 候选
  → 预算内低信任引用 → 模型请求

任务经验：
  原始 RuntimeEvent / 工具事实
  → task-experience-runtime（candidate/observation）
  → execution-learning-*（命令/文件条件证据、验收谓词）
  → experience-feedback-runtime（引用/采用/效果账本）
```

事实、经验、原始事件分账；`memory.sqlite` Schema v20；删除会话不等于删除已提交记忆。
细节与未验收边界见 `docs/architecture/2026-10-16-memory-remediation.md`。

### 7.5 手机连接

**直连**：

```text
手机扫码（protocol/remote 配对 offer）
  → HTTPS POST /pairing/*（remote-gateway/pairing.ts）
  → 电脑本机批准（CLI remote pair / Desktop 设置页）
  → 设备 token（手机 SecureStore；电脑仅存摘要）
  → WSS /runtime（传输帧）→ RuntimeAccessSession（授权/工作区/权限/脱敏）
  → LocalRuntimeClient → daemon
  → 事件订阅 → protocol/remote 帧 → 手机 TranscriptReplica
```

**Relay**：

```text
手机 ──WSS──► remote-relay ◄──WSS── remote-gateway
              盲转发加密帧（protocol/relay + relay-crypto，tweetnacl）
```

权限集合：`workspace.read|session.control|workspace.write|terminal.control|host.admin`；
Desktop/Remote 方法均为显式 allowlist，不从 `RUNTIME_METHODS` 派生。

### 7.6 远端会话与终端

- 网关的 `RuntimeAccessSession` 负责请求授权、资源归属、结果脱敏、订阅生命周期；
  不依赖 HTTP/WebSocket/Electron。
- 终端 owner：桌面 Main 与手机各持独立 owner；`terminal.*` 方法按 owner 隔离。
- 远端断线只清理订阅，不取消任务；执行结果未知时不自动重发命令。

### 7.7 Desktop IPC 与安全边界

```text
Renderer（无 Node）
  └─ contextBridge "pico"：runtime / commands / artifacts / remote-management / browser
       └─ Preload：严格参数形状 + 固定 channel
            └─ Main ipc.ts：主窗口/主 frame 校验 + DESKTOP_RUNTIME_METHODS allowlist
                 └─ RuntimeClientAdapter / command-service / artifact / browser / terminal
```

高权限操作（凭证、浏览器、Computer Use、artifact 写盘、Gateway 控制）只在 Main 执行；
Renderer 不直接持有 daemon token。Browser 面板另有 `browser.*` owner/lease 与
`computer-observation-guard`。

### 7.8 CLI/TUI

```text
pico 命令
  → cli/main.ts（argv/env/daemon 启动）
  → LocalRuntimeClient
  → ClientRepl（React/Ink）
       ├─ ClientCommandRegistry（Slash Command，TUI 与 Desktop 共用）
       ├─ TuiReporter（subscription frames → TUI entries）
       ├─ LocalUI dialogs（approval/ask-user/rewind/model/session）
       └─ FileIndex（本地 @ 补全）
```

TUI 不装配 Agent 内核；`architecture-invariants.test.ts` 的 D14 锁定这一点。

## 8. 状态所有权

| 状态                                                    | 真源                                           | 可重建副本/缓存                                       |
| ------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------- |
| Session/消息/工具/审批/压缩/Plan/Run 终态               | workspace `pico.sqlite` `RuntimeEventStore`    | Session 内存、Transcript、Desktop ViewModel、手机副本 |
| TaskRun 输入/checkpoint/lease/终态                      | `SqliteTaskRunStore`                           | 调度内存队列                                          |
| Jobs/Cron/attempt/usage/provider call/completion outbox | `SqliteRuntimeControlStore`                    | daemon 内存调度                                       |
| 长期记忆 Item/keys/sources/回执                         | 用户级 `memory.sqlite`                         | ContextBuilder 候选缓存（ID/version，60s TTL）        |
| 工作区信任                                              | `WorkspaceTrustStore`（私有 JSON）             | 进程内信任快照                                        |
| 文件历史/回滚                                           | blob + manifest + operation journal            | 内存 diff/预览                                        |
| Desktop UI（选择、抽屉、草稿、待发送）                  | Renderer 内存 + `localStorage` 草稿/待发送记录 | 无（非业务事实）                                      |
| 桌面窗口/偏好/网关开关                                  | Electron userData 私有文件                     | Main 内存                                             |
| 手机历史                                                | 内存 `TranscriptReplica`（可重建）             | 生成文件缓存（可清理）                                |
| Dialog/权限交互                                         | daemon/宿主 pending 交互 + RuntimeEvent        | 客户端展示状态                                        |

## 9. 构建、门禁与测试

- `npm run build:packages`：core → storage → runtime → protocol → transcript-replica →
  runtime-host → pico-host → remote-client → remote-gateway → remote-relay → cli →
  file-worker → code-intelligence-worker。
- `npm run lint` = ESLint + `scripts/check-architecture-boundaries.mjs`。
- `check:architecture` 已覆盖：root `src` 布局、指定区域的 import 方向、workspace 包层依赖、
  相对 import 值循环、横切超时原语名、手写 Promise+setTimeout 基线、canonical deadline 重定义、
  模型进程入口绕过 launcher。
- `check:mobile-boundaries` 禁止手机导入 Node/Electron/host/runtime 与 `@pico/protocol` 根入口。
- CI（`.github/workflows/ci.yml`）：sandbox 构建、依赖审计、storage capability、三套 typecheck、
  mobile 边界、lint；之后运行集成测试。
- 测试基线：623 个文件；`tests/integration/engineering/architecture-invariants.test.ts` 以
  “活体追踪”方式锁定账本/投影/单连接状态机等不变量。

## 10. 结构性结论（仅事实）

1. **基础层清晰**：package 级依赖为 DAG，`core` 无 workspace 依赖，`storage` 只依赖 `core`。
2. **pico-host 是体量与公开面中心**：126k 行、313 文件、211 个 subpath exports、114 条
   `export *`；25 个 `desktop-*` 文件（14.9k 行）承载 Desktop RPC 服务。
3. **同语义存在多处实现**：JSON guard/错误消息、原子写、退避、格式化、Media 引用、
   Transcript 类型等；详见 [`duplication-inventory.md`](./duplication-inventory.md)。
4. **门禁存在覆盖缺口**：cycle 检查只解析相对 import，`@pico/<同包>` 自引用边不可见；
   当前因此隐藏 2 个真实值循环；apps 未纳入包层门禁。
5. **桌面 Renderer 由单 store 走向域组合（GOV-20/21/22）**：`runtime.ts` 2,242 行，仅保留
   连接相位消费、数据/错误与域编排；pending-send/文件（`usePendingSendActions.ts`）、
   Provider/config（`useProviderActions.ts`）、工作区/会话加载（`useSessionCatalog.ts`）、
   连接引导（`useRuntimeConnection.ts`）、事件订阅（`useConversationStream.ts`，fold 在
   `runtime-notification.ts`）与记忆/经验/用量（`useMemoryActions.ts`、
   `useExperienceActions.ts`、`useUsageActions.ts`，选择器在 `memory-selectors.ts`）已移出；
   44 个 hooks 与 17 个消费模块的对外字段保持不变。
   `ConversationPage.tsx` 248 行，仅做路由/布局/域组合；实时转录投影在
   `conversation/conversation-page-view.ts`，提交/编辑在 `useConversationSubmission.ts`，
   页面数据在 `useConversationPageModel.ts`，工作栏/快捷键在 `useConversationWorkbar.tsx`，
   三个页面区域（Header/Composer/Transcript）为独立组件；设计系统原语集中在
   `ui/primitives.tsx`
   （Button/IconButton/TextField/TextArea/Select/Switch/Checkbox），产品组合仍按域放置
   （`components.tsx` 的 CapabilityList/WorkspaceMode\*）。
6. **文档漂移已修复（GOV-32，2026-11-30）**：错误的 `pico-package-boundaries.*` 冻结图已删除；
   `01/02/04/05/13/18` 等文档标题下已补“旧 `src/` → 当前包”对照；ARCHITECTURE §3/§13 与
   [`dependency-graph.md`](./dependency-graph.md) 对齐。超时白名单的 legacy 路径仍由 GOV-01 处理。
   详见 [`deviation-list.md`](./deviation-list.md)。
