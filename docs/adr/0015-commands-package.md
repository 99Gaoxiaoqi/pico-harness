# ADR-0015：新建 `@pico/commands` 承载 Slash Command 契约与实现

- 状态：Accepted
- 日期：2026-12-01
- 决策者：架构治理 W2（GOV-16，决策 A）
- 相关：`docs/architecture/task-pool.md §GOV-16`、`docs/architecture/dependency-graph.md §4.2`、`docs/adr/0002-layered-package-dependencies.md`

## 背景

Desktop 的值依赖方向是 `apps/desktop → packages/cli`：

- `apps/desktop/src/main/command-service.ts` 从 `@pico/cli/client-commands` 取
  `createClientCommandRegistry`、`processClientInput`，从 `@pico/cli/command-registry`
  取 `CommandRegistry`，从 `@pico/cli/command-availability` 取可用性门；
- Preload、Renderer、shared 从 `@pico/cli/command-contracts` / `command-registry`
  取 `LocalCommandResult`、`SlashArgumentCandidate`、`CommandSuggestion` 等契约；
- 这些实现本身 UI-free，但 `client-commands` 仍值导入
  `cli/tui/commands/automation-commands.js`，把 Desktop 的运行路径拖进 TUI 目录。

结果是两个产品外壳互相依赖：Desktop 必须安装 CLI 的 Ink/React/TUI 依赖才能使用
命令服务，CLI 也继续持有唯一的命令契约。GOV-16 需要决定契约与实现归属。

## 决策

采用方案 A：新建 `@pico/commands` 包。

1. `packages/commands` 承载 Slash Command 契约与 UI-free 实现：
   `command-contracts`、`command-availability`、`command-registry`、
   `command-helpers`、`builtin-commands`、`process-user-input`、`client-commands`、
   `rpc-command-runtime`、`model/settings/session/workspace/resources/automation/
   hook-management` 命令、`memory-undo-token`、`rewind-snapshots`、
   `rewind-presentation`，以及从 TUI 抽取的 `automation-services`、
   `automation-credential-proposal` 与 `pending-send` 契约类型。
2. 包依赖限定为 `@pico/core`、`@pico/protocol`、`@pico/runtime`、`@pico/pico-host`；
   不得依赖 CLI、Desktop 或任何 UI 框架。门禁新增 `commands` 层。
3. `@pico/cli` 从 `@pico/commands` 导入并删除重复的 command 子路径入口；
   TUI 只从 `@pico/commands` 取契约，不再保留 `tui/client-commands`、
   `tui/automation-credential-proposal` 等转发壳。
4. `apps/desktop` 的 main/preload/renderer/shared 全部改依赖 `@pico/commands`，
   manifest 删除 `@pico/cli`。`check-architecture` 的 apps 层规则禁止 Desktop
   三个运行面导入 `@pico/cli`，GOV-16 例外条目删除，不允许包级通配回退。
5. 不把命令执行实现放进 `protocol`：`protocol` 保持无执行依赖的 wire 契约，
   避免为实现面扩大 wire 包的依赖与发布边界。

## 后果

- 正面：`desktop → commands ← cli` 成为唯一方向；Desktop 不再为命令服务携带
  TUI/Ink 依赖；命令契约与实现的单一属主明确；apps 层门禁可在旧路径回归时失败。
- 负面：新增 workspace 包，`package-lock.json`、根 `bundleDependencies`、
  `build:packages` 顺序和 Desktop Forge 构建链都需要同步；根发行包必须打包
  `@pico/commands`。
- 迁移：CLI 的 `./command-*`、`./client-commands`、`./rewind-*`、`./memory-undo-token`
  等子路径 export 删除；调用方（含集成测试）改用 `@pico/commands/*`。
- 验证：`npm run check:architecture`、root/desktop typecheck、`npm run lint`，
  以及 `tui-client-commands`、`cli-entry-dispatch`、`tui-client-command-host`、
  `desktop-preload-bridge`、`desktop-page-composition`、
  `desktop-navigation-contract` 集成测试。

## 原则对照

- Dependency direction：外壳之间不再互相依赖，共享契约下沉到中立包。
- Single owner：命令契约与 UI-free 实现只有一个属主。
- Enforceable：apps 层禁止规则与 `commands` 依赖白名单由架构门禁执行。
- Deletion：CLI 重复入口、TUI 转发壳、GOV-16 边界例外同时删除。
