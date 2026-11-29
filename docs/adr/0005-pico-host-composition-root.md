# ADR-0005：pico-host 是唯一产品组合根，runtime 与 Provider 无关

- 状态：Accepted
- 日期：2026-11-30
- 相关：[ADR-0002](./0002-layered-package-dependencies.md)、[ADR-0010](./0010-runtime-base-product-adapters.md)

## 背景

`runtime` 需要 Provider、工具、审批、MCP、Hook、沙箱、路径与凭证，但这些是产品/宿主决策。
若放进 runtime，内核将依赖具体 SDK 与用户环境，无法被 TUI/Desktop/测试复用。

## 决策

1. `pico-host` 是产品级 composition root：daemon 生命周期、Workspace/Desktop runtime service、
   Provider/ModelRouter、ToolRegistry、Approval、Hooks、MCP、配置/凭证、沙箱、原生适配。
2. `runtime` 只接受明确注入的端口：Store、Provider、Registry、Reporter、RuntimePort、
   HookService、workDir、picoHome、模型快照；不在调用链深处重新猜测 Home/凭证/工具环境。
3. Provider SDK、凭证、产品路径、MCP 配置不得泄漏进 `runtime`/`core`。
4. daemon、headless、cron、graph operator 等入口复用同一套装配与 Runtime，不复制执行链。
5. `pico-host` 内的 `Runtime*` 基类 + 产品适配器是允许的绑定方式（见 ADR-0010），
   但共享执行语义仍由 runtime 定义。

## 后果

- 正面：内核可测试/可替换；产品配置集中；多入口一致。
- 负面：`pico-host` 承载大量产品/桌面服务（313 文件、126k 行），公开面膨胀；
  需要 ADR/门禁控制内部边界。
- 迁移：GOV-25/26 拆宿主 god 服务；GOV-14 裁公开面；GOV-34 处理记忆/经验域。
- 验证：`runtime/runtime-assembly`、`runtime/production-host-*`、`desktop/desktop-main-bundle-startup`。
