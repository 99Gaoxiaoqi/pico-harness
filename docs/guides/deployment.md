# TUI 启动与运行

pico-harness 的本地 Agent Runtime 同时支持 TUI 与 Desktop。`pico` → TUI 仍是已安装命令的公开启动方式；Desktop 当前从仓库开发脚本启动。

REST/WebSocket、ACP、飞书和 one-shot CLI 外壳曾在历史阶段完成，后已退役。TUI 与 Desktop
都通过 `LocalRuntimeClient` 使用本机 daemon；`executeAgentRuntime` 是 daemon 内部入口，不构成
公开 headless API。持久 Cron 通过 TUI 创建并由当前 OS 用户的 daemon 执行。Docker 部署、
公开 Plugin 安装/市场 UI 和任意代码插件仍不在当前支持范围；已安装且明确受信的资源型
Plugin 会通过 host-private snapshot 供内部 Runtime 使用。

## 本地开发启动

```bash
npm run dev

# Desktop 开发版
npm run desktop:dev
```

指定工作区与模型时，仍从仓库根目录启动，以复用 workspace 包构建和正式预加载入口：

```bash
npm run dev -- --dir /path/to/your-project --model my-provider/my-model
```

## 已安装命令启动

需要在其他目录直接使用 `pico` 时，先在仓库根目录构建并链接：

```bash
npm run build
npm link
```

随后切换到目标项目：

```bash
cd /path/to/your-project
pico
```

启动时的当前目录就是 Pico 的项目根目录。工具读写、Bash、`@` 文件引用、`AGENTS.md`、`.pico/commands`、`.claude/commands` 都相对该目录解析。

文件历史也在 TUI 内操作：使用 `/snapshots` 列出快照，使用 `/rewind` 执行 code / conversation / both 回滚。

Windows 默认使用 PowerShell 7，不可用时回退 Windows PowerShell 5.1；内网包启动方式见[内网使用说明](../../内网使用说明.txt)。

## 共享配置与凭证

TUI 和 Desktop 从同一个 `PICO_HOME`（默认 `~/.pico`）读取设备级配置。`config.json` 保存 Provider、默认路由，以及可选的明文 `apiKey`；目录和文件会分别收紧到 0700/0600。也可以让用户 Provider 通过 `apiKeyEnv` 或可用的系统凭证后端解析密钥。Desktop 的 Provider 页和 TUI `/provider` 命令修改的是同一份配置。

`PICO_HOME` 也参与本地 daemon endpoint 命名；两个不同的 `PICO_HOME` 不会误连到对方的
Runtime。模型 Provider 与默认路由只来自用户级 `config.json`；工作区 `.pico/config.json`
中的旧 `model` / `providers` 字段会被明确拒绝。MCP 合并 `$PICO_HOME/mcp.json` 与受信工作区 `.pico/mcp.json`，项目同名定义
优先。

每个 workspace 的 Session、TaskRun、控制面和跨域 operation 写入：

```text
$PICO_HOME/workspaces/<workspace-id>/pico.sqlite
```

原子长期记忆另存用户级 `$PICO_HOME/memory.sqlite`，含 global/各 workspace 的 Item 与
工作区开关，使用独立事务。workspace `pico.sqlite` 中的旧 memory 表仅参与 schema 兼容
校验；当前 Runtime 不读取、不导入，也不双写旧记忆数据。旧库不会被自动删除，新记忆库
不可用时也不会回退到旧提案系统。

备份需同时覆盖用户记忆库和工作区库；运行中的 SQLite 应用一致快照方式备份，不能漏掉 WAL。
遗忘只清理新记忆库的当前内容，不删除原始对话、旧库或备份。详情见
[原子长期记忆](../architecture/14-workspace-memory.md)。

两类数据库均使用 Node 内置 `node:sqlite`、WAL 和 `synchronous=FULL`；工作区库的
`workspace_storage_binding` 保存稳定 `storageRootId` 与当前物理目录身份。存储根被复制、替换或移动后会 fail-closed，只有
显式 adopt 流程可以更新绑定，普通启动不会静默接管。

Desktop 打开或添加项目时会先只读检查存储绑定；发生身份变化时，提供“修复工作区 / 暂不修复”的原生确认。
修复由 daemon 执行，仅更新物理绑定与修复时间，保留 `storageRootId` 和业务数据；确认期间目录、数据库、绑定或 Schema 变化，以及后台仍持有该库连接时均拒绝修复。此入口不迁移旧布局或 Schema，也不处理用户级 Runtime Host marker。

显式 recoverable 任务的执行权由 SQLite task-runs scope 中的 execution lease 决定。恢复器
必须重新证明 adapter 版本、不可变输入、workspace identity、RuntimeEvent 边界和副作用状态；
不能证明时写入稳定 park reason，不自动重放不确定副作用。`run.started` 只表示准入，不单独
证明 worker 已启动；既有闭包、provider stream、PTY 和普通子进程仍属于 `host_bound`。

旧 JSONL 纪元的 `.storage/`、`sessions/`、`task-runs/`、`control/` 与非空 `runtime/` 都是
不兼容布局标记。产品路径不会自动导入、复制或删除它们；需要保留旧数据时应先执行明确的迁移
或人工备份。旧 workspace 子目录中的 split-era `runtime.sqlite` / `memory.sqlite` 同样不是
当前事实源；这不包括当前使用的用户级 `$PICO_HOME/memory.sqlite`。

运行中的 Run 固定使用启动时的配置快照，不会中途热换模型或凭证。daemon 在后续 Run
装配时读取新配置，并通过 Runtime 事件通知客户端刷新；Desktop 在窗口重新聚焦时还会补一次
状态读取。损坏配置或 revision 冲突都会 fail-closed。

## 环境变量迁移

环境变量的唯一权威是 `packages/core/src/env.ts` 的 `PICO_ENV_SCHEMA`；未声明的键不会
被业务代码读取（`tests/integration/engineering/env-schema-contract.test.ts` 门禁）。

裸 `LLM_*` 不再自动生成模型路由。它们只能作为 `/provider import-env <id>` 的一次性迁移输入，或在用户 Provider 已显式声明 `apiKeyEnv` 时提供凭证：

| 变量                           | 说明                                  |
| ------------------------------ | ------------------------------------- |
| `LLM_BASE_URL`                 | `/provider import-env` 的端点输入     |
| `LLM_API_KEY` / `LLM_API_KEYS` | 导入输入或 `apiKeyEnv` 指向的凭证     |
| `LLM_MODEL`                    | `/provider import-env` 的默认模型输入 |

可选：

| 变量                    | 说明                                    |
| ----------------------- | --------------------------------------- |
| `SEARCH_API_BASE`       | 搜索服务端点                            |
| `SEARCH_API_KEY`        | 搜索服务凭证                            |
| `PICO_SHELL_PATH`       | 覆盖宿主 Shell；支持 Bash 或 PowerShell |
| `PICO_HOME`             | 覆盖共享配置与 Runtime 数据根目录       |
| `PICO_PERSISTENCE`      | `0` 关闭 Runtime 事件持久化             |
| `PICO_FILE_HISTORY_DIR` | 覆盖文件历史目录                        |
| `PICO_RELAY_HOME`       | relay 状态根                            |
| `PICO_TRACE`            | `1` / `true` / `on`：导出 trace JSON    |
| `CODEX_HOME`            | Codex 会话目录（外部会话导入）          |
| `CLAUDE_CONFIG_DIR`     | Claude Code 配置目录（外部会话导入）    |
| `OPENCODE_DB_PATH`      | OpenCode 会话数据库（外部会话导入）     |
| `LOG_LEVEL`             | `debug` / `info` / `warn` / `error`     |
| `TUI_DEBUG`             | 任意非空值开启 TUI 诊断日志             |

## 验证

默认门禁全部是本地确定性检查，不访问真实模型：

```bash
npm ci
npm audit --audit-level=high
npm run lint
npm run format
npm run typecheck
npm run desktop:typecheck
npm run test:integration
npm run check:storage
npm run build
npm pack --dry-run
npm run desktop:package
```

`test:integration` 覆盖 Runtime、daemon、持久化和安全边界的本地集成路径；`check:storage`
验证 Node 22.19+/24.3+/26 的版本策略和内置 `node:sqlite` 可用性。项目不依赖需要单独按 ABI
重建的第三方数据库模块。`build` 和 `npm pack --dry-run` 检查 CLI 产物，
`desktop:package` 生成当前平台的未签名 Desktop smoke 包；它不替代安装、签名或公证验证。

真实模型闭环需要可用的 Provider 配置、凭证与网络，只在受控环境执行，不在无凭证 CI 中强制运行：

```bash
npm run test:llm-e2e
```
