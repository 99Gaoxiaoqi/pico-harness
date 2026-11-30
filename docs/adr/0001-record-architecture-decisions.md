# ADR-0001：记录架构决策

- 状态：Accepted
- 日期：2026-11-30
- 决策者：架构审计（本次）
- 相关：`docs/decisions/`（历史/功能决策）、`docs/architecture/task-pool.md`

## 背景

仓库已有 `docs/decisions/NN-decision-*.md` 的功能/迁移决策与 `docs/architecture/` 的机制说明，
但没有统一的“架构决策记录”入口：跨层依赖、状态所有权、边界例外常散落在注释、测试和
PR 描述里。结果是同一约束被不同文档重复解释，冲突时无法判断哪条仍然有效。

## 决策

1. 新增 `docs/adr/`，使用四位编号 `NNNN-kebab-title.md`；ADR 一旦 Accepted 不重写，
   只通过新 ADR 标记 `Supersedes` / `Superseded by`。
2. 每条 ADR 必须包含：
   - **背景**：为什么现在需要决策，列出代码/测试证据；
   - **决策**：一条可执行的规则（不是愿望）；
   - **后果**：正面、负面、需要迁移的调用方、如何验证；
   - **原则对照**：SSOT / Canonical / Deep Modules / Cohesion / Locality / Deletion /
     Enforceable 中的哪些被强化或影响；
   - **状态**：Proposed / Accepted / Superseded / Deprecated。
3. 触发条件（满足任一即需要 ADR）：
   - 新增/改变包间依赖方向或公开入口；
   - 新增持久化、状态机、进程级共享状态；
   - 新增跨层类型/错误码/配置格式；
   - 引入边界例外（如外壳直接使用内层模块）；
   - 删除/替换既有 canonical 实现。
4. 不要求每个 PR 都写 ADR；小型 bugfix、纯 UI 调整、命名清理不需要。
5. `docs/decisions/` 保留为历史/功能决策档案；新的**架构**决策写入 `docs/adr/`。
   功能决策仍可在 `docs/decisions/`，但涉及上述触发条件时必须引用对应 ADR。
6. PR/评审检查项（轻量）：
   - 本次改动是否新增了跨层边？若是，ADR 编号：\_\_
   - 是否新增进程内可变状态？分类（`@process-local-cache` / `@process-local-lock` /
     `@durable-authority`）：\_\_；重建来源：\_\_
   - 是否新增第二套实现？删除计划：\_\_

## 初始 ADR 索引

| ADR                                                  | 决策                                        | 状态               |
| ---------------------------------------------------- | ------------------------------------------- | ------------------ |
| [0002](./0002-layered-package-dependencies.md)       | 包分层与依赖方向                            | Accepted           |
| [0003](./0003-local-daemon-execution-boundary.md)    | 本机 daemon 是唯一执行边界                  | Accepted           |
| [0004](./0004-runtime-event-canonical-log.md)        | RuntimeEvent 是唯一语义日志                 | Accepted           |
| [0005](./0005-pico-host-composition-root.md)         | pico-host 是唯一产品组合根                  | Accepted           |
| [0006](./0006-tool-safety-chain.md)                  | 工具安全链与 T1/T2                          | Accepted           |
| [0007](./0007-separate-memory-database.md)           | 长期记忆独立库与事实/经验分层               | Accepted           |
| [0008](./0008-desktop-process-isolation.md)          | Desktop 进程隔离与 Preload allowlist        | Accepted           |
| [0009](./0009-remote-protocol-allowlists.md)         | Remote 显式 allowlist 与 Relay 拆分         | Accepted           |
| [0010](./0010-runtime-base-product-adapters.md)      | Runtime 基类 + pico-host 产品适配器         | Accepted           |
| [0011](./0011-enforceable-architecture-gates.md)     | 可执行架构门禁与活体不变量                  | Accepted           |
| [0012](./0012-core-pure-primitives.md)               | core 承载无依赖纯原语                       | Accepted           |
| [0013](./0013-process-local-state-classification.md) | 进程级共享状态分类与标记                    | Accepted           |
| [0014](./0014-memory-experience-domain-ownership.md) | 记忆/经验四域所有权（执行学习并为证据子域） | Proposed（待确认） |

## 后果

- 正面：架构约束有唯一入口；任务池/代码评审可引用 ADR 编号；历史决策可追溯。
- 负面：增加少量文档工作；ADR 必须随代码更新，否则成为新的漂移源。
- 验证：ADR 中的“验证”段落必须指向可运行测试或门禁；无验证的决策标记 Proposed 而非
  Accepted。
