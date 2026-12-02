# ADR-0013：进程级共享状态分类与标记

- 状态：Accepted
- 日期：2026-11-30
- 决策者：架构治理 W1（GOV-33）
- 相关：`docs/architecture/dependency-graph.md §5`、`docs/adr/0001-record-architecture-decisions.md`

## 背景

`dependency-graph.md §5` 列出 17 处模块级可变状态（Map/Set 缓存、锁、单例注册表），
但代码中没有统一的分类标记，评审必须逐处推断“丢失后能否重建、谁是事实权威”。
两个具体风险：

- `pico-host/config/session-settings.ts` 的 `settingsBySession` 与 durable
  `runtime_state.settings` 的关系只在实现里隐含，无法从类型/注释判断谁权威；
- `pico-host/client-capability-grants.ts` 的全局单例没有所有权说明，看起来像第二个授权权威。

## 决策

1. 模块级可变 `Map`/`Set`/`WeakMap`/`WeakSet` 必须在声明处标注以下标记之一：
   - `@process-local-cache`：可丢失；注释给出重建来源/路径。
   - `@process-local-lock`：只做进程内串行化/所有权栅栏，不承载业务事实。
   - `@durable-authority`：进程内视图，事实权威在持久化存储或租约中。
2. `settingsBySession` 保留为 durable 派生缓存，不删除：
   - 事实权威是 `SessionRuntimePersistence` 的 `runtime_state.settings`；
   - 每次设置变更经 `persistSessionSettings` 同步 `updateRuntimeState`；
   - 进程重启后 `getOrCreateSessionSettings` 从 runtime snapshot 重建；
   - `tools` 等纯运行时状态不进入持久化快照，属于缓存视图。
3. `globalDurableClientCapabilityGrants` 保持全进程单例：
   - 事实权威是 workspace 下 `client-capabilities/<session>.json`；
   - agent-runtime 授予的能力必须被 desktop-runtime-service 的撤销看到，因此共享同一实例；
   - 测试可构造 `DurableClientCapabilityGrants` 注入独立实例，无需重置全局单例；
   - 删除重复别名 `globalClientCapabilityGrants`，调用方统一用带 `Durable` 语义的名字。
4. `tests/integration/engineering/process-local-state.test.ts` 扫描 `src/`、`packages/*/src`、
   `apps/*/src` 的模块级可变集合声明；无标记即失败。豁免条目必须在测试白名单逐条登记，
   白名单条目失效（不再对应声明）同样失败。

## 后果

- 正面：进程级状态的所有权与重建路径可静态检查；新增状态无法无标记混入。
- 负面：新增合法缓存需多一行注释；测试扫描是文本级，无法理解动态生成的模块状态。
- 迁移：`globalClientCapabilityGrants` 别名已删除，调用方改用
  `globalDurableClientCapabilityGrants`；既有 17 处状态均已标注。
- 验证：`node scripts/run-integration-tests.mjs engineering/process-local-state`；
  `tests/integration/runtime/session-settings-cache-consistency.test.ts` 验证 durable 与缓存一致。

## 原则对照

- Deep Modules：状态分类与重建路径在声明处显式。
- Locality：标记靠近声明，评审无需跨文档推断。
- Deletion：删除无所有权的别名与重复缓存。
- Enforceable：静态门禁 + 一致性集成测试。
