# ADR-0012：core 承载无依赖纯原语

- 状态：Accepted
- 日期：2026-11-30
- 相关：[ADR-0002](./0002-layered-package-dependencies.md)、[ADR-0005](./0005-pico-host-composition-root.md)

## 背景

审计发现同一正交原语在多处复制：`isRecord` 73 份、`errorMessage` 36 份、
退避公式 14 处、deadline 在 storage 复制一份（因 `storage` 不能依赖 `runtime`）、
`truncate`/`formatBytes`/`stableStringify` 各有多份。

`core` 是唯一零 workspace 依赖、可被所有层（含移动端/Relay）导入的包。若把原语放进
runtime，storage/remote/mobile 无法使用；若新建共享包，会增加发布/构建/lockfile 边界。

## 决策

1. `core` 可以提供**无依赖纯原语**（无 Node/DOM/第三方 import）：
   - JSON/unknown guards 与转换（`isRecord`、`isJsonValue`、`toJsonValue`）；
   - 稳定序列化（`stableStringify`：递归键排序，用于哈希）；
   - 错误字符串/errno 判断（`errorMessage`、`isNodeCode`）；
   - 数学型策略计算（`computeBackoffDelay({ attempt, baseMs, maxMs, factor, jitterRatio })`，
     只计算延迟，不负责 sleep/取消）；
   - 字符串/显示无关工具（`truncateCodePoints`、`formatBytes`，小数位由调用方决定）；
   - deadline/async 原语（`waitForDelay`、`waitForAbortableDelay`、`scheduleDeadline`、
     `raceWithDeadline`、`raceWithDeadlineReject`；GOV-08 已落地到 `packages/core/src/async.ts`）；
   - 环境变量声明式 schema（`PICO_ENV_SCHEMA`/`parsePicoEnv`，GOV-28）：只声明键、类型、
     默认值与敏感标记，并提供纯解析；不读取 `process.env`、不做 I/O、不推导用户目录；
   - 日志端口（`Logger`/`silentLogger`/`createConsoleLogger`，GOV-29）：只声明结构化
     日志契约与格式化/级别过滤；不引用全局 console、不写 stdout/stderr、不读取环境变量。
2. 原语不得包含：I/O、持久化、产品配置**值**、凭证、UI 文案、Provider SDK、平台路径探测。
   Node 专属能力（`unref` 定时器、fs）留在 runtime/runtime-host。环境变量 schema 是
   契约而非配置值：组合根负责把 `process.env` 传入解析器。
3. 同一语义只允许 core 一份实现；各包删除本地定义。语义不同（如按显示宽度截断）
   必须使用不同名称，不得伪装统一——因此 code point 截断命名 `truncateCodePoints`，
   显示宽度截断保留在各 UI 层。
4. 门禁将上述名字加入 canonical 名单；新增本地定义在 CI 失败。
5. 新增 core 原语必须有边界测试（null/数组/代理对/封顶/抖动/undefined）。

## 后果

- 正面：所有层共享同一实现；storage 不再复制 deadline；外壳不再导入 runtime 工具；
  移动端/Relay 可直接复用。
- 负面：core 公开面略增；必须严格审查避免 core 变成杂物间。
- 迁移：GOV-02 建基座；GOV-05/06/07/08 分别迁移；GOV-27/28/29 使用错误/环境/日志端口。
- 验证：`tests/integration/engineering/core-primitives.test.ts`、canonical 原语门禁、
  `packages/core/package.json` 依赖必须为空。
