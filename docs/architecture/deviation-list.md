# 规范偏离清单

> 审计日期：2026-11-30。原则编号对应任务书：P1 SSOT、P2 Canonical、P3 Deep Modules、
> P4 高内聚低耦合、P5 Locality of Change、P6 Deletion over Accumulation、P7 Enforceable。
> 严重度：**高** = 已造成真实分叉/门禁失效；**中** = 增加维护成本或隐藏耦合；
> **低** = 命名/布局不一致，暂不影响行为。对应治理任务见 [`task-pool.md`](./task-pool.md)。

## 汇总

| ID     | 类别   | 偏离                                                                                                                                       | 严重度 | 任务                        |
| ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------ | --------------------------- |
| DEV-01 | 门禁   | 超时白名单 38 条中 22 条指向不存在的 `src/*`                                                                                               | 高     | GOV-01                      |
| DEV-02 | 门禁   | cycle 检查不解析同包 `@pico/<pkg>` 自引用，隐藏 2 个值循环                                                                                 | 高     | GOV-01/GOV-03               |
| DEV-03 | 门禁   | （已治理）apps 已纳入层规则；`desktop → cli` 已消除                                                                                        | 高     | GOV-01/GOV-16               |
| DEV-04 | 公开面 | pico-host 211 subpath exports / 114 条 `export *`；35 个无外部消费者                                                                       | 高     | GOV-14                      |
| DEV-05 | 公开面 | CLI 88 subpath exports；43 个无外部消费者                                                                                                  | 中     | GOV-14                      |
| DEV-06 | 边界   | （已治理）Desktop 曾向 CLI 反向依赖命令值实现                                                                                              | 高     | GOV-16                      |
| DEV-07 | 边界   | （已治理）CLI 保持瘦客户端：投影迁 `transcript-replica`、路径/会话目录/信任下沉 storage、`FileIndex` 归 CLI；仅 connection/types allowlist | 高     | GOV-17（ADR-0016）          |
| DEV-08 | 边界   | 外壳导入执行内核工具（`runtime/deadline` 等）                                                                                              | 中     | GOV-08                      |
| DEV-09 | 边界   | remote-gateway 直接依赖 host 具体服务而非端口                                                                                              | 中     | GOV-17                      |
| DEV-10 | 边界   | 已收敛：storage 不再依赖 `marked`，解析归 runtime 纯函数、发布归 host                                                                      | 中     | GOV-18                      |
| DEV-11 | 契约   | `finishReason` 在 core 是自由字符串，runtime 比较 SDK 字面量                                                                               | 中     | GOV-27                      |
| DEV-12 | 内聚   | pico-host 混放 25 个 `desktop-*` 服务（14.9k 行）与通用 host 能力                                                                          | 中     | GOV-25                      |
| DEV-13 | 命名   | 已治理（GOV-30）：`input/` 拆为 `config/`、`documents/`、`prompt/`                                                                         | 低     | GOV-30                      |
| DEV-14 | 命名   | 已治理（GOV-30）：裸 `types.ts`/`values.ts` 按域改名，命名门禁禁止新增                                                                     | 低     | GOV-30                      |
| DEV-15 | 命名   | 已记录：`pico-host` 前缀为历史例外，不重命名；命名门禁禁止新增 `pico-*` 包                                                                 | 低     | GOV-30                      |
| DEV-16 | 错误   | 2,957 处 `throw new Error` vs 99 个自定义 Error 类；3 处空 catch                                                                           | 中     | GOV-27                      |
| DEV-17 | 错误   | RPC/Provider/Gateway/Relay 错误码各自维护，无统一 wire 映射                                                                                | 中     | GOV-27                      |
| DEV-18 | 日志   | 已治理：core Logger 端口；host pino 实现；Desktop/relay/gateway console adapter；console 门禁                                              | 中     | GOV-29                      |
| DEV-19 | 配置   | 已治理：`@pico/core/env` schema + allowlist 门禁；散读与死变量已删除                                                                       | 中     | GOV-28                      |
| DEV-20 | 配置   | 8 个版本化 JSON Store 各自实现版本/锁/原子写                                                                                               | 中     | GOV-11                      |
| DEV-21 | 工具链 | 已治理：统一根 `tsconfig.base.json`，严格开关禁止子配置重复                                                                                | 中     | GOV-04                      |
| DEV-22 | UI     | 已治理（GOV-23）：手写十六进制 353→188（其中 90 为基线）；`!important` 16→15 且全部注明 Astryx 覆盖；`check-renderer-styles` 门禁          | 中     | GOV-23                      |
| DEV-23 | UI     | 已治理（GOV-23）：表单/按钮原语迁至 `ui/primitives.tsx`，`ui-controls.tsx` 删除；Astryx 直连只减不增                                       | 中     | GOV-23                      |
| DEV-24 | 生成物 | 14k 行生成价格/能力表无 freshness 门禁；生成 CSS 与其他生成物策略不一                                                                      | 低     | GOV-31                      |
| DEV-25 | 文档   | 边界图仍画 `src/*` 兼容层；至少 12 个架构/决策文档引用旧路径                                                                               | 中     | GOV-32                      |
| DEV-26 | 状态   | 已治理：17 处进程级状态标注分类，`settingsBySession` 定为 durable 派生缓存（ADR-0013）                                                     | 中     | GOV-33                      |
| DEV-27 | 体量   | `desktop-runtime-service` 5,942 行、`agent-runtime` 5,260 行、SQLite Store 4,953 行                                                        | 高     | GOV-25/GOV-26               |
| DEV-28 | 体量   | 已治理（GOV-20/21/22/24）：Renderer store 2,242 行、ConversationPage 248 行                                                                | 高     | GOV-20/GOV-21/GOV-22/GOV-24 |

---

## 1. 边界与依赖

### DEV-01 超时白名单已腐化（高，P7）

`scripts/check-architecture-boundaries.mjs` 的 `HANDWRITTEN_TIMEOUT_WHITELIST` 有 38 条，
其中 **22 条**指向已不存在的旧路径：

```text
src/approval/manager.ts
src/code-intelligence/lsp-client.ts
src/daemon/client.ts
src/hooks/executors/executor.ts
src/input/user-config-store.ts
src/internal/headless-one-shot-runner.ts
src/mcp/http-client.ts
src/mcp/stdio-client.ts
src/mcp/user-config-store.ts
src/os/process-tree.ts
src/provider/provider-operation-journal.ts
src/provider/retry.ts
src/runtime/agent-recoverable-task-adapter.ts
src/runtime/runtime-run.ts
src/storage/atomic-json.ts
src/storage/file-history-mutation-lease.ts
src/storage/local-file-storage.ts
src/storage/owner-lease.ts
src/tasks/worktree-supervisor.ts
src/tools/background-manager.ts
src/tools/bash.ts
src/tui/system-actions.ts
```

后果：基线注释声称“既有 25 处”，实际有效条目更少；新增违规可能被不存在的路径掩盖。
同一文件的 `sourceArea()` 仍保留 `src/input|provider|engine|agent-graph|daemon|runtime`
分支，`MODEL_PROCESS_ENTRYPOINTS` 也保留 legacy `src/*`。这些是迁移完成后的死配置。

**目标**：白名单只包含当前存在且逐条核验的文件；死分支删除；新增违规无法通过历史路径逃避。

### DEV-02 自引用循环不可见（高，P4/P7）

`scanTypeScriptValueImportCycles` 的 `resolveImportPath` 只处理 `.` 开头的说明符。
包内代码常通过 `@pico/<同包>/subpath` 或 `@pico/<同包>`（index）自引用：
pico-host 224 次、runtime 34 次、cli 26 次。当前因此隐藏：

1. `cli/session-args.ts` → `@pico/cli`（index）→ `export * from "./session-args.js"`；
2. pico-host 7 模块环，由 `atomic-memory-runtime.ts`、`session-permissions.ts`、
   `session-runtime.ts` 从 `@pico/pico-host`（index）值导入触发。

门禁输出“没有逆依赖”，但包索引实际被当作依赖节点。**目标**：解析同包 subpath 到
`src`，并把 `@pico/<pkg>` 自身导入纳入 SCC；同时禁止业务模块从本包 index 取实现。

### DEV-03 apps 不在包层门禁内（高，P4/P7）

`PACKAGE_DEPENDENCY_LAYERS` 只列 `packages/*`；`apps/desktop` 与 `apps/mobile` 仅有
mobile 专用脚本。实际存在 `desktop → cli`（9）、`desktop → runtime`（6）、
`desktop → pico-host`（13）等边，没有规则说明哪些允许。**目标**：为 apps 定义层规则
（renderer 只允许协议/纯客户端；main 允许 host 客户端；禁止 renderer → main 实现），
并把 `desktop → cli` 的例外写入 ADR 或消除。

### DEV-04 / DEV-05 公开面即全部内部（高/中，P3/P6）

- `packages/pico-host/package.json`：211 个 exports；`src/index.ts` 114 条 `export *`。
  含 tests/scripts/src 后仍 35 个 subpath 无外部消费者。
- `packages/cli/package.json`：88 个 exports；43 个无外部消费者。
- `runtime` 123 个 exports（4 无消费者）、`core` 55（4）、`storage` 26（1）。

“每个文件一个 subpath”使内部重构成为潜在破坏性变更，也无法用公开面表达深模块。
**目标**：按域收敛入口；无消费者 subpath 先删；加导出预算测试。注意 `provider/*`、
`plugins/*`、`input/*` 通配导出需先确认插件/测试是否依赖。

### DEV-06 Desktop → CLI 反向依赖（高，P4）

> 已治理（GOV-16）：Slash Command 契约与 UI-free 实现迁入 `@pico/commands`，
> Desktop 三个运行面禁止导入 `@pico/cli`；见 ADR-0015。

`apps/desktop/src/main/command-service.ts` 值导入 `@pico/cli/client-commands`、
`command-registry`、`command-availability`；preload/renderer 类型导入
`@pico/cli/command-contracts`。两个外壳共享命令实现是合理需求，但方向错误：
Desktop 成为 CLI 的下游。**目标**：命令契约/注册表移到中立层（protocol 或新 shared
包），命令执行实现归属明确；ADR 记录选择。

### DEV-07 CLI 直接使用 host 服务（高，P4/P7）——已治理（ADR-0016）

GOV-17 决策方案 A（瘦客户端）。落地：

- transcript 投影/hydration/事件状态机迁 `@pico/transcript-replica`；
- `pico-paths`、`session-resolver` 迁 `@pico/storage`（共享只读层）；
- `FileIndex` 迁 `packages/cli/src/file-index.ts`（客户端本地只读，明确标注）；
- 信任门语义在 `@pico/storage/workspace-trust-store`，披露文案在 core 契约；
- keybindings 经 `config.get` RPC，普通审批仅经 `approval.respond`；
- D14 增加 `CLI_HOST_IMPORT_ALLOWLIST`：仅 `connection`（`LocalRuntimeClient`）与
  `types`（审批/回退只读契约），服务类为空。

### DEV-08 外壳 → runtime 工具函数（中，P4）

`apps/desktop/src/main/{application,computer-use-executor,remote-management-service,runtime-supervisor}.ts`
导入 `@pico/runtime/deadline`；`application.ts` 还导入 `provider-retry` 的 `sleepForRetry`；
`remote-management.ts` 导入 `runtime/host-shell`。外壳不应把执行内核当工具库。
**目标**：deadline/backoff 下沉到 core（D4/D5），Provider retry 的 sleep 改为 core；
`host-shell` 属于 host/runtime-host 适配，Desktop 改走 host 公开能力。

### DEV-09 remote-gateway → host 具体服务（中，P4）

`packages/remote-gateway/src/{policy,relay-config,server}.ts` 依赖
`@pico/pico-host/local-runtime-client`、`workspace-registration`、`workspace-trust`、
`pico-paths`。同机部署合理，但 `RuntimeAccessSession` 的文档目标是“不依赖 HTTP/WS/
Electron”，进一步复用（微信/企微适配器）会被 host 具体模块限制。
**目标**：网关只依赖 `RuntimeClient` 端口 + protocol；host 在组合根注入具体实现。

### DEV-10 storage 吸收内容/UI 语义（已收敛，GOV-18）

- 原状：`storage/package.json` 依赖 `marked`；`sqlite/markdown-inline-media.ts` 解析 Markdown
  并调用 `sqlite-session-workbar-repository.publishArtifactSnapshotLocked`；workbar repository
  同时是 workbar 状态与 artifact 快照发布者。
- 现状：Markdown→媒体引用投影移到 `runtime/inline-message-media.ts` 纯函数，host 在写入前
  运行并发布 artifact；storage 只持久化结构化 `RuntimeMediaReference`，`marked` 依赖已删除。
  artifact 的原子写实现仍留在 workbar repository，由 host 经 `publishArtifactSnapshot` 调用。
- 防回归：`tests/integration/engineering/storage-content-boundary.test.ts` 锁定 storage 的
  import 白名单（仅相对路径、`node:`、`@pico/core` 与自身包）。

## 2. 契约与命名

### DEV-11 Provider finishReason 泄漏（中，P1/P2）

`core/provider-interface.ts:37,58` 把 `finishReason` 定义为 `string`；runtime
`agent-engine.ts:1587` 与 `full-compactor.ts:459` 直接比较 `"length"`；host
`ai-sdk-provider.ts` 比较 `"error" | "interrupted" | "other"` 等 SDK 词表。
核心因此依赖具体 SDK 的字符串。**目标**：core 定义 `FinishReason` 枚举/映射，
Provider adapter 负责归一化，runtime 只消费归一化值。

**状态（2026-12-01）**：✅ GOV-27 已落地（ADR-0017）：core `provider-errors.ts` 定义
归一化 `FinishReason` 与 `normalizeFinishReason` / `isTruncatedFinishReason` /
`isFailedFinishReason`；Provider 适配器写入前归一化，runtime/host 不再比较 SDK 字面量。

### DEV-12 pico-host 的 Desktop 子域（中，P4）

40 个 `desktop-*` 文件、约 16,100 行：`desktop-runtime-service`(3042)、
`desktop-provider-config-service`(1766)、`desktop-atomic-memory-service`(1157)、
`desktop-*-request-handlers`、`desktop-transcript-persistence`、`desktop-review`、
`desktop-rewind-service`、`desktop-workbar-*`。它们是 daemon 对 Desktop 协议的实现，
放在 pico-host 可运行，但包名/命名把“产品”与“宿主”混在一起。
**目标**：不急于搬包；先在 pico-host 内按域切分并明确 `desktop-*` 只允许通过
`DesktopRuntimeService` 端口访问，避免其他 host 模块直接依赖这些服务。

### DEV-13 `input/` 名称过载（低，P5）

`pico-host/src/input/` 同时包含：

- 用户/项目配置：`pico-config.ts`、`user-config-store.ts`、`effective-config.ts`、
  `project-initializer.ts`、`session-settings.ts`；
- 文档/附件：`document-*`、`context-attachments.ts`、`mentions.ts`、`prepare-prompt.ts`、
  `skill-activation.ts`、`agent-activation.ts`。

“input”既指用户输入又指附件输入。**目标**：命名规则先定（GOV-30），只重命名高混淆项；
不做整目录搬迁。

**交付记录（2026-12-02）**：已按稳定边界拆为 `config/`（配置/会话设置/项目初始化）、
`documents/`（文档/表格解析）、`prompt/`（Mention/附件/Prompt 激活）；`input/` 目录删除，
所有调用方与 `@pico/pico-host` 子路径已迁移，命名门禁禁止恢复该杂物目录。

### DEV-14 通用 `types.ts` / `values.ts`（低，P5）

`types.ts`：`cli/tui/commands`、`pico-host/code-intelligence`、`pico-host/hooks`、
`pico-host/process-sandbox`；`values.ts`：`desktop/renderer/runtime-projections`、
`workbar-panels`、`timeline.ts` 内联。通用名导致 IDE 跳转与所有权不清。
**目标**：新文件禁止裸 `types.ts`/`values.ts`；存量按域改名。

**交付记录（2026-12-02）**：`hooks/hook-types.ts`、`process-sandbox/sandbox-types.ts`、
`code-intelligence/code-intelligence-types.ts`、`conversation/conversation-types.ts`、
`workbar/workbar-types.ts`、`runtime-projections/projection-values.ts`；旧导出子路径
`./hooks/types` 同步改为 `./hooks/hook-types`，无 re-export。

### DEV-15 包名不一致（低，P5）

`@pico/pico-host` 是唯一带产品前缀的包；其余为 `core/storage/runtime/...`。
改名影响所有 import 与发行包，收益低。**目标**：记录命名约定，不重命名。

**交付记录（2026-12-02）**：规则写入 `docs/architecture/naming.md`；门禁仅允许
`@pico/pico-host` 一个历史 `pico-` 前缀包，禁止新增。

## 3. 错误处理与日志

### DEV-16 错误身份不统一（中，P1/P2）

- `throw new Error(`：**2,957** 处；`export class *Error`：**99** 个；空 catch 3 处。
- 高频分布：`sqlite-memory-item-store`(114)、`file-history-runtime`(79)、
  `agent-runtime`(74)、`transcript-event-store`(64)、`renderer/runtime.ts`(59)。
- 常见模式：同一模块内用 `String(error)` / `errorMessage` 反复转换（36 个
  `errorMessage` 定义），错误 `code` 只在部分路径保留。

**后果**：RPC/UI 无法可靠区分“参数错误 / 冲突 / 不可用 / 超时 / 内部错误”；
重试分类依赖字符串或 provider 专用类。**目标**：core 定义错误类别与稳定 code，
协议层统一映射；业务抛出携带 code 的错误；保留 99 个领域类的语义，不让它们各自发明
wire 字符串（与 GOV-27 合并）。

### DEV-17 wire 错误码各自维护（中，P1）

`protocol/runtime/errors.ts`、`remote-error.ts`、`remote-gateway/errors.ts`、
`remote-relay` 的 `RelayError`、`pico-host/local-runtime-client.RuntimeClientError`
各自定义 code 集合。数种 `INVALID_PARAMS`/`CONFLICT` 重复但无共享常量。
**目标**：core 定义类别，protocol/remote 各自投影；远端错误保留脱敏边界。

**状态（2026-12-01）**：✅ GOV-27 已落地（ADR-0017）。core 定义
`ERROR_CATEGORIES`/`ERROR_CATEGORY_PROFILES`；protocol、gateway、relay、host client
分别维护 code → 类别投影，gateway 独立状态/重试表与 host 操作码 switch 已删除。
DEV-16 的 2,957 处 `throw new Error` 仍保留（领域内部错误不强制迁移，边界统一投影）。

### DEV-18 日志策略分叉（已治理，2026-12-02）

已治理：`@pico/core/logging` 提供 `Logger` 端口与 `createConsoleLogger`；pico-host pino
直接实现端口，Desktop main/relay/gateway 改用 console adapter 写 stderr；CLI
`TerminalReporter` 保持显式产品输出。生产源码裸 `console.*` 由
`tests/integration/engineering/logging-contract.test.ts` 扫描，仅放行登记的产品输出与
启动失败兜底。

治理前：

| 区域           | 事实                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| pico-host      | `logger.ts` 用 pino；33 处导入 host/相对 logger                          |
| desktop main   | 15 处 `console.error`，无结构化 logger                                   |
| remote-relay   | 6 处 `console.log/error`（CLI 输出）                                     |
| remote-gateway | 1 处；主要经注入 output                                                  |
| CLI            | `terminal-reporter.ts` 9 处 `console.log`（这是 TUI 输出，不是运维日志） |

## 4. 配置与环境

### DEV-19 环境变量无单一清单（已治理，2026-12-01）

已治理：`packages/core/src/env.ts` 的 `PICO_ENV_SCHEMA` 是唯一权威，`parsePicoEnv` 纯解析；
产品键散读改为 schema 读取，平台探测键登记 `PLATFORM_ENV_KEYS` 后允许直读。生产源码中的
`process.env` 按键由 `tests/integration/engineering/env-schema-contract.test.ts` 对照
schema/平台白名单扫描，动态遍历仅允许两个登记模块。退役的 `FEISHU_*` 文档变量已删除。

治理前：`process.env` 直接引用 **104** 处，约 45 个键；高频：`SystemRoot` 7、`PATH` 4、
`PICO_*` 10+、`LLM_*` 5、`OPENCODE_DB_PATH` 2。分布：
runtime `host-shell.ts`(5)、pico-host `agent-runtime.ts`(5)、cli `model-commands.ts`(5)、
desktop `forge.config.ts`(5)、runtime-host `workbar-terminal-authority.ts`(4)。

`PICO_HOME` 已收敛到 `storage/pico-paths.resolvePicoHome`（唯一的进程环境读取点）。

### DEV-20 配置 Store 版本/锁分叉（中，P1）

8 个 Store（D9）；版本常量分散：`USER_CONFIG_VERSION=1`、`TRUST_STORE_VERSION=1`、
Hook trust `STORE_VERSION=2`、SQLite operational schema 多 scope、`memory.sqlite` v20。
各自实现 temp+rename、锁、revision。**目标**：版本化 JSON primitive + 迁移注册表；
SQLite schema 保持 storage 单一所有者。

## 5. 构建与工具链

### DEV-21 tsconfig 严格度漂移（已治理，P7）

统一前：`exactOptionalPropertyTypes` 只在 cli/pico-host/runtime/storage 开启，
`noUnusedLocals/Parameters` 在 pico-host/cli 缺失，root 与 desktop 各有一套 base。

现状：根 `tsconfig.base.json` 是唯一严格度来源（`strict`、`exactOptionalPropertyTypes`、
`noUnused*`、`noUncheckedIndexedAccess`、`noImplicitReturns`、`forceConsistentCasingInFileNames`）；
`packages/*`、root 三套配置、Desktop main/preload/renderer 与 Mobile 均继承它。
各包只保留 `lib/types/include/jsx/rootDir/outDir` 等入口差异。
`tests/integration/engineering/tsconfig-strictness.test.ts` 断言所有入口继承 base 且严格开关
不得在子配置重复声明。

### DEV-22 / DEV-23 设计系统未门禁化（中，P1/P7）

**已治理（2026-12-01，GOV-23）**：通用原语迁到
`apps/desktop/src/renderer/ui/primitives.tsx`，产品组合留在 `components.tsx`；
`ui-controls.tsx` 已删除。`styles.css` 的 token 层成为调色板唯一来源，
`ToolPanels.css` 的 139 个 `var(--token, #hex)` 回退值与 `styles.css` 的 38 处规则内色值
全部改为 token 引用；剩余手写十六进制从 353 降到 188（门禁 baseline 记录 90 处违规色值），
`!important` 从 16 降到 15 且每条都在 16 行内注明跨 Astryx 覆盖原因。
`scripts/check-renderer-styles.mjs`（接入 `npm run lint`）拦截新增裸色值/裸 px 字号/未说明
`!important`/绕过原语的 Astryx 控件导入；`tests/integration/engineering/renderer-style-gate.test.ts`
保证基线只能下降。

历史背景（治理前）：

- 35 个 CSS 文件、14,841 行；622 个十六进制颜色；16 个 `!important`
  （`styles.css` 13、`InspectorPanel.css` 1、`motion.css` 1、`commands.css` 1）。
- `astryx-theme/pico.css` 700 行/139 个颜色是生成文件（见 DEV-24），不是手写债务。
- `components.tsx` 入度 35，混放通用 `Button/IconButton` 与产品
  `CapabilityList/WorkspaceModeBadge`；`ui-controls.tsx` 入度 24，表单原语。
- 动效 token 已在近期治理（`motion.css` / `--motion-*`），**本项不重复该工作**。

**目标**：通用原语独立模块并禁止页面直接引 Astryx 内部路径；颜色/间距只允许 token
（生成主题除外）；门禁以 baseline 方式阻止新增硬编码；逐步迁移 `ToolPanels.css`(139)
与 `styles.css`(59) 的高频色值。`!important` 只允许在跨 astryx 覆盖处并注明原因。

### DEV-24 生成物策略不一致（低，P1/P7）

- `packages/pico-host/src/model-pricing.generated.ts` 14,176 行；
  `model-capabilities.generated.ts` 14 行；`apps/mobile/src/terminal.generated.ts`；
  `apps/desktop/src/renderer/astryx-theme/pico.css`（构建生成）。
- `.prettierignore` 只忽略 mobile terminal 与 docs 图；生成 TS 仍进入 lint/format 视野。
- 无 freshness 测试：脚本更新后生成文件可能与源数据/脚本不一致。

**目标**：统一生成物标记；加 freshness gate（生成脚本 + `--check`）；生成文件不参与
人工风格修改，但类型/构建仍校验。

## 6. 文档

### DEV-25 架构文档漂移（中，P1）

- `docs/architecture/pico-package-boundaries.architecture.json/html` 仍包含
  `legacy-src` 组件，说明“旧 src 入口保留兼容导出”；实际 `src/` 只有 4 个进程入口，
  `scanRootSourceLayout` 已禁止其他文件。
- `docs/architecture/01-engine.md`、`02-tools.md`、`04-provider-entry.md`、
  `13-progressive-disclosure.md` 等文档仍以 `src/...` 为路径基准；
  部分已标注“部分过期”，但路径会误导定位。
- `docs/decisions/24a` 等决策文档引用 `src/storage/...`（历史记录可接受，但当前入口应补链接）。
- `ARCHITECTURE.md §13` 的依赖图未画 `remote-gateway → pico-host/runtime`、
  `desktop → cli`、`runtime-host → runtime`。

**目标**：更新/删除冻结图；旧路径文档加“历史路径 → 当前包路径”对照；ADR 记录新图。

## 7. 状态与体量

### DEV-26 进程级状态无标记（已治理，P2/P4）

GOV-33 已为 `dependency-graph.md §5` 的 17 处模块级可变状态加上
`@process-local-cache` / `@process-local-lock` / `@durable-authority` 分类与重建路径
（ADR-0013）。`settingsBySession` 保留为 durable 派生缓存，并有一致性测试；
`globalDurableClientCapabilityGrants` 说明为全进程唯一的 durable 授权视图，删除重复别名。
`tests/integration/engineering/process-local-state.test.ts` 阻止新增无标记的模块级可变集合。

### DEV-27 宿主 god 服务（高，P5）

- `pico-host/desktop-runtime-service.ts` 3,042 行（GOV-25 已下沉 Session 目录/队列/设置、
  workbar 查询、usage、changes/review/rewind、hooks/operations/plugin 管理面、goal 读取/控制/评估、
  手动压缩、send/revise/cancel、transcript
  subscription、approval/plan/prompt）：
  仍保留 Run 执行编排、goal 续跑准入与 workspace/import/side-chat 生命周期。
- `pico-host/agent-runtime.ts` 5,260 行：装配、运行、工具、记忆、经验、图执行混合。
- `storage/sqlite/sqlite-runtime-event-store.ts` 4,953 行；
  `sqlite-memory-item-store.ts` 3,783；`sqlite-runtime-control-store.ts` 2,934。

**目标**：按协议/领域切分 service，保留一个稳定门面；每次切分以现有集成测试验收，
不改变公开方法。SQLite Store 优先抽查询/迁移/行解码模块，不重写 SQL。

### DEV-28 Renderer god store / god page（高，P5）

- `apps/desktop/src/renderer/runtime.ts` 2,242 行、域 hook 组合；17 个模块直接导入，
  另有 15 个经 `runtime-context`。
- `pages/ConversationPage.tsx` 248 行：路由/布局/域组合；提交与编辑
  （`useConversationSubmission.ts`）、页面数据（`useConversationPageModel.ts`）、
  工作栏与快捷键（`useConversationWorkbar.tsx`）、实时转录投影
  （`conversation-page-view.ts`）与三个页面区域组件已移出。
- `TaskExperiencePanel.tsx` 1,902、`MemoryPage.tsx` 1,814。

**目标**：按域拆 action/hook（pending sends、provider/config、sessions/conversation、
memory/experience），`runtime.ts` 只做组合与稳定 context；页面拆为容器 + 子组件。
以 `tests/integration/desktop` 现有行为测试 + renderer typecheck 验收，不改视觉。

## 8. 测试与验收偏离（观察，非缺陷）

- 测试以 `tests/integration` 为主（577 文件），符合 `AGENTS.md`“只写集成测试”的约束；
  但 `architecture-invariants.test.ts` 以正则断言源码文本（14 处 `assert.match/doesNotMatch`），
  修复代码形状时需同步改测试。这是**有意的活体追踪**，不应简单删除；新增门禁应优先
  用 AST/行为测试，避免继续增加源码字符串断言。
- `package.json` 的 `lint` 使用 `--no-error-on-unmatched-pattern`；若目标文件被删除，
  lint 不会失败。建议在 CI 另跑 `check:architecture`（已包含）并显式列文件存在性。
