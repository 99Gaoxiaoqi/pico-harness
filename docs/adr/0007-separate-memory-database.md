# ADR-0007：长期记忆独立库，事实/经验/原始事件分层

- 状态：Accepted
- 日期：2026-11-30
- 相关：`docs/architecture/2026-10-16-memory-remediation.md`、[ADR-0004](./0004-runtime-event-canonical-log.md)

## 背景

长期记忆（用户事实、任务经验、执行验证、反馈账本）与工作区会话事实的生命周期不同：
删除会话不应自动删除已提交记忆；记忆也不应与 RuntimeEvent 共享事务。历史实现曾把
Proposal/Evidence 混入事件账本，导致删除/回滚语义纠缠。

## 决策

1. 工作区 `pico.sqlite` 保存原始消息/工具/Run/checkpoint/会话设置等事实；
   用户级 `$PICO_HOME/memory.sqlite` 保存长期记忆与经验。
2. `memory.sqlite` 由 storage 单一所有者维护 schema/迁移（当前 v20）；
   不得手动改 `user_version`。
3. 身份分层：事实 Item、任务经验 candidate/observation、执行学习 lesson、反馈 use/effect；
   任何一层不得伪装成另一层 ID。
4. 删除会话不删除已提交记忆；删除记忆清除正文与关联记录并推进删除代次；
   旧任务不得复活已删除内容。
5. 自动提取只接受可证明的无损重复归档；敏感内容按准入 quarantine/拒绝；
   不引入向量库/语义检索。
6. 跨两个数据库不承诺“恰好一次”；用稳定操作身份、租约、幂等提交防重复。

## 后果

- 正面：生命周期解耦；删除/回滚安全；索引与预算独立。
- 负面：跨库一致性复杂；四域所有权需要 GOV-34 决策。
- 迁移：GOV-34 建所有权矩阵；GOV-11 只统一 JSON 配置，不碰 SQLite schema。
- 验证：`tests/integration/memory/*`（提取/召回/恢复/删除/PII）、
  `storage/{current-schema-baseline,atomic-memory-schema}`、e2e memory remediation。
