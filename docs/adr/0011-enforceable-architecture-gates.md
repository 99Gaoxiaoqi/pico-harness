# ADR-0011：可执行架构门禁与活体不变量

- 状态：Accepted
- 日期：2026-11-30
- 相关：`scripts/check-architecture-boundaries.mjs`、`tests/integration/engineering/*`

## 背景

历史审计（`docs/history/architecture/20-architecture-audit-and-governance.md`）指出：
原则只写在文档里时，赶工会绕过。仓库已建立门禁 + 不变量测试，但存在盲区：
自引用 import、apps 层规则、死白名单、生成物 freshness。

## 决策

1. 能机械判定的约束必须在 CI 执行，而不是只写文档：
   - root `src` 只保留进程入口；
   - workspace 包层依赖与声明依赖；
   - 相对 + 同包说明符的值循环；
   - 横切原语唯一性（deadline/backoff/guards）；
   - 手写超时基线只允许平台/传输层；
   - 模型进程入口必须经 managed launcher；
   - 公开导出预算与 consumer 检查。
2. 规则变更必须附带 fixture（正例 + 反例）；禁止只改规则不写测试。
3. 既有债务用 baseline/allowlist 显式记录，每条带 owner 任务 ID 与删除计划；
   白名单条目必须存在（`existsSync`），消失即失败。
4. 语义级耦合（IoC、职责错位）不用 import 门禁假装覆盖，靠 ADR + review；
   但若能用 AST/行为测试稳定表达，优先测试。
5. “活体不变量”测试（断言债务存在）在债务修复时必须变红并删除/反转，
   不允许长期静默通过。
6. 生成物（价格/能力/主题）加 freshness 检查；不以网络默认可用为前提。

## 后果

- 正面：违反成本从“评审发现”变为“CI 失败”；债务可见、可追踪。
- 负面：门禁本身需要维护；误报需 fixture 收敛。
- 迁移：GOV-01 补齐盲区；GOV-05/07/08 扩展 canonical 原语名单；
  GOV-14 增加导出预算；GOV-31 生成物；GOV-33 状态标记。
- 验证：`tests/integration/engineering/{architecture-boundaries,architecture-invariants,
  source-layout-contract,dependency-audit-gate}.test.ts` 与 `.github/workflows/ci.yml`。
