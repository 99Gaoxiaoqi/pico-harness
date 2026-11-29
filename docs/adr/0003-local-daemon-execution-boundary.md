# ADR-0003：本机 daemon 是唯一执行边界，客户端经 LocalRuntimeClient

- 状态：Accepted（含待确认例外）
- 日期：2026-11-30
- 相关：[ADR-0005](./0005-pico-host-composition-root.md)、[ADR-0008](./0008-desktop-process-isolation.md)

## 背景

TUI 与 Desktop 都需要同一套 Agent 执行语义。历史实现曾在 TUI 内装配引擎，后已删除
（`architecture-invariants.test.ts` D14 锁定）。当前：

```text
TUI/CLI ─ LocalRuntimeClient ─┐
Desktop Renderer → Preload → Main ─ LocalRuntimeClient ─┤
                                                        ▼
                                             current-user local daemon
                                                        ▼
                                             pico-host → runtime
```

daemon 只提供当前用户本机 IPC，不开放网络；远程连接由 `remote-gateway` 单独承载。

## 决策

1. Agent 执行、Session 所有权、工具/审批/Hook/沙箱只在 daemon 进程；外壳不装配引擎。
2. 连接、重连、重生状态机唯一在 `LocalRuntimeClient`；外壳只展示推送相位。
3. 外壳经类型化协议（`@pico/protocol`）调用；Desktop 再经 Preload allowlist。
4. 允许的例外必须满足：无状态、纯函数、无 I/O、无产品配置/凭证，并写入门禁 allowlist。
   当前事实上的例外：CLI 导入 host 纯投影/类型、`FileIndex` 本地只读索引。
5. 例外是否保留由 [GOV-17](../architecture/task-pool.md) 决策；未决策前不得扩大。

## 后果

- 正面：执行语义单点；崩溃恢复/并发/权限只在一个进程实现；外壳可独立替换。
- 负面：CLI 为本地补全/展示仍需部分 host 代码，形成“瘦客户端”叙述与事实的差距。
- 迁移：GOV-17 做分类 allowlist；GOV-25/26 拆 daemon 服务时保持方法边界。
- 验证：D14、`runtime-client-kernel`、`runtime-client-replay`、`desktop-live-subscription`。
