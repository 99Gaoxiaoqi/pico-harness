# ADR-0004：RuntimeEvent 是唯一语义日志，其他状态是可重建投影

- 状态：Accepted
- 日期：2026-11-30
- 相关：`docs/architecture/2026-10-16-memory-remediation.md`、`docs/decisions/24`

## 背景

会话、消息、工具调用、审批、压缩、Plan、Run 终态与 transcript 都需要持久化。
历史实现存在 JSONL、内存 Session、客户端副本等多套状态；SQLite 迁移后已收敛为
`SqliteRuntimeEventStore` 的 append-only 事件账本。

## 决策

1. workspace `pico.sqlite` 的 RuntimeEvent 是 Session/Agent 叙事的唯一 canonical semantic log。
2. Session 内存状态、Transcript、Desktop ViewModel、客户端 Timeline、手机副本均为可重建投影。
3. `appendBatch` 是事件账本唯一写原语；`appendSessionState`/`appendTranscriptEvent`/
   `appendPlanOperation` 只作为其包装。
4. 压缩/上下文预算只改变读取视图，追加 checkpoint，不改写或删除历史事件。
5. 客户端副本（`TranscriptReplica`）只消费协议帧，不拥有会话事实；断线不推断任务取消。
6. 第二套会话历史、事件级 GC、投影直接写事实账本均禁止。

## 后果

- 正面：恢复/回放/审计一致；客户端可重连重建；压缩可逆。
- 负面：读侧投影成本与投影版本兼容需要维护；大工具结果需入口上限（1 MiB）。
- 迁移：GOV-13 统一 Transcript 类型；GOV-17 把纯投影从 host 迁到客户端复图层。
- 验证：`tests/integration/engineering/architecture-invariants.test.ts`、
  `storage/{sqlite-runtime-event-store,transcript-history-recovery}.test.ts`、
  `runtime/durable-transcript-state.test.ts`。
