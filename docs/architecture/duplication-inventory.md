# 平行实现清单

> 审计日期：2026-11-30。计数方法：`rg` 定义/引用扫描 + 人工核对语义；行号与计数为审计时快照。
> 每条给出：语义、实现位置、调用方数量、建议保留、迁移与删除计划。
> 判定标准不是“同名”而是“同一业务语义是否有多个可独立漂移的实现”。

## 汇总

| ID  | 语义                     |                 实现数 | 建议                                     | 规模      |
| --- | ------------------------ | ---------------------: | ---------------------------------------- | --------- |
| D1  | JSON 守卫与错误消息      |           73 / 36 / 11 | 收敛到 core 单一原语                     | M         |
| D2  | 文本格式化/哈希工具      |      3 / 2 / 5 / 3 / 7 | 按层收敛，禁止跨层复制                   | S/M       |
| D3  | 原子持久写               |                   6 类 | storage 提供唯一底层原语                 | M         |
| D4  | 超时/deadline            | 2 套 + 11 处手写 delay | core 唯一原语，runtime re-export 删除    | M         |
| D5  | 指数退避/重试            |              14 处公式 | core 提供计算函数                        | S/M       |
| D6  | Transcript 入口类型      |                   2 套 | core 唯一类型，host 显式扩展             | M         |
| D7  | Media 引用/Markdown 模型 |                  2 / 3 | 先收敛 `registeredMedia`，模型统一待决策 | M         |
| D8  | 工作区身份/路径          |                   3 套 | storage 唯一 canonical，host 异步版改名  | S         |
| D9  | 版本化 JSON 配置存储     |             8 个 Store | storage 提供通用 primitive               | M         |
| D10 | SQLite 行解码 helper     |                  11 处 | storage 内部单模块                       | S         |
| D11 | Ajv 校验器构造           |                   2 处 | 可选收敛                                 | S         |
| D12 | 公开导出/转发路径        |           211/88/123/… | 裁剪并设预算                             | M         |
| D13 | `@deprecated` 适配器     |                32 文件 | 迁移后删除                               | S         |
| D14 | 记忆/经验/执行学习四域   |                   4 域 | 先决策所有权，不盲目合并                 | S（决策） |

---

## D1. JSON 守卫与错误消息

**语义**：判断 `unknown` 是否为普通对象；把 `unknown` 错误转成字符串；判断 Node errno code；
读取非空字符串/数字/数组等 wire 值。

**实现位置（定义数）**：

| 名称                          | 定义数 | 代表位置                                                                                                                                                                                                                                          |
| ----------------------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isRecord`                    |     73 | core 7、pico-host ≥20、storage、runtime、desktop、mobile 各自本地                                                                                                                                                                                 |
| `errorMessage`                |     36 | `pico-host/desktop-protocol-values.ts`（导出）、`cli/tui/*` 4、`pico-host/*` 20+                                                                                                                                                                  |
| `isNodeCode`                  |     11 | `pico-host/desktop-protocol-values.ts`、`storage/{local-file-storage,owner-lease,session-owner-lease,fork-operation-coordinator}.ts`、`pico-host/{project-initializer,mcp-config-path,session-fork-service,storage-doctor,workspace-registry}.ts` |
| `isOneOf`                     |      3 | `pico-host/desktop-protocol-values.ts`、`desktop-transcript-persistence.ts`、`hooks/hookify/rules.ts`                                                                                                                                             |
| `requireString`               |      5 | `file-history-runtime.ts`、`runtime-host/protocol/codec.ts`、`storage/sqlite/*` 3                                                                                                                                                                 |
| `stringValue` / `numberValue` |  4 / 2 | desktop `runtime-projections/values.ts`、`timeline.ts`、`workbar-values.ts`、host/storage 各一                                                                                                                                                    |
| `toJsonValue`                 |      2 | `desktop-protocol-values.ts`、`desktop-catalog-request-handlers.ts`                                                                                                                                                                               |

**调用方数量**：`isRecord` 全仓 500+ 调用点；`errorMessage` 200+；`isNodeCode` 40+。
这些是最高频的正交原语，却无单一来源。

**建议保留**：`@pico/core` 新增 `json.ts`（`isRecord`、`isJsonValue`、`stringValue`、
`numberValue`、`recordArray`）与 `errors.ts`（`errorMessage`、`isNodeCode`）。
`isOneOf` 放 core（泛型纯函数）。`requireString` 若带长度上限，保留在
`runtime-host/protocol/codec.ts`；其余 storage 内部版本收敛到 storage 私有模块。

**迁移与删除计划**：

1. 新增 core 导出与单元等价测试（`isRecord([]) === false`、`null`、`Error` 等）；
2. 按包分批替换本地定义与调用（先 core/storage/runtime，再 pico-host，再 apps）；
3. 删除所有本地 `function isRecord/errorMessage/isNodeCode`，仅保留语义不同的包装
   （如 `stringValue(value, fallback)` 与 `stringValue(value): string|undefined` 不可强并）；
4. 门禁扩展：把 `isRecord`/`errorMessage`/`isNodeCode` 加入
   `CROSS_CUTTING_PRIMITIVES`，canonical 文件白名单。

**防回归**：`tests/integration/engineering/architecture-boundaries.test.ts` 新增 fixture：
在 core 之外定义同名函数必须报 `cross-cutting-duplicate-definition`。

---

## D2. 文本格式化、截断与哈希工具

| 名称                 | 定义数 | 位置                                                                                                          | 语义差异                                |
| -------------------- | -----: | ------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `formatBytes`        |      3 | `cli/tui/image-attachments.ts`、`cli/tui/system-actions.ts`、`desktop/workbar-panels/FilesWorkbarPanel.tsx`   | 单位/小数位可能不同                     |
| `formatRelativeTime` |      2 | `cli/tui/rewind-selector.tsx`、`cli/tui/session-presentation.ts`                                              | 同包重复                                |
| `truncate`           |      5 | `cli/rewind-presentation.ts`、`pico-host/{skill-catalog,web-tools}.ts`、`runtime/{context-evidence,trace}.ts` | 按 code unit、code point 或字符宽度不同 |
| `stableStringify`    |      3 | `pico-host/hooks/config.ts`（导出）、`hooks/trust/store.ts`、`runtime/active-tool-result-working-set.ts`      | 是否排序、是否处理 undefined            |
| `sha256`             |      7 | storage 3（evidence/blob/fork）、pico-host 3（user-config/provider journal/mcp config）、runtime 1 读取       | Node `createHash` vs 字节输入           |

**调用方数量**：`formatBytes` 3 个文件内部调用；`truncate` 十余处；`sha256` 40+；
`stableStringify` 10+。

**建议保留**：

- `truncate`：core 中只保留**一个按 Unicode code point + 上限**的实现；UI 需要“显示宽度”
  的（如 wrap/终端）使用各自 `string-width` 逻辑，不强并。
- `formatBytes`：core 纯函数（无 locale），CLI/Desktop 各自决定小数位文案；删除两处 CLI 副本。
- `formatRelativeTime`：属于产品中文文案，保留在 `cli/tui/session-presentation.ts` 唯一导出，
  `rewind-selector` 改为复用。
- `stableStringify`：core 纯函数（键排序、Undefined 省略规则固定），三处迁移。
- `sha256`：Node 专属；storage 新增私有 `hash.ts`，storage 3 处 + host 3 处复用；
  runtime 的字符串读取不是同一语义，保留。

**删除**：本地副本；不删除对外导出的 `stableStringify` 前先迁移其调用方。

**防回归**：core 纯函数测试；`truncate` 不引入 `string-width` 依赖（core 无依赖）。

---

## D3. 原子持久写

**语义**：写临时文件、fsync、rename 到目标，失败清理；权限/ACL/元数据策略各有不同。

**实现**：

| 实现                                                        | 位置                                                                                       | 保证                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `writeJsonAtomic` / `writeFileAtomic` / `readVersionedJson` | `storage/atomic-json.ts`（canonical，12 个调用方；GOV-09 补齐 sync）                       | 目录/文件 mode、durability、quarantine、transient fs 重试         |
| `writeJsonAtomicSync` / `writeFileAtomicSync`               | `storage/atomic-json.ts`（GOV-09 起与 async 同临时名/重试/清理/fsync）                     | 同步 commit，durability/mode 与 async 一致                        |
| `writePrivateFileAtomic` / `writeWorkspaceFileAtomic`       | `storage/secure-file.ts`（6 处 host 调用；GOV-10 起内部委托 canonical）                    | 私有目录/符号链接/权限策略 + canonical commit                     |
| `writeAtomicWorkspaceFile`                                  | `pico-host/atomic-workspace-file.ts`（1,221 行；edit/file-worker 等 6 处）                 | 工作区路径边界、元数据探针、审批快照；发布调用 `commitAtomicFile` |
| Windows 变体                                                | `pico-host/windows-atomic-file.ts`（仅 atomic-workspace-file 使用；作为 commit 策略注入）  | Windows DACL/备份/替换，不拥有写序列                              |
| Desktop 偏好                                                | `apps/desktop/src/main/preferences.ts`、`window-state.ts`（GOV-09 起调用 `@pico/storage`） | 不再自写 temp+rename；继承 canonical 的 fsync/mode/清理           |
| Gateway 安装                                                | `apps/desktop/src/main/gateway-system-supervision.ts`                                      | 可执行位 + `wx`                                                   |

**结论**：底层 async JSON 已有 canonical，但 sync、私有文件、工作区文件、Desktop 偏好
各自复制了 commit 序列；失败语义（fsync 目录、Windows 替换、租约）并不一致。

**建议保留**：`storage/atomic-json.ts` 作为唯一底层 commit 原语，提供
`writeFileAtomic`(async) 与 `writeFileAtomicSync`。`secure-file`、`atomic-workspace-file`、
`windows-atomic-file` 保留为**策略层**，只负责权限/路径/元数据/DACL，并调用底层 commit。
Desktop `preferences/window-state` 改用 storage 原语（它们已在 desktop 依赖中）。

**迁移与删除**：

1. 在 `atomic-json.ts` 增加 sync 与“保留 mode/ownership”选项；
2. `local-file-storage.writeFileAtomicSync` 委托并保留旧导出（调用方迁移后再删）；
3. Desktop 两个文件删除本地 temp+rename；
4. 工作区策略层替换内层 commit，不改外部行为；
5. 删除重复常量 `WINDOWS_RENAME_RETRY_DELAYS_MS` 等，只留一份。

**行为基线**：`tests/integration/storage/{local-file-storage,rewind-atomic-contract,write-recovery-arbitration}.test.ts`、
`tests/integration/desktop/{desktop-browser-url-store,desktop-config-revision-token}.test.ts`；
新增崩溃点注入测试（rename 前/后失败）验证 quarantine 与重试。

**状态（GOV-09）**：步骤 1/3/5 已完成——`atomic-json.ts` 提供 async/sync 同语义的
`writeFileAtomic`/`writeFileAtomicSync`，Desktop 两文件与 `local-file-storage` 的重复实现已删除，
`WINDOWS_RENAME_RETRY_DELAYS_MS` 收敛为 canonical 重试策略；`secure-file`/workspace 策略层留给 GOV-10。

**状态（GOV-10）**：`atomic-json.ts` 新增 `commitAtomicFile`（beforeRename/publish/afterRename/discard
注入）；`secure-file` 公开 API 不变、内部委托 `writeFileAtomic`；`atomic-workspace-file` 保留路径/
审批/元数据逻辑，发布只调用一次 `commitAtomicFile`；Windows DACL/备份作为 publish/discard 策略注入；
新增策略层结构断言（engineering 测试）与 commit 现场语义测试。

**风险**：高。Windows DACL/metadata 语义不能靠 Linux 测试证明；需保留平台分支与现有
Windows 集成测试。

---

## D4. 超时 / deadline 原语

**语义**：对 Promise 施加 deadline；delay/sleep；定时器清理。

**实现**：

- canonical：`runtime/deadline.ts`（96 行）导出 `waitForDelay`、`scheduleDeadline`、
  `scheduleUnrefDeadline`、`waitForAbortableDelay`、`raceWithDeadline`、
  `raceWithDeadlineReject`；`pico-host` 31 处、desktop main 4 处、其他人消费。
- 平行：`storage/race-with-deadline.ts`（18 行）`raceWithStorageFileLockDeadline`——
  因 `storage → core` 不能依赖 runtime 而复制。
- 手写 delay/sleep：`pico-host/internal/headless-one-shot-runner.ts`、
  `runtime-host/client/connect-or-spawn.ts`、`remote-client/index.ts`、
  `remote-relay`（读/握手期限）、`desktop/remote-management-service.ts` 等。
- 门禁白名单 `HANDWRITTEN_TIMEOUT_WHITELIST` 40 条，其中至少 12 条指向已不存在的
  `src/*` legacy 路径。

**调用方数量**：`raceWithDeadline*` 20+ 文件；`waitForDelay` 10+；手写共现 40 文件。

**建议保留**：`@pico/core/async.ts`（纯 TS，无 Node 依赖）作为唯一原语：
`waitForDelay`、`raceWithDeadline`、`raceWithDeadlineReject`、`scheduleDeadline`。
`runtime/deadline.ts` 删除或仅保留 re-export（按“禁止兼容层”原则应删除，调用方迁移）。
storage 改从 core 导入并删除 `race-with-deadline.ts`；mobile/relay 也可使用 core（浏览器安全）。

**删除**：`storage/race-with-deadline.ts`；本地 `delay/sleep` 与等价 `Promise.race` 包装；
白名单中不存在路径与已迁移项（白名单应缩小到平台专属定时器）。

**防回归**：门禁 `CANONICAL_PRIMITIVE_FILE` 改为 `packages/core/src/async.ts`；
`scanHandwrittenTimeoutPrimitives` 白名单只允许平台/传输层，且必须逐条有当前路径。

**状态（GOV-08 已完成）**：`@pico/core/async` 为唯一跨平台实现；`runtime/deadline.ts` 与
`storage/race-with-deadline.ts` 已删除；`scheduleUnrefDeadline` 移入
`@pico/runtime-host/deadline`。storage/local-file-storage、pico-host、runtime-host、
remote-gateway、cli、desktop-main 全部改从 core/runtime-host 导入；本地 `delay`/`sleep`
包装（headless-one-shot-runner、connect-or-spawn）删除；可迁移白名单条目清零，保留项
仅剩 runtime-host 骨架、mobile、remote-client/remote-relay 平台传输定时器。

---

## D5. 指数退避/重试

**语义**：第 n 次重试等待 `base * 2^n`（带/不带抖动、封顶）。当前 14 处独立公式：

| 位置                                             | 公式                                        |
| ------------------------------------------------ | ------------------------------------------- |
| `runtime/provider-retry.ts`                      | `backoffDelays(maxAttempts)` + 正抖动       |
| `runtime/agent-graph-service.ts`                 | `min(60_000, 1_000 * 2 ** min(n-1,6))`      |
| `runtime/agent-graph-supervisor-service.ts`      | **同上，逐字重复**                          |
| `pico-host/local-runtime-client.ts`              | `reconnectDelayMs * 2 ** min(attempt++,10)` |
| `pico-host/internal/headless-one-shot-runner.ts` | `min(1_000, 10 * 2 ** min(attempt,7))`      |
| `pico-host/goal-continuation-coordinator.ts`     | `initialWaitMs * 2 ** min(6, ...)`          |
| `stores/workspace-blob-gc.ts`                    | `min(1h, 1_000 * 2 ** min(12, n-1))`        |
| `storage/fork-operation-coordinator.ts`          | lease retry 指数                            |
| `runtime-host/client/connect-or-spawn.ts`        | `backoffMs *= 2` 封顶                       |
| `remote-client/index.ts`                         | `min(30s, 1s*2^n) * jitter(0.9-1.1)`        |
| `remote-gateway/relay.ts`                        | `min(30s, 500ms*2^n) + 0-250ms`             |
| `cli/tui/client-session-runtime.ts`              | `min(250 * 2 ** attempt, 5_000)`            |
| `desktop/renderer/session-continuity.ts`         | **同上，逐字重复**                          |
| `desktop/main/remote-management-service.ts`      | 有界重试，策略在注释/循环内                 |

**建议保留**：`@pico/core/backoff.ts`：
`computeBackoffDelay({ attempt, baseMs, maxMs, jitter })` 与
`backoffSchedule({ maxAttempts, ... })`。每个调用方显式传参数，不隐藏策略。

**迁移**：先合并两处逐字重复（agent-graph、CLI/Desktop 250ms），再迁移其余。
保留各传输层自己的“可中断 sleep”实现（AbortSignal 语义不同）。

**删除**：重复公式；不删除 `provider-retry.ts`（它有错误分类与 429 轮换，属于 canonical
policy，只让它内部调用 core 计算）。

**防回归**：新增 `backoff` 单测（attempt 0/1/封顶/抖动边界）；门禁可增加
“禁止 `2 **` 退避字面量”的 AST 规则（先 baseline）。

**状态（2026-11-30，GOV-07）**：14 处已全部改用 `@pico/core` 的
`computeBackoffDelay({ attempt, baseMs, maxMs, jitterRatio })`；各层保留自己的可取消
sleep 与抖动分布（正向 25% / ±10% / 对称 ±50% / 附加 0–250ms）。`provider-retry`
的错误分类与 429/Retry-After 轮换保持不变。防回归测试为
`tests/integration/engineering/backoff-centralization.test.ts`（扫描 `2 **` /
`Math.pow(2, …)` 字面量，baseline 例外逐条登记）。

---

## D6. Transcript 入口类型

**语义**：UI 可渲染的 Transcript 条目（user/assistant/tool/plan/goal/approval/run-boundary/
subagent/thinking…）及工具状态。

**实现**：

- canonical：`core/transcript-entry-contract.ts`——`TranscriptEntryData`、`TranscriptToolCallStatus`；
  `core/durable-transcript-contract.ts`——持久事件校验。
- 平行：`pico-host/transcript-event-store.ts:13,32` 重新声明 `TranscriptToolCallStatus` 与
  `TranscriptEntryData`，其中 `goal` 用 `Extract<import("@pico/core").TranscriptEntryData,...>`
  引用 core，其余分支手工复制。
- 投影消费者：CLI `tui/session-hydration.ts`、`client-session-runtime.ts`；host
  `transcript-tool-result-hydration.ts`；Desktop `conversation/runtime-projection.ts`；
  mobile `transcript.ts`。

**建议保留**：core 类型为唯一来源。host 侧只允许**显式扩展**，例如：

```ts
export type UiTranscriptEntryData =
  | CoreTranscriptEntryData
  | { kind: "logo"; ... }; // 仅 UI 专属，且不写入 durable ledger
```

若 core 已含 `logo`，则完全删除 host 重声明。不同投影目标（TUI/Desktop/mobile）保留为
surface adapter，不合并成一套 ViewModel。

**删除**：`pico-host/transcript-event-store.ts` 的重复 union/status；相应 import 改指 core。

**行为基线**：`tests/integration/tui/tui-transcript.test.ts`、
`tests/integration/desktop/desktop-conversation-surface.test.ts`、
`tests/integration/desktop/desktop-conversation-pagination.test.ts`、
`tests/integration/runtime/durable-transcript-state.test.ts`、
`tests/integration/engineering/durable-transcript-contract.test.ts`。

**防回归**：类型测试断言 `TranscriptEntryData` 的 kind 集合；durable 校验拒绝 UI-only 事件。

---

## D7. Media 引用与 Markdown 模型

**语义**：只允许已注册的 artifact/来源匹配 Markdown 链接/图片；从文档计算引用的媒体 ID。

**实现**：

- `registeredMedia(destination, media)`：Desktop `conversation/MarkdownText.tsx:203` 与
  Mobile `src/markdown.ts:46` **逐字相同**（包括 `pico://artifact/`、scheme、`file://` 规则）。
- `referencedMediaIds(text, media)`：Desktop 直接遍历 `marked` token；Mobile 先 `parseMarkdown`
  再遍历模型。语义相同、实现不同。
- Markdown 模型：CLI `terminal-markdown-model.tsx`（441 行，Ink 渲染 + 语义行）、
  Mobile `markdown.ts`（257 行，平台无关块模型）、Desktop `streaming-markdown/`（75 行 parser +
  增量切片；近期已治理，**不要重写**）。

**建议保留**：

1. 立即：`registeredMedia` 移入 `protocol/media.ts`（纯函数、已依赖 core media），
   Desktop/Mobile 删除副本；`referencedMediaIds` 可先用各自实现调用统一 `registeredMedia`。
2. 中期（需决策）：把 Mobile 的 `parseMarkdown` 块模型作为共享 Markdown 语义模型
   （`protocol` 或 core 需引入 `marked` 依赖，移动端已使用），CLI/Desktop 只做渲染适配。
   Desktop 的**流式增量** parser 保持独立，不并入。

**删除**：两份 `registeredMedia`；若模型统一，再删 Mobile 本地块模型定义。

**基线**：`tests/integration/desktop/{desktop-markdown-policy,desktop-markdown-dependency,desktop-chat-media,desktop-media-delivery}.test.ts`、
`tests/integration/provider/{media-artifact-references,media-context}.test.ts`。

**风险**：Desktop 流式 Markdown 是近期治理成果，本任务只允许改非增量模型，回归测试必须以
现有性能/行为基线为准。

---

## D8. 工作区身份与路径

**语义**：把任意路径规范成稳定的工作区身份（绝对、physical、大小写、NFC）；从路径派生
worktree 顶层；派生 storage root/session key。

**实现**：

- `storage/workspace-path.ts` `canonicalizeWorkspacePath`：同步 realpath + normalize +
  Windows 小写；被 runtime/host/CLI 20+ 处使用。
- `pico-host/workspace-registry.ts:165` **同名** `canonicalizeWorkspacePath`：异步 realpath +
  git top-level；4 处使用（`desktop-rewind-service`、`local-daemon-host` 等）。
- `pico-host/desktop-conversation-state.ts:182` `normalizeWorkspacePath`：resolve + NFC，
  无 realpath/小写。
- Session key：`runtime/session-manager-state.canonicalSessionEntryKey(storageRoot, sessionId)`；
  `pico-host/session-manager-state.ts` 同名 `sessionEntryKey`（`@deprecated` 适配）；
  `desktop/renderer/workspace-session.ts` `workspaceSessionKey` = JSON tuple。

**建议保留**：`storage/workspace-path.canonicalizeWorkspacePath` 为唯一“物理身份”；
host 异步版**改名** `resolveWorkspaceTopLevel(workspacePath, picoHome?)`（语义是 git 顶层，
不是 canonical identity）；Desktop 的 `normalizeWorkspacePath` 若只用于显示/路由，改名
`normalizeRoutePath` 或委托 canonical（先测试差异）。

**删除**：`@deprecated` `sessionEntryKey` 适配（调用方改 `canonicalSessionEntryKey`）；
同名但语义不同的导出。

**基线**：`tests/integration/runtime/daemon-stale-workspace.test.ts`、
`tests/integration/runtime/pico-local-path-retirement.test.ts`、
`tests/integration/desktop/desktop-navigation-contract.test.ts`。

---

## D9. 版本化 JSON 配置存储

**语义**：读取一个私有 JSON 文件 → 严格解析 → 版本校验/迁移 → 原子写回；并发写需锁/冲突检测。

**实现**：

| Store                | 位置                                          | 行数 | 自有机制                                                                   |
| -------------------- | --------------------------------------------- | ---: | -------------------------------------------------------------------------- |
| 用户配置             | `pico-host/input/user-config-store.ts`        |  747 | 锁、revision/CAS、Windows 逐次重试（GOV-11 仅复用 canonical commit/fsync） |
| 用户 MCP 配置        | `pico-host/user-mcp-config-store.ts`          |  410 | `VersionedJsonStore` + 锁/幂等/CAS                                         |
| Hook trust           | `pico-host/hooks/trust/store.ts`              |  267 | 版本 2、`VersionedJsonStore`                                               |
| Plugin trust         | `pico-host/plugins/plugin-trust.ts`           |  155 | `VersionedJsonStore`                                                       |
| Workspace trust      | `storage/workspace-trust-store.ts`            |  181 | 版本 1、`VersionedJsonStore`                                               |
| Desktop preferences  | `apps/desktop/src/main/preferences.ts`        |   49 | `VersionedJsonStore`（fallback）                                           |
| Desktop window state | `apps/desktop/src/main/window-state.ts`       |   86 | `VersionedJsonStore`（fallback）                                           |
| Gateway state/config | `remote-gateway/state.ts` + `relay-config.ts` |  580 | 保留 DACL/权限/锁包装，写经 canonical commit                               |

**建议保留**：`storage/versioned-json-store.ts` 的 `VersionedJsonStore<T>`：`read`/`write`/
`update(expectedRevision)`/`quarantine`，decode 负责 schema 与迁移；锁与 revision 语义按 Store 配置。
Desktop 偏好/窗口状态、workspace/hook/plugin trust、用户 MCP 已迁移；user-config 保留锁/CAS 与
Windows 逐次重试；remote-gateway 的 DACL/权限包装保留，底层 commit 统一。

**状态（GOV-11）**：Desktop 偏好/窗口状态、workspace trust、hook/plugin trust、用户 MCP 已迁移到
`VersionedJsonStore`，删除各自的 temp+rename/chmod/JSON 解析/空文件处理；user-config 保留
revision/CAS 与 Windows 逐次重试（拒绝降低并发保证），仅复用 canonical fsync；remote-gateway
保留 DACL/权限/锁包装，`writePrivateJson` 底层改用 canonical commit。新增 primitive 冲突/
quarantine/原子性测试与 engineering 结构门禁（Store 内禁止自写 `rename(`）。

**基线**：`tests/integration/provider/{user-config-api-key,config-api-key-security}.test.ts`、
`tests/integration/tools/mcp-user-scope.test.ts`、
`tests/integration/desktop/{desktop-config-revision-token,desktop-global-provider-settings}.test.ts`、
`tests/integration/storage/{local-file-storage,workspace-blob-gc}.test.ts`。

**风险**：user-config 的 revision/CAS 与 Windows 文件替换是高风险区，不能以“统一”之名
降低并发保证。

---

## D10. SQLite 行解码 helper

`requireString` 3 份（`sqlite-runtime-event-store.ts`、`sqlite-event-log-retention-store.ts`、
`event-log-hard-cut-coordinator.ts`）；`parseJson` 2 份；`isNodeCode` 6 份。
建议 `storage/src/sqlite/row-decoders.ts` 内部导出，删除副本；不新增公开 export。
基线：`tests/integration/storage/sqlite-*`。

## D11. Ajv 校验器构造

`pico-host/tool-registry.ts` 构造 Ajv/Ajv2019/Ajv2020；`deep-research-tools.ts` 又
`new Ajv({allErrors:true})`。建议注入共享 compiler 或复用 registry 的校验函数。
优先级低，规模 S；先确认 deep-research 的 draft 需求是否不同。

## D12. 公开导出与转发路径

同一内部模块经多个公开路径可达：

| 包        | subpath exports | 无外部消费者（含 tests/scripts/src） |
| --------- | --------------: | -----------------------------------: |
| pico-host |             211 |                                   35 |
| cli       |              88 |                                   43 |
| runtime   |             123 |                                    4 |
| core      |              55 |                                    4 |
| storage   |              26 |                                    1 |

无消费者示例（pico-host）：`execution-learning-evidence`、`runtime-notification-transport`、
`plan-control-port`、`workspace-run-lifecycle`、`agent-graph-launch-state`、
`process-sandbox/{environment,launcher,policy,types}`、`code-intelligence/*` 多个、
`desktop-rewind-service`、`desktop-workbar-git-review-service`。
这些不是业务重复，而是“每个文件都是公开 API”的累积。建议见 GOV-14。

## D13. `@deprecated` 适配器

32 个文件包含 `@deprecated`，多为迁移后保留的薄适配器/重导出，例如：

- `cli/session-resolver.ts`（2 行 re-export）
- `pico-host/{agent-output-tool,goal-tools,plan-tools,session-task-tools,configured-subagent-*}.ts`
- `pico-host/{mcp-client-types,product-skill-catalog,product-tool-registry,product-approval-diff}.ts`
- `runtime/runtime-compaction-checkpoint.ts`（checkpoint 类型迁 core）
- `storage/session-summary.ts`（fork bootstrap namespace 迁 core）

**建议**：先按 `@deprecated` 注释的“已迁至”目标核对调用方；把调用方直接指向目标；
删除适配器与对应 subpath export。保留仅标记单个字段弃用的注释（不是模块删除项）。
基线：typecheck + 各域集成测试；`@deprecated` 计数应降到 0 或只余字段级说明。

## D14. 记忆/经验/执行学习四域

四个概念共享 `memory.sqlite` 与 `MemoryItemSource`，但不是已证实的重复实现：

| 域           | 入口/契约                                                                     | 持久化                                                   | 主要语义                                  |
| ------------ | ----------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------- |
| 原子事实记忆 | `runtime/atomic-memory/*`、`core/atomic-memory-*`                             | `atomic-memory-schema.ts`、`sqlite-memory-item-store.ts` | 用户证据 → Item；召回                     |
| 任务经验     | `pico-host/task-experience-*`、`core/task-experience-contracts`               | `task-experience-schema.ts`                              | task/observation/candidate（case/method） |
| 执行学习     | `pico-host/execution-learning-*`、`core/execution-learning-contracts`         | `execution-learning-store.ts`                            | 命令/文件条件证据、验收谓词、lesson       |
| 经验反馈     | `pico-host/experience-feedback-runtime`、`core/experience-feedback-contracts` | `experience-feedback-store.ts`                           | 引用/采用/效果账本                        |

**建议**：不直接合并代码。先产出 bounded-context 所有权表与 ADR（GOV-34）：
明确每个身份（Item/candidate/lesson/use/effect）的权威、生命周期、删除语义和 RPC 面。
若确认“执行学习”只是“任务经验”的证据子域，再迁移；否则保留四域并禁止跨域复制身份。

**状态（2026-11-30）**：所有权矩阵与方案 A/B 已写入 [ADR-0014](../adr/0014-memory-experience-domain-ownership.md)，
状态 Proposed，推荐把执行学习并为任务经验的证据子域（不迁移数据）。主人确认前不改 schema/RPC。
**状态（2026-12-01）**：主人决策 3B，执行学习已合并为经验证据子域，落地结果见
[ADR-0015](../adr/0015-execution-learning-evidence-subdomain.md)；契约、schema 与宿主端口
已收敛，schema v20 与物理表名不变。

---

## 明确不建议合并的“看似重复”

| 项                                                                                                            | 原因                                                                              |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `runtime/pricing.ts` vs `pico-host/{catalog-pricing,usage-pricing}.ts` vs 生成的 `model-pricing.generated.ts` | 分层明确：runtime 计算，host 提供目录/覆盖，生成文件是数据；只应加 freshness 门禁 |
| `protocol/markdown.ts` vs 各 UI 渲染                                                                          | 安全策略已唯一；渲染差异是平台职责                                                |
| `protocol/media.ts` vs `core/media.ts`                                                                        | 前者是 8 行公开 re-export，后者是实现；属于 D12 的转发问题，不是语义重复          |
| `remote-client/relay-crypto.ts` vs `protocol/relay-crypto.ts`                                                 | 同上，7 行 re-export；移动端需要稳定入口                                          |
| Desktop `provider-presets.ts` vs host provider 配置                                                           | presets 是 UI 初始化数据，host 负责校验/凭证；不共享可变配置                      |
| CLI/Desktop/mobile 的 Transcript ViewModel                                                                    | 渲染目标不同；共享的是事实类型与投影函数，不是 ViewModel                          |
| `runtime/provider-failure-classification.ts` vs `apps/desktop/renderer/provider-retry.ts`                     | 前者分类，后者展示文案/状态；应共享错误码，不应共享 UI 文案                       |
