# ADR-0016：CLI 保持瘦客户端，host 能力一律经 RPC 或共享只读层

- 状态：Accepted
- 日期：2026-12-01
- 决策：GOV-17 方案 A（瘦客户端）
- 相关：[ADR-0003](./0003-local-daemon-execution-boundary.md)、[ADR-0008](./0008-desktop-process-isolation.md)、[ADR-0011](./0011-enforceable-architecture-gates.md)、[ADR-0013](./0013-process-local-state-classification.md)

## 背景

`ARCHITECTURE.md §2.1` 声明 TUI 经 `LocalRuntimeClient` 调用本机 daemon，但
`packages/cli/src` 实际有 41 条 `@pico/pico-host/*` 导入：投影函数、路径组合、
会话目录读取、工作区信任、项目配置、`FileIndex`、审批管理器等。D14 只拦截
引擎装配面，无法区分“类型契约 / 纯函数 / 只读数据 / 有状态服务 / 连接入口”，
叙述与事实长期分叉。

GOV-17 给出两个选项：

- **A（本 ADR）**：CLI 严格瘦客户端。host 能力经 RPC、纯协议或迁到客户端/共享只读包。
- B：允许 CLI 直用 host 无状态纯函数并维护 allowlist。

选择 A 的理由：把“客户端可以做什么”收敛为一个可机械判定的边界，避免下一位
开发者以“只是纯函数”为由继续扩大 host 依赖；已有多数调用本来就是客户端投影
或共享读模型，迁层成本可控；与 ADR-0003（daemon 唯一执行边界）和 ADR-0013
（进程本地状态归属）一致。

## 决策

### 1. 分类允许面（CLI → pico-host）

分类只允许四类；当前只有 `connection` 与 `types` 有实际条目：

| 类别         | 语义                                       | CLI 当前条目                                                                       |
| ------------ | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `connection` | 唯一本机连接入口（连接/重连/重生状态机）   | `@pico/pico-host/local-runtime-client`                                             |
| `types`      | `import type` 只读 wire 契约，运行时不加载 | `ask-user-tool`、`file-history`、`file-history-runtime`、`global-approval-manager` |
| `pure`       | 无状态纯函数（迁移后为空）                 | —                                                                                  |
| `service`    | 有状态/有 I/O 的 host 服务，**禁止**       | —                                                                                  |

allowlist 为精确说明符、无通配，登记在
`scripts/check-architecture-boundaries.mjs` 的 `CLI_HOST_IMPORT_ALLOWLIST`；
D14 在 `architecture-invariants.test.ts` 校验类别语义（`types` 必须 `import type`、
禁止 re-export/动态导入、条目不可腐化）。

### 2. 迁移落点

| 能力                                                                                                                                                     | 迁移前                                             | 迁移后                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| transcript 投影与事件状态机（`projectTranscriptEvents`、`projectTranscriptEntriesForRendering`、`TranscriptEventStore`、工具结果 hydration、持久化策略） | `pico-host`                                        | `@pico/transcript-replica`（客户端副本包本职；daemon 复用同一纯投影）                                           |
| `FileIndex`（`@` 补全的本地只读扫描）                                                                                                                    | `pico-host`（且 host `SessionRuntime` 已无消费者） | `packages/cli/src/file-index.ts`，显式标注为客户端只读索引                                                      |
| 设备本地路径组合（`resolvePicoPaths`/`resolvePicoHome`/`workspaceIdForPath`）                                                                            | `pico-host`                                        | `@pico/storage/pico-paths`（与 `workspace-path`/信任库同层）                                                    |
| CLI 启动会话目录读取与选择（`resolveCliSession`、catalog 查询）                                                                                          | `pico-host` + CLI re-export                        | `@pico/storage/session-resolver`（共享只读读模型）                                                              |
| 工作区信任门                                                                                                                                             | `pico-host/workspace-trust`                        | 决策语义在 `@pico/storage/workspace-trust-store`；披露文案在 `@pico/core` 契约；host 仅保留 daemon 默认目录适配 |
| 项目配置 keybindings                                                                                                                                     | CLI 直读 `.pico/config.json`                       | `config.get` RPC + Core 纯解析                                                                                  |
| 普通工具审批                                                                                                                                             | CLI 直用进程内 `globalApprovalManager`             | 只经 `approval.respond` RPC（客户端删除 in-process 回退）                                                       |

### 3. 删除项

- CLI `session-resolver.ts` 的 host re-export；
- host 仅为 CLI 存在的导出：`./file-index`、`./pico-paths`、`./session-resolver`、
  `./transcript-event-store`、`./transcript-tool-result-hydration`、`./transcript-durability`
  及对应 index re-export；
- CLI 进程内审批回退与 `globalApprovalManager` 值导入；
- `SessionRuntime.fileIndex`（host 无消费者）与 `FileIndex` 在 host 的实现。

## 后果

- 正面：CLI 运行时只触及 `protocol` / `core` / `transcript-replica` / `storage`
  只读层与 `LocalRuntimeClient`；服务类只能在 daemon；门禁与叙述一致。
- 负面：路径/会话目录/信任库下沉 `storage`，storage 的公开面略增；`transcript-replica`
  变成 daemon 也复用的纯投影包。两者都以“无产品装配、无生命周期”为边界。
- 移动端约束：投影/事件状态机依赖 Core 运行期校验器（含 Node 内建），因此
  `transcript-replica` 根入口只导出浏览器安全的 `TranscriptReplica`；投影模块经
  `./transcript-event-store`、`./transcript-tool-result-hydration`、`./transcript-durability`
  子路径供 daemon/CLI 使用，移动端 bundle 图不触达 Core 运行期代码。
- 风险：CLI 启动仍需本地读取共享会话目录（`--resume/--continue/--fork`），这是
  共享只读层而非 host 服务；若未来 daemon 提供等价 RPC，可再迁。
- 验证：`tests/integration/tui/*`、`tests/integration/desktop/desktop-conversation-surface.test.ts`、
  `tests/integration/engineering/architecture-invariants.test.ts`（D14）、
  `node scripts/check-architecture-boundaries.mjs`、`npm run typecheck`。
