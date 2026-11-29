# ADR-0010：Runtime 基类 + pico-host 产品适配器

- 状态：Accepted
- 日期：2026-11-30
- 相关：[ADR-0005](./0005-pico-host-composition-root.md)

## 背景

`runtime` 需要保持 Provider/产品无关，但具体产品需要注入 catalog pricing、logger、
Host Registry、产品默认值、Session 构造。简单地在每个调用点重复注入会把产品细节扩散；
完全把策略塞进 runtime 又会让内核依赖产品。

## 决策

1. 对确有产品注入需求的能力，`pico-host` 提供薄适配器：继承/包装 Runtime 实现，
   只注入产品默认值（如 `CostTracker` 注入 `catalogPricing`/`logger`）或修正类型绑定
   （如 `AgentEngine` 注入产品 `Registry` 与 `RuntimePort`）。
2. 适配器必须满足：
   - 只做注入/类型绑定，不复制业务逻辑；
   - 不改变 Runtime 公开语义（参数、事件、错误）；
   - 在组合根或宿主边界构造，不成为新的全局单例；
   - 有独立存在理由（Deletion Test：删除后注入复杂度会扩散到多个调用方）。
3. 纯类型别名适配器（例如 `session-fork-runtime-port.ts`）允许保留，但必须只做类型绑定，
   不得添加运行时行为。
4. 不满足上述条件的转发层应删除，而不是继续堆叠。

## 后果

- 正面：产品默认集中；Runtime 保持可复用；调用方接口简单。
- 负面：pico-host 出现多组 `RuntimeX`/`X` 同名类，公开面膨胀；需要 ADR/评审区分
  “有理由的适配器”与“无价值转发”。
- 迁移：GOV-14 裁无消费者入口；GOV-15 删除 `@deprecated` 适配器；
  保留 `cost-tracker`、`owner-lease` 等有注入行为的适配器。
- 验证：各适配器对应域测试；`pico-host` 内消费者盘点（见 task pool GOV-14）。
