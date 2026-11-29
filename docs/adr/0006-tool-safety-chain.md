# ADR-0006：工具调用必须经过安全链与 T1/T2 提交

- 状态：Accepted
- 日期：2026-11-30
- 相关：`docs/decisions/30-decision-tool-runtime.md`、`docs/architecture/02-tools.md`

## 背景

模型只能请求工具，不能直接操作系统。工具执行涉及权限、工作区信任、人类审批、
Hardline、Plan/Hook、沙箱、资源冲突与恢复；任何一层绕过都会造成不可审计副作用。

## 决策

1. 调用顺序固定：
   `Registry → Permission → Workspace Trust → Approval → Hardline → Plan/Hook →
   Sandbox/RuntimeHost → ToolScheduler → 执行 → Tool Result`。
2. T1（最终参数审计）必须在副作用前持久化；T2（结果）必须在下次推理前提交；
   T1/T2 存储错误不得转换为普通工具错误。
3. ToolScheduler 依据工具声明的读写资源构建冲突图；动态 Bash 使用保守边界；
   `exclusive_step` 工具按到达顺序准入。
4. 工具结果入口上限 1 MiB：限内 inline，超限写入合成错误并要求模型用更窄命令重取。
5. 恢复模式（replay_safe/idempotent/reconcile/reattach/outcome_unknown/never_auto_retry）
   不直接授权重放；只有工具显式注册稳定 key 与证据探针后，宿主才能核查并结案。
6. 模型不可调用的宿主恢复入口不得暴露为工具。

## 后果

- 正面：可审计、可恢复、权限与沙箱单点；并发安全。
- 负面：工具实现必须声明资源/恢复模式；测试面广。
- 迁移：GOV-25 拆 daemon 工具/RPC 服务时不得改变顺序；GOV-27 错误分类需保留
  T1/T2 失败关闭语义。
- 验证：`tests/integration/tools/{tool-commit-boundary,tool-dispatch-order-guard,
  tool-recovery-parity,exclusive-tool-step}.test.ts`、`tests/integration/safety/*`。
