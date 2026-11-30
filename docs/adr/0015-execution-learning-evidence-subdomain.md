# ADR-0015：执行学习并入经验证据子域（GOV-34 方案 B 落地）

- 状态：Accepted
- 日期：2026-12-01
- 决策者：仓库主人（决策 3B）
- 相关：[ADR-0014](./0014-memory-experience-domain-ownership.md)（四域所有权与方案 A/B）、
  ADR-0007（独立记忆数据库）、`docs/architecture/task-pool.md`（GOV-34）、
  `docs/architecture/duplication-inventory.md`（D14）

## 背景

ADR-0014 记录了四种身份共享用户级 `memory.sqlite` 的现状与两套收敛方案。主人选择
**方案 B**：保留事实记忆（memory）与经验反馈（feedback）两个独立域，把执行学习
（execution-learning）合并为**任务经验（task-experience）bounded context 的证据子域**。

ADR-0014 的结论是“不迁移数据”：执行学习与任务经验已经是同一 storage store、同一
SQLite 事务、同一 schema 版本，物理表改名只会触发 v21 迁移与用户库风险，收益仅是表名
一致。本 ADR 记录该决策的代码落地结果，而不是再一次评估。

## 决策

1. **经验是唯一审核/发布/删除入口**。执行学习只提供 admission、ticket、job、native fact
   与验收谓词，不拥有独立可发布的 lesson 身份，也不再作为第四个对等域被宿主装配。
2. **物理表与 RPC 行为保持不变**。`execution_learning_*` 与 `task_experience_*` 表名、
   `memory.learning.*` / `memory.experience.*` 的既有契约语义均不改；合并是所有权、命名与
   类型组合的收敛。
3. **schema 版本继续为 v20**。合并只改变 DDL 的声明位置与所有权断言，不执行数据迁移、
   外键重建或表改名，现有 `memory.sqlite` 原样可读。

## 落地结果

### 契约（core）

- `packages/core/src/execution-learning-contracts.ts` 的 `ExecutionLearningStore` 更名为
  `ExperienceEvidenceStore`，明确它是经验上下文的证据端口。
- `packages/core/src/task-experience-contracts.ts` 的 `TaskExperienceStore` 改为
  `extends ExperienceEvidenceStore`，成为宿主唯一装配的经验端口。
- 删除独立对等身份 `ExecutionLearningStore`；证据类型（claim/condition/ticket/job 等）
  继续作为子域数据类型存在。

### schema（storage）

- 删除 `packages/storage/src/sqlite/task-experience-schema.ts`，其 DDL 并入
  `packages/storage/src/sqlite/experience-schema.ts`。
- 同一模块现在声明经验 bounded context 的全部表：`execution_learning_*`（9 张）与
  `task_experience_*`（4 张）；`atomic-memory-schema.ts` 从该唯一所有者导入。
- schema 版本仍为 `20`；`CURRENT_SCHEMA_SQL` 与 v9/v10/v11 升级路径的 SQL 文本未变，
  因此迁移前后数据库形状与数据完全一致。

### host 与存储装配（storage / pico-host）

- `ExecutionLearningSqliteStore` 更名为 `SqliteExperienceStore`，只实现
  `TaskExperienceStore`（其已包含证据端口的方法）。
- `SqliteMemoryItemStore` 删除 `executionLearning` 字段与 `taskExperiences` getter 别名，
  只保留一个 `taskExperiences: SqliteExperienceStore` 生命周期端口。
- 宿主组合根（`task-experience-runtime`、`execution-learning-runtime`、
  `execution-learning-worker`、`experience-feedback-runtime`、`execution-learning-host`、
  `agent-runtime`、`desktop-atomic-memory-service`）统一消费该端口；worker 不再接收
  独立的 `taskExperiences` 选项。

### 调用方

- 存储、宿主、桌面服务与集成/e2e 测试中的 `store.executionLearning.*` 全部迁移到
  `store.taskExperiences.*`（157 处调用点）。
- `tests/integration/engineering/experience-domain-ownership.test.ts` 新增域结构断言。

## 删除清单

| 删除项                                                                    | 原因                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------- |
| `ExecutionLearningStore` 接口                                             | 独立对等域身份；由 `ExperienceEvidenceStore` 取代   |
| `ExecutionLearningSqliteStore` 类                                         | 由 `SqliteExperienceStore` 取代                     |
| `SqliteMemoryItemStore.executionLearning` 字段与 `taskExperiences` getter | 同一 store 的两个入口；保留单一经验端口             |
| `packages/storage/src/sqlite/task-experience-schema.ts`                   | DDL 并入 `experience-schema.ts`，单一 schema 所有者 |
| 宿主 options 中的 `executionLearning` / `taskExperiences` 双重字段        | 组合根只消费一个经验端口                            |

物理表、`memory.*` RPC 与 `MemoryItemSource` 均未删除：它们是经验子域的正常数据面。

## 防回归

`scripts/check-architecture-boundaries.mjs` 新增 `scanExperienceDomainOwnership`（随
`npm run check:architecture` 执行），断言：

- core 证据端口必须名为 `ExperienceEvidenceStore`，且 `TaskExperienceStore extends` 它；
- 不得重新声明 `ExecutionLearningStore` / `ExecutionLearningSqliteStore`；
- storage 只暴露 `SqliteExperienceStore implements TaskExperienceStore`；
- `SqliteMemoryItemStore` 不得出现 `executionLearning` 字段或 `taskExperiences` getter 别名；
- 经验 DDL 只能由 `experience-schema.ts` 声明，且包含全部 13 张表；
- 宿主组合根不得再次出现对等 `executionLearning` 字段。

## 验证基线

- `tests/integration/engineering/experience-domain-ownership.test.ts`：域结构、schema 版本、
  单端口与门禁零违规。
- `tests/integration/memory/execution-learning-*.test.ts`、`task-experience-*.test.ts`、
  `experience-feedback-*.test.ts`、`memory-experience-redesign-*.test.ts`：存储、runtime、
  worker、feedback 路径行为不变。
- `tests/integration/engineering/execution-learning-resources.test.ts`：发布资源路径不变。
- `npm run check:architecture`、`npm run typecheck`。

## 后果

- 正面：经验只有一个宿主端口与一个 schema 所有者；“执行学习是第四域”的错误前提被类型
  与门禁同时排除；删除/发布/失效仍在同一 SQLite 事务内完成。
- 负面：`execution-learning-contracts.ts` 与 `execution-learning-*.ts` 的文件名仍保留
  （core `index.ts` 与桌面资源路径依赖）；它们现在只是经验子域的物理模块名，不再代表对等域。
- 风险：若未来执行学习需要独立进程/部署边界，证据端口仍可单独抽出；当前无该需求证据。
