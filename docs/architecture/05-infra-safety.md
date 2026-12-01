# 基础设施与安全层

> 路径对照（2026-11-30）：旧 `src/schema/message.ts` → [`packages/core/src/message.ts`](../../packages/core/src/message.ts)；旧 `src/safety/` → [`packages/pico-host/src/file-history.ts`](../../packages/pico-host/src/file-history.ts)、[`file-history-runtime.ts`](../../packages/pico-host/src/file-history-runtime.ts)；旧 `src/approval/` → [`packages/pico-host/src/approval-manager.ts`](../../packages/pico-host/src/approval-manager.ts)；旧 `src/mcp/` → [`packages/pico-host/src/`](../../packages/pico-host/src/) 下 `*-mcp-*.ts`；旧 `src/observability/` → [`logger.ts`](../../packages/pico-host/src/logger.ts)、[`trace.ts`](../../packages/pico-host/src/trace.ts)。正文中的 `src/` 路径仅用于对照历史设计。

> 文档状态：部分过期。安全分层仍可参考；JSON/JSONL、原子 rename 和目录 lease 的持久化
> 描述已被 workspace `pico.sqlite` 取代。本机传输边界见
> [`local-ipc-security.md`](local-ipc-security.md)。

> 安全底线、审批系统、可观测性、MCP 协议、核心数据结构。

---

## 1. 核心数据结构 (`src/schema/message.ts`)

### Message — 核心传递单元

```ts
interface Message {
  role: "system" | "user" | "assistant";
  content: string;
  toolCalls?: ToolCall[]; // 模型决定调用工具(支持单轮并行多个)
  toolCallId?: string; // 若本条是工具响应,关联回 ToolCall.id
  usage?: Usage; // 仅模型响应,CostTracker 用
  reasoning?: string; // thinking 摘要
  providerData?: Record<string, unknown>; // Provider 扩展透传
  images?: ImagePart[]; // 多模态
}
```

### Token 五桶模型

```
CanonicalUsage = {
  inputTokens,       // = promptTokens - cacheRead - cacheWrite(避免重复计费)
  outputTokens,      // = completionTokens - reasoning
  cacheReadTokens,
  cacheWriteTokens,
  reasoningTokens,
}
```

`toCanonicalUsage()` 把各 Provider 不同口径的 usage 统一成五桶。

---

## 2. 文件历史系统 (`src/safety/`)

文件回滚统一使用 File History v2 的内容寻址快照和持久化 operation journal，不依赖 Git 暂存区，也不存在另一套 Git checkpoint fallback。

```text
建立 rewind point
  └─ 写前捕获每个文件的 preimage
       └─ 发布到 blobs/sha256/<prefix>/<digest>

每轮结束
  └─ 原子更新每 Session 的 v2 manifest（最多 100 个快照）

执行 rewind（用户侧 /rewind 命令，内部走 non-destructive fork）
  ├─ 预读全部 CAS blob 并校验当前文件指纹
  ├─ code/both：通过 session.forkFromCheckpoint 恢复 workspace，外部变化时 fail-closed
  ├─ conversation/both：创建新 Session（fork），旧 Session 完全不变
  │   └─ 以 session.forked 事件作为新 Session 的唯一发布点
  └─ 旧 Session 的 Memory Source 和 TaskRun checkpoint ref 永久有效
```

File History 只接受 v2 manifest、CAS blob 引用和完整的 canonical 用户消息边界；开发期旧 manifest、缺少边界字段的快照均不读取、不迁移，遇到时由恢复与 Storage Doctor 明确拒绝。CAS blob 目前永久保留，不自动回收——这是有意的：行业内的 coding agent（Claude Code、Cursor、Aider、LangGraph、Cline 等）均未实现自动 GC，Pico 同样不做。如需管理磁盘占用，通过删除 session（连带清理）或手动清理 workspace 目录即可。

公开交互入口在 TUI 内：`/snapshots` 列出快照，`/rewind` 选择 code / conversation / both。

---

## 3. 审批系统 (`src/approval/`)

### 生产审批链

| 层                        | 文件                              | 说明                                   |
| ------------------------- | --------------------------------- | -------------------------------------- |
| Permission middleware     | `runtime/agent-runtime.ts`        | 模式、安全规则与会话授权判定           |
| Session permission grants | `approval/session-permissions.ts` | 结构化记录当前会话允许的授权范围       |
| ApprovalManager           | `approval/manager.ts`             | Promise 挂起-唤醒（Human-in-the-loop） |

### ApprovalManager

```ts
waitForApproval(taskId, toolName, args, notify, diff?) → Promise<ApprovalResult>
// 返回新 Promise + setTimeout(30分钟超时)
// notify 发审批请求(终端/TUI host)
// resolveApproval(taskId, allowed, reason) 回调流触发
```

`buildPermissionMiddleware` 先执行不可绕过的 hardline、安全边界和运行模式判断，
再检查当前 Session 的结构化授权范围；仍需人工确认时才交给 ApprovalManager。
会话授权不会作为一条独立 Policy 提前短路后续安全检查。

### 持久 ExecutionBoundary

权限模式决定“什么时候询问”，`ExecutionBoundary` 决定“即使已批准，宿主实际允许到哪里”。它是 Session Runtime State 中带 revision 的持久事实：Plan 固定收紧为 managed `read-only`；Agent 的 `ask` / `auto` 初始为 managed `workspace-write` 和 restricted process network；`full-access` 则转为 bypass。`ask` 与 `auto` 互换不丢失已持久的 managed 扩展；离开 `full-access` 会重建默认 managed `workspace-write`，不从 bypass 倒推隐式授权。

`request_sandbox_boundary` 是前台主 Agent 的显式扩权入口，只接受有上限的 exact/subtree 文件系统范围和 process-network 开关。它先规范化路径和检查显式 deny，再请求人工批准，最后以 revision CAS 合并、落盘并刷新 WorkspaceRoots、进程沙箱、MCP 和 Hook 网络门禁。子代理、Graph Operator、Plan、后台任务和隔离 headless 不暴露这个扩权入口，只能在宿主绑定的上限内运行。

network 有两条不同的数据面：managed boundary 的 network 开关约束 Bash 等子进程、远程 MCP 物理请求以及 HTTP/MCP Hook；内置 `web_search` / `fetch_url` 则使用宿主公网只读通道，每次跳转都重做 URL、DNS 和 SSRF 检查。因此 `auto` 可以自动公网只读，但不会顺带为 Shell、MCP 或 Hook 打开网络。

### 危险命令与完全访问权限 hardline

- **交互权限分类**不使用危险词黑名单决定静默放行。请求批准（`ask`）只自动执行已声明的只读和有界内部编排工具；帮我批准（`auto`）额外自动执行工作区内结构化写入和内置公网只读工具。Shell、MCP 与未声明能力的非只读工具在两种模式下都请求审批。
- **完全访问权限**（`full-access`）只有通过 hardline 后才按当前 OS 用户权限直通。
- **完全访问权限 hardline** 是不可审批绕过的纯判定器。POSIX Bash 版解析 Shell 词、引号、展开、重定向、子 Shell、`eval`、`xargs/find`、常见命令转发器、已知 Shell 组合选项和已审计解释器入口，并传播静态工作目录；系统根、用户根、设备、关机、受保护 Git 远端以及无法证明目标安全的动态破坏操作直接 deny。
- Windows PowerShell 使用独立且更小的高置信 hardline，拒绝已建模的强推、磁盘/系统破坏、受保护根目录删除和不透明执行入口。它不复制 Bash 语法模型，未命中也不构成“命令已证明安全”；`ask` / `auto` 仍对所有 Shell 请求审批。
- `cd`、wrapper `-C/--chdir/--directory`、子 Shell 和条件分支会更新各自的目录上下文；目录来自动态展开、命令替换或不能静态确定时，后续相对破坏目标 fail-closed。工作区内可静态证明的普通操作仍保留 `full-access` 直通语义。
- Pico 自己启动的 Bash 使用 `--noprofile --norc -c`，并移除环境中的 Shell 启动脚本、导出函数和相关调试入口。命令文本内跨语句设置的 `BASH_ENV`、`ENV`、`ZDOTDIR` 与 Bash 导出函数会继续传播到已建模 Shell 调用并 fail-closed。
- 已建模的 POSIX Shell 只有静态 `-c` 文本、静态 no-exec 解析或纯帮助/版本查询可以继续分析；脚本文件、stdin、`source`/`.`、启动文件和环境注入入口直接 fail-closed。语法不兼容的已知 Shell 只允许帮助/版本查询。Python、Node、Perl、Ruby 的内联入口会先解析已审计的前置选项，再保留系统级破坏字面量拒绝底线。
- hardline 不是任意 executable、动态 loader、任意程序自己的配置文件或子进程行为的能力沙箱。它只保证宿主 Shell 启动边界、可见命令文本及已建模入口的拒绝底线；使用完全访问权限（`full-access`）的主 Agent 其他程序仍以当前 OS 用户权限执行。
- 判定测试只传入命令文本和临时路径，绝不执行真实删除、设备写入或远端推送。

### diff 预览 (`diff.ts`)

工具执行**前**计算 before/after diff。edit_file 直接取参数；write_file 读原文件；bash 解析重定向目标。**任何异常都吞掉返回 undefined**。

---

## 4. MCP 协议 (`src/mcp/`)

> Model Context Protocol — 外部工具服务器自动注册。

### 三层架构

```
types.ts       协议类型 + McpClient 接口(transport-agnostic)
stdio-client   子进程 stdin/stdout(JSON-RPC 2.0,手写不依赖 SDK)
http-client    HTTP/SSE(fetch + 手写 SSE 行解析)
mcp-tool       McpToolBridge(适配 BaseTool 接口)
manager        McpConnectionManager(连接编排 + 自动注册)
```

### 自动注册流程

```
resolveProjectMcpConfigPath(.pico/mcp.json)
  → validateConfig(结构校验)
  → connectAll(Promise.allSettled 并行连接,per-server 失败隔离)
    → connectAndList:
        client.connect() 握手
        client.listTools() 发现工具
        每个 tool → new McpToolBridge → registry.register
  → closeAll(退出时并行 close)
```

`.pico/mcp.json` 是 Pico 原生项目配置，所有新建和修改都以该路径为目标。

### 工具名限定

`mcp__<server>__<tool>`（防多 server 冲突，超 64 字符截断 + FNV-1a 哈希后缀）。

### fail-open

MCP 工具调用失败 → 封装成 isError ToolResult（不抛异常，保持 BaseTool 契约）。

---

## 5. 可观测性 (`src/observability/`)

### Logger (`logger.ts`)

- `@pico/core/logging` 定义 `Logger` 端口（debug/info/warn/error + 结构化 context）与
  `silentLogger`；端口不引用全局 console，也不读取环境变量
- pico-host 的 `logger.ts` 用 pino 实现端口，保留现有 33 处结构化调用点
- Desktop main、remote relay/gateway 用 `createConsoleLogger`（前缀/JSON 选项）写 stderr；
  CLI 的 `TerminalReporter` 是显式产品输出，不走 logger
- pino 走 stderr（destination=2），stdout 留给 ink TUI
- **限制**：transport 在 worker thread，运行时改 level 无效（TUI 用 preload-env.ts 预加载）

### CostTracker (`tracker.ts`)

装饰器模式——无侵入拦截 Token 消耗：

```
new CostTracker(provider, modelRoute, session)
// 像安检门:数据先经过它,盖时间戳+成本戳,原封不动还回
```

### Tracer (`trace.ts`)

- 借鉴 OpenTelemetry/Jaeger 的 Span 机制
- 三层结构：Root Span(一次 Run) → Turn Span → Leaf Span(Generate/Execute/Compaction)
- 导出 JSON 到 `$PICO_HOME/workspaces/<workspace-id>/traces/`
- 入口：显式 `trace: true` 或环境变量 `PICO_TRACE=1`
- TUI 每轮结束后把 `result.tracePath` 追加为 system message，方便直接打开文件复盘

### Pricing (`pricing.ts`)

- 硬编码官方定价快照（glm-5.2/glm-4.5-air/kimi-k2.5/claude-3-5-sonnet）
- `estimateCost(route, usage)` → costCNY（USD × 7.2）
- subscription 模式全 0

---

## 6. 配置与部署

### 技术栈

| 维度     | 选择                                             |
| -------- | ------------------------------------------------ |
| 语言     | TypeScript ESM, target ES2024, **全开 strict**   |
| 运行时   | Node.js 22.13+/24.3+/26                          |
| 持久化   | 本地 JSON/JSONL、原子 rename、跨进程 owner lease |
| TUI      | ink 7 + React 19                                 |
| Desktop  | Electron + React                                 |
| 日志     | pino + pino-pretty                               |
| 产品外壳 | `pico` TUI + Pico Desktop                        |

### tsconfig 关键项

- 单一根 `tsconfig.base.json`：所有包、root 三套配置与 Desktop 三套子配置都 `extends` 它
- `strict` + `exactOptionalPropertyTypes`：可选属性不再隐式接受显式 `undefined`
- `noUnusedLocals` / `noUnusedParameters` / `noUncheckedIndexedAccess` / `noImplicitReturns`
- `jsx: "react-jsx"`：TUI 支持 .tsx
- `module: NodeNext`：纯 ESM，import 必须带 .js 扩展名
- 严格开关只在 base 声明；`tests/integration/engineering/tsconfig-strictness.test.ts` 防回归

### 当前部署边界

Docker、公开 headless CLI 和远程 Runtime API 不在当前支持范围。TUI 和 Desktop 共享本机
Plugin/Skill/Agent Catalog；周期任务写入本机账本，并由用户级 daemon 在同一安全策略边界内
执行。daemon 不构成远程入口。

daemon 的关闭 API 保持 deadline 有界，但有界返回不等于立即交出所有权：忽略 abort 的 workspace executor 或 worktree runner 会先被冻结为终态，其 TaskHost、RuntimeStore 与进程单例锁继续由 shutdown ownership fence 持有，直到真实执行排空。WorktreeSupervisor 会在 TaskRegistry 发布 pending 前登记 admission gate，关闭快照同时等待准入窗口和已登记 runner，避免同步订阅者重入 close 时漏出任务。

Cron 关闭先停止新 tick 与定时器，再有界等待活动 tick；超时后通过独立 fence 持有 Cron 账本，daemon 同时关闭 service 以传播 abort，最后聚合 Cron 与 service 的释放信号。注销 workspace 时，Cron close 失败会保留 sticky ownership，但后续 reconcile 仍可处理其他 workspace；自定义 runtime 声明 pending 却不提供 release fence 时显式 fail-closed。start/stop 串行化；daemon、Cron、service、runner 或 fence 无法证明安全关闭时保留锁而不是允许新 daemon 重叠。若执行永不结束，活进程持续持锁；进程退出后才由 PID stale recovery 接管。

### 环境变量

唯一权威是 `packages/core/src/env.ts` 的 `PICO_ENV_SCHEMA`；各进程在组合根调用
`parsePicoEnv(process.env)`，业务模块不裸读未声明的键。`PATH`/`SystemRoot`/`WINDIR`
等平台探测键登记在 `PLATFORM_ENV_KEYS`，允许白名单直读。

| 变量                                                    | 说明                                             |
| ------------------------------------------------------- | ------------------------------------------------ |
| `PICO_HOME`                                             | 用户状态根，默认 `~/.pico`                       |
| `PICO_PERSISTENCE`                                      | `0` 关闭 Runtime 事件持久化                      |
| `PICO_FILE_HISTORY_DIR`                                 | 覆盖文件历史目录，默认 `$PICO_HOME/file-history` |
| `PICO_RELAY_HOME`                                       | relay 状态根，默认 `~/.pico-relay`               |
| `PICO_TRACE`                                            | `1` / `true` / `on`：每轮导出 trace JSON         |
| `PICO_SHELL_PATH`                                       | 覆盖宿主 Shell；支持 Bash 或 PowerShell          |
| `LOG_LEVEL`                                             | `debug` / `info` / `warn` / `error`，默认 `info` |
| `TUI_DEBUG`                                             | 任意非空值开启 TUI 诊断日志                      |
| `LLM_BASE_URL` / `LLM_MODEL(S)`                         | 仅作为 `/provider import-env` 迁移输入           |
| `LLM_API_KEY(S)`                                        | 迁移输入，或由用户 Provider 的 `apiKeyEnv` 引用  |
| `SEARCH_API_BASE` / `SEARCH_API_KEY`                    | WebSearch 外部搜索                               |
| `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `OPENCODE_DB_PATH` | 外部会话导入目录                                 |

`PICO_XATTR_HELPER_ONLY`、`PICO_SANDBOX_ACL_TRACE`、`PICO_COMMIT_BOUND_TARGET`、
`PICO_UNSAFE_KEYCHAIN_CLI`、`PICO_GATEWAY_*` 是 Pico 内部/沙箱协议变量，不是用户配置。
敏感键由 `PICO_ENV_SENSITIVE_KEYS` 标记，不得进入日志或错误信息。

---

## 关键架构洞察

1. **零外部协议依赖**：手写 JSON-RPC over stdio、手写 SSE 行解析、不用 @modelcontextprotocol/sdk
2. **装饰器/AOP 贯穿**：CostTracker（计费）、McpToolBridge（工具适配）、ApprovalManager（Promise 挂起）
3. **单一 Fork 路径**：File History CAS + operation journal，三种用户侧 rewind mode（code/conversation/both）在 Session 层统一通过 forkFromCheckpoint 实现
4. **两层审批**：`buildPermissionMiddleware` 负责安全判定与会话授权，ApprovalManager 负责挂起和唤醒人工审批
5. **严格类型安全**：全开 strict + noUncheckedIndexedAccess，边界值必须显式校验或提供安全默认值
