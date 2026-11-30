# 依赖图与耦合热点

> 审计日期：2026-11-30。方法：静态扫描 `packages/*/src`、`apps/*/src` 的
> `import`/`export ... from`/`import()`；包级边按源区域聚合（同一说明符多次出现计数）。
> 类型导入也计入“声明边”；值循环单独用类型感知规则复核。绝对路径以仓库根为基准。

## 1. 包级依赖 DAG

```text
                         ┌──────────────┐
                         │ @pico/core   │  (无 workspace 依赖)
                         └──────┬───────┘
              ┌─────────────────┼──────────────────┐
              ▼                 ▼                  ▼
      ┌─────────────┐   ┌─────────────┐   ┌──────────────┐
      │@pico/storage│   │@pico/runtime│   │@pico/protocol│
      └──────┬──────┘   └──────┬──────┘   └──────┬───────┘
             │                 │                 │
             │                 ▼                 ├──────────────► @pico/transcript-replica
             │        ┌──────────────────┐       ├──────────────► @pico/remote-client
             │        │@pico/runtime-host│       │
             │        └────────┬─────────┘       │
             │                 ▼                 ▼
             │        ┌────────────────────────────────────┐
             └───────►│          @pico/pico-host           │◄──── @pico/remote-gateway
                      └───────┬────────────────────┘        │  (LocalRuntimeClient/
                              │                             │   workspace-*)
                    ┌─────────┴─────────┐                   │
                    ▼                   ▼                   │
              @pico/commands     @pico/remote-gateway       │
                    │                                       │
          ┌─────────┴─────────┐                            │
          ▼                   ▼                            │
    @pico/cli           apps/desktop                       │
                                                           ▼
                                                 @pico/remote-relay
                                                 （仅 ws，无 @pico/* 依赖）
```

包级无环；`core` 是唯一零 workspace 依赖的基础层。

## 2. 实际声明边（按源包 → 目标包）

| 源                 | 目标                                               |              声明数 | 说明                                           |
| ------------------ | -------------------------------------------------- | ------------------: | ---------------------------------------------- | ------- |
| pico-host          | runtime                                            |                 342 | 执行内核组合；`runtime/deadline` 单点 31 次    |
| pico-host          | core                                               |                 176 | 契约                                           |
| pico-host          | pico-host                                          |                 213 | 自引用（相对 + `@pico/pico-host/*`）           |
| pico-host          | storage                                            |                 110 | Store/SQLite                                   |
| pico-host          | protocol                                           |                  51 | Desktop RPC 参数/结果                          |
| pico-host          | runtime-host                                       |                  14 | 连接/MCP/终端                                  |
| runtime            | core                                               |                 181 | 契约                                           |
| runtime            | storage                                            |                  53 | EventStore/Control/TaskRun                     |
| runtime            | runtime                                            |                  30 | 包内相对                                       |
| storage            | core                                               |                  35 | 契约                                           |
| protocol           | core                                               |                  10 | 契约                                           |
| runtime-host       | runtime/core                                       |               1 / 1 | 端口/契约                                      |
| cli                | pico-host                                          |                  41 | 见 §4.1                                        |
| cli                | cli                                                |                  28 | 自引用 subpath                                 |
| cli                | commands                                           |                   7 | 命令契约 / 重写投影                            |
| cli                | core / protocol / runtime / storage / runtime-host | 18 / 13 / 7 / 2 / 1 | 客户端契约                                     |
| cli                | remote-gateway / transcript-replica                |               1 / 1 | 远程子命令 / 副本                              |
| commands           | core / protocol / runtime / pico-host              |       7 / 8 / 3 / 3 | 命令契约与 UI-free 实现                        |
| remote-gateway     | protocol                                           |                  16 | 远程/Relay 协议                                |
| remote-gateway     | pico-host                                          |                   6 | `LocalRuntimeClient`、workspace 注册/信任/路径 |
| remote-gateway     | runtime / storage                                  |               2 / 1 | deadline / local-file-storage                  |
| remote-client      | protocol                                           |                   7 | 客户端协议                                     |
| transcript-replica | protocol                                           |                   1 | 订阅帧类型                                     |
| apps/desktop       | protocol                                           |                  70 | Renderer/Main 共享 wire 契约                   |
| apps/desktop       | pico-host                                          |                  13 | Main 侧 daemon/MCP/路径                        |
| apps/desktop       | commands                                           |                   9 | 命令契约/注册表                                |
| apps/desktop       | core                                               |                   9 | 纯契约/运行时状态                              |
| apps/desktop       | runtime                                            |                   6 | **主要是 `deadline`（4）**                     |
| apps/desktop       | remote-gateway                                     |                   5 | gateway 子进程/管理                            |
| apps/desktop       | transcript-replica / runtime-host / storage        |           3 / 2 / 1 | 客户端副本 / 端口 / 浏览器 URL store           |
| apps/mobile        | protocol                                           |                  39 | 全部走 `@pico/protocol/mobile                  | remote` |
| apps/mobile        | transcript-replica / remote-client                 |               4 / 2 | 副本 / 传输                                    |
| 根 `src`           | pico-host / cli                                    |               3 / 2 | 进程入口                                       |

相关 manifest 与门禁：`scripts/check-architecture-boundaries.mjs` 的
`PACKAGE_DEPENDENCY_LAYERS` 允许上述边（`cli` 显式允许 `pico-host` 与 `commands`；
`commands` 只允许 `core/protocol/runtime/pico-host`；`remote-gateway` 显式允许 `pico-host`）。

## 3. 循环依赖

### 3.1 当前门禁结果

`scanTypeScriptValueImportCycles` 只解析**相对** import，对 `@pico/<同包>` 自引用不可见。
因此门禁报告 0 值循环，但实际存在 2 个：

| 循环                                                                                                                                                                                                                                                     | 边                                                                                           | 性质                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------- |
| `packages/cli/src/session-args.ts` ↔ `packages/cli/src/index.ts`                                                                                                                                                                                         | `session-args` 值导入 `@pico/cli`（index）；index `export * from "./session-args.js"`        | 包索引自引用          |
| `pico-host` 7 模块环：`atomic-memory-runtime` → `index` → `execution-learning-host` → `atomic-memory-runtime`；`session-permissions` → `index`；`execution-learning-*` → `session-permissions`；`desktop-atomic-memory-service` → `execution-learning-*` | `resolvePicoPaths`、`sessionScopeKey`、`resolvePicoHome` 从 `@pico/pico-host`（index）值导入 | 包索引自引用 + 领域环 |

修复方向：直接导入具体模块（如 `./pico-paths.js`、`./session-scope.js`），并让门禁解析
同包 subpath。见 `task-pool.md` GOV-01/GOV-03。

### 3.2 类型耦合簇（非值循环，不计入门禁）

- Renderer Artifact：`FilesWorkbarPanel`（值）→ `ArtifactPreview`（值）→
  `artifact-preview-model`（值）→ 仅 type 回指 `FilesWorkbarPanel`；
  `MarkdownText` ↔ `ArtifactLink` ↔ `InlineHtmlArtifactPreview` 之间多为 type/展示边。
- Renderer Terminal：`TerminalWorkbarPanel` → `TerminalOutputView` → `terminal-output-writer`
  → type 回指 `TerminalWorkbarPanel`。
- Core 记忆/经验契约：`execution-learning-contracts` ↔ `task-experience-contracts` ↔
  `atomic-memory-contracts`（纯类型）。
- Desktop preload 契约：`contract` / `command-contract` / `artifact-contract` /
  `remote-management-contract` 互相引用类型。

这些不是运行期环，但表明模块边界由“类型回指”黏合；拆文件时应先抽共享类型。

## 4. 跨层访问清单

### 4.1 CLI → pico-host（41 条声明）

| 类别           | 例子                                                                                                              | 当前用途                          | 风险                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------- |
| 纯类型         | `file-history`, `file-history-runtime`, `global-approval-manager`, `ask-user-tool`, `transcript-event-store`      | TUI 展示/审批/回滚 UI 状态        | 类型定义在 host，CLI 编译依赖 host 公开面                           |
| 纯函数         | `transcript-tool-result-hydration`, `transcript-event-store`（project/hydrate）, `pico-paths`, `session-resolver` | CLI 本地投影/路径/会话解析        | 投影所有权在 host；与 `transcript-replica` 职责重叠                 |
| 有状态本地服务 | `FileIndex`（`client-repl.tsx` 值导入）                                                                           | `@` 文件补全，本地 `git ls-files` | TUI 进程直接做文件系统工作，不经过 daemon；只读但突破“瘦客户端”叙述 |
| 连接           | `LocalRuntimeClient`, `pico-paths`                                                                                | daemon 连接                       | 合法                                                                |

`ARCHITECTURE.md §2.1` 叙述“TUI 只经 LocalRuntimeClient”，与上述事实不完全一致；
`architecture-invariants.test.ts` D14 只禁止引擎装配面，不禁止纯 host 服务。见 GOV-17。

### 4.2 Desktop → commands（Desktop → CLI 已消除）

- `apps/desktop/src/main/command-service.ts`：从 `@pico/commands/client-commands` 取
  `createClientCommandRegistry`、`processClientInput`，从
  `@pico/commands/command-registry` 取 `CommandRegistry`，从
  `@pico/commands/command-availability` 取可用性门（**值**）。
- `apps/desktop/src/preload/command-contract.ts`、`renderer/conversation/*`：
  `LocalCommandResult`、`SlashArgumentCandidate`、`CommandSuggestion`（类型）。
- `apps/desktop/src/shared/command-policy.ts`：`CommandSuggestion`（类型）。

Slash Command 契约与 UI-free 实现位于中立的 `@pico/commands`；Desktop manifest 不再声明
`@pico/cli`。`automation-services` 已从 TUI 目录抽取到 `commands`，值链不再进入 CLI/TUI。
`check-architecture-boundaries.mjs` 的 apps 层规则禁止 Renderer/Preload/Main 导入
`@pico/cli`，GOV-16 例外条目已删除。见 ADR-0015。

### 4.3 Desktop → runtime / runtime-host / storage

- `@pico/runtime/deadline`：`main/application.ts`、`computer-use-executor.ts`、
  `remote-management-service.ts`、`runtime-supervisor.ts`（4 文件）。
- `@pico/runtime/provider-retry`：`main/application.ts`（`sleepForRetry`）。
- `@pico/runtime/host-shell`：`main/remote-management.ts`。
- `@pico/runtime-host`：`main/daemon-entry.ts`、`runtime-storage-recovery.ts`。
- `@pico/storage`：`main/browser-url-store.ts`（`local-file-storage`）。

外壳消费执行内核的**工具函数**（deadline/retry/shell），不是内核语义；但这些函数目前
住在 runtime，使 runtime 成为事实上的通用工具库。见 GOV-08。

### 4.4 remote-gateway → pico-host

`policy.ts`、`relay-config.ts`、`server.ts` 使用 `LocalRuntimeClient`、
`workspace-registration`、`workspace-trust`、`pico-paths`。网关与 daemon 同机，依赖合理；
但 `RuntimeAccessSession` 本应只依赖协议与 RuntimeClient 端口，直接依赖 host 会限制复用
（docs/remote/desktop-relay.md 已提出未来适配器）。见 GOV-17 的边界决策。

### 4.5 storage 的越层嫌疑

- `storage/package.json` 依赖 `marked`；`sqlite/markdown-inline-media.ts` 用 `marked` 解析
  Markdown 图片/链接，并调用 `sqlite-session-workbar-repository.publishArtifactSnapshotLocked`。
- `sqlite-session-workbar-repository.ts`（42KB）同时负责 workbar 状态与 artifact 快照发布。
- `sqlite/` 下存在领域 Store：`execution-learning-store`、`experience-feedback-store`、
  `task-experience-*`、`sqlite-deep-research-store`、workbar。

持久化层拥有 schema/SQL 是合理的；但 Markdown 解析与 artifact 发布策略属于内容/产品语义。
见 GOV-18。

## 5. 共享可变状态（进程级）

标记规则见 [ADR-0013](../adr/0013-process-local-state-classification.md)：模块级可变
`Map`/`Set`/`WeakMap`/`WeakSet` 必须标 `@process-local-cache`（可丢失，注明重建路径）、
`@process-local-lock`（仅串行化）或 `@durable-authority`（事实权威在持久化存储）。

| 位置                                                                               | 状态                                                                                                   | 分类                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `runtime/session-manager-state.ts`                                                 | `sessionDrains` Map、`sessionManagerOwners` Map                                                        | `@process-local-lock`；durable 身份由 storage root+sessionId 构造，重启后按需重注册                |
| `runtime/runtime-run.ts`                                                           | `liveRuntimeRuns`、`externalMessageCommitTails`、`forkBootstrapTails`                                  | `@process-local-lock`；进程内串行化/活跃 run 观测                                                  |
| `runtime/token-counter.ts`                                                         | token 计数缓存                                                                                         | `@process-local-cache`；纯派生，重启后重算                                                         |
| `storage/local-file-storage.ts`                                                    | `localAsyncLockTails`                                                                                  | `@process-local-lock`；跨进程互斥由文件系统租约保证                                                |
| `storage/file-history-mutation-lease.ts`                                           | `localMutationTails`                                                                                   | `@process-local-lock`；durable 互斥由 CAS 租约文件保证                                             |
| `storage/sqlite/sqlite-database.ts`                                                | `owners`（数据库连接/引用计数）                                                                        | `@process-local-cache`；重启后按 storageRoot 重开 durable DB                                       |
| `storage/sqlite/sqlite-runtime-control-store.ts`                                   | `activeControlWrites`                                                                                  | `@process-local-lock`；仅嵌套写/回滚边界，durable 状态由 SQLite 事务提交                           |
| `pico-host/input/session-settings.ts`                                              | `settingsBySession`、`persistenceBySettings`                                                           | `@process-local-cache`；事实权威是 runtime_state.settings，写入同步持久化，重启后重建              |
| `pico-host/atomic-memory-runtime.ts`                                               | `pendingAutomaticExtractions`、`pendingExplicitExtractions`、`registeredAutomaticExtractionLifecycles` | `@process-local-cache`；持久 job 在 memory.sqlite，重启后由 lifecycle/DB 重建                      |
| `pico-host/execution-learning-host.ts` / `execution-learning-worker.ts`            | `hostConfigurations`、`workers`                                                                        | `@process-local-cache`；装配时重新配置、按需重新获取 worker                                        |
| `pico-host/provider/model-router.ts`                                               | `discoveredCatalogs`（≤64，按连接+凭证作用域）                                                         | `@process-local-cache`；重启后重新发现，永不持久化凭证                                             |
| `pico-host/client-capability-grants.ts`                                            | `globalDurableClientCapabilityGrants` 单例                                                             | `@durable-authority`；权威是 workspace `client-capabilities/<session>.json`，单例保证授予/撤销同源 |
| `pico-host/desktop-interaction-store.ts`                                           | `fileQueues`                                                                                           | `@process-local-lock`；durable 事实是 desktop-interactions.json                                    |
| `apps/desktop/src/renderer/conversation/useFileDraft.ts` / `usePersistentDraft.ts` | 模块级 drafts/listeners                                                                                | `@process-local-cache`；UI 草稿，durable 源是 localStorage                                         |
| `apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx`             | `terminalInstances` Map                                                                                | `@process-local-cache`；按需重建 terminal                                                          |
| `apps/desktop/src/renderer/review-operation-storage.ts`                            | `memory` Map                                                                                           | `@process-local-cache`；浏览器 durable 源是 localStorage                                           |
| `apps/desktop/src/renderer/workbar-panels/SideChatPanelController.tsx`             | `deferredCleanup` Map                                                                                  | `@process-local-cache`；清理定时器句柄                                                             |

判定标准：能否在进程重启后从 durable 源重建；不能且影响业务结果的，应迁移；
能重建且只影响体验的，可保留但必须标 `@process-local-cache` 并说明重建路径。

## 6. Renderer 内部耦合热点

统计：`apps/desktop/src/renderer` 内相对 import 的入度（13 个自建模块 + 子域）。

| 模块                            |                            入度 | 事实                                                                                  |
| ------------------------------- | ------------------------------: | ------------------------------------------------------------------------------------- |
| `components.tsx`                |                              35 | 通用 Button/IconButton 与产品组件（CapabilityList/WorkspaceModeBadge）混放，10 个导出 |
| `model.ts`                      |                              31 | `AppData`/View 类型中心（442 行）                                                     |
| `workspace-session.ts`          |                              24 | 路由/工作区会话 key 与展示名                                                          |
| `ui-controls.tsx`               |                              24 | 表单原语（TextField/Select/Switch/Checkbox）                                          |
| `runtime.ts`                    | 17（另经 `runtime-context` 15） | 4,749 行单 store：连接/数据/错误/待发送/文件/记忆/经验/用量/终端交互                  |
| `conversation/types.ts`         |                              15 | 会话视图类型                                                                          |
| `confirm-dialog.tsx`            |                              12 | 全局确认框（近期已统一）                                                              |
| `workbar-runtime.ts`            |                              12 | 工作栏 RPC 适配                                                                       |
| `runtime-projections/values.ts` |                              10 | `stringValue/numberValue/recordArray` 本地 JSON guard（`isRecord` 已收敛到 core）     |
| `view-format.ts`                |                              10 | 展示格式化                                                                            |

God 组件：

| 文件                                               |  行数 | 观察                                                                                             |
| -------------------------------------------------- | ----: | ------------------------------------------------------------------------------------------------ |
| `renderer/runtime.ts`                              | 4,749 | 44 个 hooks（useState/useRef/useEffect/useCallback/useMemo），所有 domain actions 与加载代数护栏 |
| `renderer/pages/ConversationPage.tsx`              | 2,134 | 29 个 hooks；提交、模式切换、编辑、审批、工作栏、快捷键、引述、项目选择集中                      |
| `renderer/AppShell.tsx`                            |   987 | 侧栏/路由/会话动作/通知/布局                                                                     |
| `renderer/conversation/ConversationTranscript.tsx` | 1,225 | 虚拟转录/滚动/折叠/内联媒体                                                                      |
| `renderer/TaskExperiencePanel.tsx`                 | 1,902 | 经验列表/详情/反馈/验证                                                                          |
| `renderer/MemoryPage.tsx`                          | 1,814 | 记忆列表/设置/治理                                                                               |

`runtime-projections/values.ts` 与 `workbar-values.ts` 曾各自定义 `isRecord`（GOV-05 已删除，
改由 `@pico/core` 提供），仍保留 `stringValue/numberValue` 等值转换辅助。

## 7. 依赖方向结论

1. 包级 DAG 成立，未发现 `core/storage/runtime` 反向依赖外壳。
2. 两个真实值循环来自“包索引导入自身”，是门禁盲区，不是设计意图。
3. 外壳之间的 `desktop → cli` 值依赖已消除：命令契约与 UI-free 实现迁入
   `@pico/commands`，Desktop 不再依赖 CLI（ADR-0015 / GOV-16）。
4. CLI → host 的 41 条声明需要区分“纯投影/类型”与“本地服务”，否则“瘦客户端”不可验证（GOV-17）。
5. `pico-host` 的 211 个 subpath exports 使任何内部模块都成为公开面；35 个（含 tests/scripts）
   无外部消费者，43 个 CLI subpath 同样无外部消费者（GOV-14）。
6. Renderer 的耦合中心是单 store 与两个 UI 抓包模块，不是文件数量（GOV-20/21/22/24）。
