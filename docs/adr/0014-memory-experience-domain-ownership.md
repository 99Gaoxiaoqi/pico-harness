# ADR-0014：记忆/任务经验/执行学习/反馈四域所有权

- 状态：Accepted（2026-12-01 主人决策 3B：采用方案 B；落地记录见 [ADR-0015](./0015-execution-learning-evidence-subdomain.md)）
- 日期：2026-11-30
- 决策者：架构审计（草案）；最终决策人：仓库主人
- 相关：[ADR-0007](./0007-separate-memory-database.md)、[ADR-0004](./0004-runtime-event-canonical-log.md)、
  `docs/architecture/2026-10-16-memory-remediation.md`、`docs/architecture/duplication-inventory.md`（D14）、
  `docs/architecture/task-pool.md`（GOV-34）

## 背景

四套领域契约共享用户级 `memory.sqlite` 与 `MemoryItemSource`，但没有一份文档说明
“谁拥有哪个身份、谁可以发布/删除、跨域可以引用什么”。现状是可变的：

- `SqliteMemoryItemStore` 同时构造 `ExecutionLearningSqliteStore`（实现
  `ExecutionLearningStore` 与 `TaskExperienceStore`）与 `SqliteExperienceLedgerStore`；
  `get taskExperiences()` 只是 `executionLearning` 的别名；
- `memory.learning.discard` 已停用并返回“独立原生学习已停用”，
  `memory.learning.list/inspect` 只读取历史投影；
- 任务经验发布时会创建一条 Memory Item（`kind: "failure"`），并在
  `execution_learning_items` 记录 `item_id ↔ candidate_id`、`source_type='reviewed-reference'`；
- 直接删除已审核经验对应的 Memory Item 会被拒绝，必须走经验审核删除，
  再由 `clearExperience()` 清理 Item 并写删除回执；
- 反馈账本只记录 use/effect，不拥有正文；其 source 只能是
  `reviewed-reference` 或 `execution-validated`（`execution-evidence` 仅保留历史删除回执）。

没有所有权表时，后续重构会重复出现“把 candidate 当 item”“把执行证据当已审核经验”
或“在反馈表复制正文”的实现。GOV-34 只产出决策与矩阵，不改代码。

## 现状所有权矩阵（以当前实现为准）

| 身份                                                            | 权威所有者                                                   | 持久化                                                                                         | 版本/幂等                                                                                                  | 生命周期与删除                                                                                                                                | RPC / 工具                                                                                            | 允许的跨域引用                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Item**（事实记忆）                                            | `SqliteMemoryItemStore`（storage）                           | `memory_items`、`memory_item_keys`、`memory_item_sources`、提取 cursor/receipt                 | `itemId` + 单调 `version`；写操作 `operationId` 幂等                                                       | `active` / `archived`；`memory.delete` 需 `expectedVersion`，写删除回执并推进删除代次                                                         | `memory.list/get/create/update/delete/settings/preview/metrics/consolidation.*`；工具 `memory_search` | 可被 candidate/reuse/use 以 `itemId` 只读引用；本身不引用经验身份                                           |
| **Task / Observation**                                          | `TaskExperienceStore`（同一 `ExecutionLearningSqliteStore`） | `task_experience_tasks`、`task_experience_observations`                                        | `taskId` + `taskVersion`；`observationId`；`coverage` 标记完整性                                           | 随 task 级联；observation 不单独发布                                                                                                          | `memory.learning.query/detail`（只读投影）                                                            | observation 只引用 `MemoryItemSource` 与 `preparedEventId`                                                  |
| **Candidate**（case / method）                                  | `TaskExperienceStore`（storage）                             | `execution_learning_candidates`、`task_experience_actions`、`execution_learning_items`         | `candidateId` + `contentVersion` + `recordRevision`；审核动作 `operationId` 幂等                           | `active` / `archived`；`state` 为 waiting/ready/working/saved/insufficient/invalidated/discarded/expired；删除只能经 `memory.learning.review` | `memory.learning.query/detail/review/feedback`                                                        | 引用 `observationIds`、`sources`、发布后的 `itemId`、原生证据 `claim/admission`                             |
| **Execution Admission / Candidate / Job / Ticket / NativeFact** | `ExecutionLearningStore`（同一 store，证据子域）             | `execution_learning_admissions/native_facts/candidates/tickets/jobs/tombstones/attempts/items` | `admissionId`、`candidateId`+`revision`、`ticketId`、`jobId`；job 有 lease + fencing token                 | 独立候选管理已停用；随经验 candidate 生命周期失效/丢弃；`failure_key` tombstone 防重复                                                        | 历史只读 `memory.learning.list/inspect`；`discard` 已停用；无写入 RPC                                 | 通过 `execution_learning_items.item_id` FK 引用 Item；不拥有 Item 正文                                      |
| **Reuse**（经验复用）                                           | `TaskExperienceStore`                                        | `task_experience_reuse`                                                                        | `reuseId`；`referenceHash` + `contentVersion`                                                              | 随 candidate/item 版本失效；可 `excluded`                                                                                                     | `memory.learning.detail` 内投影                                                                       | 引用 `candidateId`、`itemId`、`task/run/session`                                                            |
| **Use / Effect / Diagnostic**                                   | `SqliteExperienceLedgerStore`（storage）                     | `experience_uses`、`experience_effects`、`experience_diagnostics`、`experience_feedback`       | `useId` / `effectId`；`managementRevision`、`settingsVersion`、`deletionRevision`；反馈 `operationId` 幂等 | `excluded` / `deleted` 标记跟随 Item/候选版本；本域不保存可独立编辑的正文                                                                     | `memory.experience.query/detail/feedback`                                                             | 引用 `source`（reviewed-reference / execution-validated）、`itemId`+`itemVersion`、candidate 版本、task/run |

## 域边界判定

1. **事实记忆是独立 bounded context**：用户证据、召回、显式编辑与删除语义只属于 Item。
2. **任务经验与执行学习是同一 bounded context 的两个子域**：
   - 同一 storage store、同一 `memory.sqlite` 事务、同一 schema 版本（v20）；
   - 任务经验拥有审核、发布、删除与用户 RPC；执行学习只负责“验收谓词、命令/文件条件、
     原生证据、验证 job”，不拥有独立可发布的 lesson 身份；
   - 临时的 `ExecutionLearningCandidate.claim` 已作为 `TaskExperienceCandidate.nativeEvidence`
     被经验审核消费；独立原生学习入口已停用。
3. **反馈账本是经验上下文的审计子域**：它记录“哪一版经验/证据被送入请求、是否采用、效果如何”，
   不拥有正文，也不得成为第二套经验来源。

推荐的所有权结论是**三个上下文**：事实记忆 / 经验（含执行证据子域与反馈审计子域）。

## 方案 A：保留四域，只建立所有权表

- **做法**：四套契约、四个 store 概念、四组 RPC 全部保留，仅以本 ADR 的矩阵约束引用。
- **数据迁移**：无。
- **删除语义**：各自维护；执行学习继续保留 `execution_learning_candidates` 的独立状态机与
  tombstone；反馈账本继续以 `useId` 独立删除/排除。
- **RPC**：保留 `memory.learning.list/inspect/discard`（历史只读/停用）与
  `memory.experience.*` 并行。
- **约束（必须写入门禁/评审）**：
  1. 任何域不得复制另一域的身份作为自己的主键；
  2. 任何域不得复制 Item 正文作为第二份可编辑来源；
  3. 执行学习不得再新增独立“lesson 发布/管理”RPC；
  4. 新增跨域身份必须更新本矩阵。
- **代价**：四个概念仍并列，读者需要自行判断“执行学习不是可发布经验”；历史 RPC 长期存在。

## 方案 B（推荐）：合并执行学习为任务经验的证据子域

- **做法**：保留表与契约文件（避免无收益的物理迁移），但在所有权、命名与 RPC 上声明：
  任务经验是唯一“审核/发布/删除”入口；执行学习是 `ExperienceEvidence` 子域，
  只提供 admission/ticket/job/native fact 与验收谓词。
- **数据迁移**：**不需要**。当前已是同一 store、同一库、同一 schema；仅做语义与命名收敛。
  不建议把 `execution_learning_*` 表物理改名或并入 `task_experience_*`：会触发 v21 迁移、
  外键重建、receipt 兼容与真实用户库风险，收益仅是表名一致。
- **删除语义**：沿用当前路径——经验删除清 Item、清 `execution_learning_items`、写
  `memory_write_operations` 删除回执；执行证据随 candidate 失效，`failure_key` tombstone
  继续防重复验证。合并后“关闭/删除经验不留下可独立恢复的 lesson”成为结构约束，而不是特例。
- **RPC**：保留 `memory.learning.query/detail/review/feedback` 作为唯一经验面；
  逐步退役 `memory.learning.list/inspect`（历史只读投影）与 `memory.learning.discard`（已停用）；
  `memory.experience.*` 保留为反馈账本查询。不做批量重命名，避免 Desktop/Mobile 破坏。
- **依据（代码证据）**：
  - `ExecutionLearningSqliteStore implements ExecutionLearningStore, TaskExperienceStore`；
  - `SqliteMemoryItemStore.taskExperiences` 是 `executionLearning` 的别名；
  - 经验发布统一写入 `execution_learning_items(source_type='reviewed-reference')`；
  - 直接删除已审核 Item 被拒绝，必须经经验审核；
  - 原生独立学习管理已停用，只剩历史只读投影；
  - 反馈 source 只承认 `reviewed-reference` / `execution-validated`。
- **风险**：若未来执行学习需要独立进程/部署边界（当前无证据），合并会掩盖该需求。
  缓解：保留 `ExecutionLearningStore` 接口作为子域端口，不物理删除模块边界。

## 建议

采用 **方案 B**。它是与当前实现一致的最小语义收敛：不迁移数据、不改公开 RPC 行为，
只消除“执行学习是第四个对等域”的错误前提，并把删除/发布/引用规则固定到经验上下文。
方案 A 也能自洽，但它要求长期维护两套“学习”叙述与历史 RPC，且与已经停用的独立原生学习入口矛盾。

## 待主人确认（已决策）

1. 采用 A 还是 B？→ **采用 B**（2026-12-01，决策 3B）。
2. 若 B：是否在同一后续任务中删除已停用的 `memory.learning.discard` 与历史只读
   `memory.learning.list/inspect`（需 Desktop/Mobile 调用方核对），还是仅标记 `@deprecated`？
3. 反馈账本是否确认作为经验子域（推荐），还是需要独立保留期/审计边界？
4. 经验发布 Item 当前固定为 `kind: "failure"`；是否需要在后续任务中为 general/spreadsheet
   经验引入更准确的 kind 或独立 statement 语义？（本 ADR 不改行为）

在主人确认前：**不合并表、不改 schema、不改 RPC**；新增跨域身份必须先更新本矩阵。

## 后果

- 正面：单一经验入口；删除语义可判定；新 worker 不会把执行证据当已发布经验；
  历史 RPC 有明确退役路径。
- 负面：矩阵需要随实现更新；方案 B 的命名收敛会产生一次跨包机械改动。
- 迁移（决策确认后另立任务）：
  - 方案 B：标注/收敛契约命名；退役停用 RPC；删除对 `taskExperiences` 别名的依赖；
  - 方案 A：为四域保留独立生命周期测试，禁止新增跨域主键复制。
- 验证：`tests/integration/memory/*`（任务经验审核/删除、执行证据、反馈账本）、
  `tests/integration/engineering/execution-learning-resources.test.ts`、
  `tests/integration/engineering/failure-learning.test.ts`；确认后的防回归测试应断言
  “四域表/身份所有者映射”和“经验删除后无独立可恢复 lesson”。

## 原则对照

| 原则         | 影响                                                          |
| ------------ | ------------------------------------------------------------- |
| SSOT         | Item 是正文唯一权威；candidate 是审核唯一权威；反馈不复制正文 |
| Canonical    | 经验发布只走一条 Item 写入路径                                |
| Deep Modules | 执行学习收敛为证据端口，减少对等概念                          |
| Cohesion     | 审核、发布、删除、反馈同属经验上下文                          |
| Locality     | 删除与失效在 `SqliteMemoryItemStore` 同一连接/事务内完成      |
| Deletion     | 删除路径显式、可回执；禁止跨域“悄悄复活”                      |
| Enforceable  | 矩阵 + schema/身份断言可在后续 engineering 测试中固化         |
