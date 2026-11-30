# Provider 适配与共享 Runtime 入口

> TUI 与 Desktop 共用同一 Provider 配置、凭证解析和 Agent Runtime。入口层负责 session、reporter、工具与审批装配，不各自维护模型配置副本。

> 路径对照（2026-11-30）：旧 `src/provider/` → 当前 [`packages/pico-host/src/provider/`](../../packages/pico-host/src/provider/)；旧 `src/tui/` → 当前 [`packages/cli/src/tui/`](../../packages/cli/src/tui/)。正文中的 `src/` 路径仅用于对照历史设计。

---

## 第一部分：Provider 层 (`src/provider/`)

### 核心契约 (`interface.ts`)

```ts
interface LLMProvider {
  generate(messages: Message[], availableTools: ToolDefinition[]): Promise<Message>;
  generateStream?(messages, availableTools, onDelta: (delta: string) => void): Promise<Message>;
  isRetryableError?(error: unknown): boolean;
  readonly modelName?: string;
}
```

接口最小化（仅 `generate` 必填），新增 provider 零成本接入。

### 三家 Provider 协议差异

| 维度               | OpenAI                                                 | Claude (Anthropic)                | Gemini (Google)                   |
| ------------------ | ------------------------------------------------------ | --------------------------------- | --------------------------------- |
| **端点**           | `/chat/completions`                                    | `/messages`                       | `/models/{model}:generateContent` |
| **鉴权**           | `Authorization: Bearer`                                | `x-api-key` + `anthropic-version` | `?key=` query param               |
| **system**         | messages 数组 `role:system`                            | 顶层 `body.system` 字段           | 顶层 `system_instruction`         |
| **工具定义**       | `tools: [{type:function, function:{name,parameters}}]` | `tools: [{name, input_schema}]`   | `tools: [{functionDeclarations}]` |
| **工具结果**       | `role:tool` + `tool_call_id`                           | user 消息 `tool_result` block     | user parts `functionResponse`     |
| **思考强度**       | `reasoning_effort` 字符串                              | `thinking.budget_tokens`          | 不支持                            |
| **Prompt Cache**   | —                                                      | `cache_control: ephemeral`        | —                                 |
| **流式**           | SSE `data:` + `[DONE]`                                 | 事件驱动(content_block_delta)     | SSE alt=sse                       |
| **assistant 角色** | `assistant`                                            | `assistant`                       | `model`（注意不是 assistant）     |
| **工具调用参数**   | JSON 字符串                                            | 对象（input）                     | 对象（args）                      |

带显式模型能力的 OpenAI 兼容路由把 `output` 作为线上请求硬上限，不只用于上下文预算。`https://api.openai.com` 官方端点默认写入 `max_completion_tokens`，其他兼容端点默认写入 `max_tokens`；模型配置的 `outputTokenField` 可显式覆盖默认值。Reasoning level 的请求 patch 最后还会被该上限覆盖，不能删除、抬高或同时写入两个互斥字段。生成与流式请求共用同一收口逻辑。未携带路由能力的底层适配器调用不会猜测这两个互斥字段；产品入口应通过用户级 Provider 路由提供端点与能力配置。

流式解析按 SSE 行协议增量消费 `LF`、`CRLF` 和 bare `CR`，支持跨网络 chunk 的行分隔符、多行 `data:` 与 EOF 前没有空行的最后事件。Usage-only 终态 chunk 会先落账再判断内容 delta；`[DONE]` 后主动取消并释放 reader。

### Provider 工厂 (`factory.ts`)

- `createProvider(kind, config, thinkingEffort?)`：只根据显式配置创建协议适配器
- Factory 不读取 `process.env`，也不持有进程级凭证池
- 产品入口固定使用显式解析出的 `provider/model`，模型不可用时直接报错，不自动跨模型 fallback

### 配置与凭证分层

```text
Session / CLI 显式选择
          ↓
$PICO_HOME/config.json 中的 Provider 路由（Desktop + TUI 共享）
```

模型 Provider、模型列表与默认路由只来自用户级配置；项目配置和裸 `LLM_*` 环境变量都不会创建或覆盖路由。项目配置仍受工作区信任门保护；其中已退役的 `model` / `providers` 会被明确拒绝，不能以静默忽略或旧 Runtime RPC 的方式继续生效。`EffectiveConfigResolver` 为有效字段记录用户来源；`UserConfigStore` 以内容 SHA-256 revision 执行 OCC，在短锁内复查 revision 并原子替换文件。OpenAI-compatible 能力仍由用户 Provider 的 `protocol: "openai"`、自定义 `baseURL` 和模型能力配置提供。

`loadEffectiveModelRuntime` 是 TUI、Desktop 前台运行、Compact 和子代理的统一模型解析入口。它先解析配置，再按“用户配置内 API Key > 匹配 Provider authority 的 v2 凭证 > 该 Provider 显式声明的宿主环境变量”向 `ModelRouter` 注入进程内 secret。裸环境变量不能自行创建路由。secret 不属于 `EffectiveConfigSnapshot`；经过本机认证的 TUI/Desktop 可以用 write-only Runtime 请求在进程间短暂传递 secret，但它不得出现在 Runtime 响应、事件、持久配置、Renderer Store 或日志中，也不得写入请求之外的长期内存状态。发布构建默认禁用持久凭证并 fail-closed：现有 `/usr/bin/security` 适配无法阻止同一 macOS 用户下的 Agent Shell 读取条目，只允许本地开发通过 `PICO_UNSAFE_KEYCHAIN_CLI=1` 显式启用，不得用于发布。正式 macOS 版本必须改用签名的 Pico Credential Broker/XPC 进程；在该后端和其他平台安全后端完成前，只支持用户配置内凭证或由用户 Provider 显式声明的环境变量。

每个 Run 固定使用启动时的配置快照。TUI 在下一轮 Run 前重新解析配置和凭证；daemon 通过 `config.updated` 通知 Desktop，Renderer 在事件后刷新，并在窗口重新聚焦时补读。刷新不会热换正在运行的 Provider，Session 显式路由仍优先；损坏配置与过期 revision 都 fail-closed。

凭证引用只接受当前 v2 格式，按
`providerId + protocol + normalized endpoint + slot` 绑定设备级共享 Provider。
Automation 必须同时固定 `providerID/modelID` 路由；工作区级 model-route v1
引用不再读取、校验或迁移，遇到时明确拒绝。

### 重试 + 凭证轮换

```
generateWithRetry (retry.ts)
  ├─ 429/5xx → 指数退避(300ms~5s) 重试 3 次
  ├─ 429 + onRateLimited → 切 key 跳过退避
  │   └─ credentialPool.markRateLimited(currentKey) → getNextAvailable()
  └─ ContextOverflowError → 不重试(交给压缩层)

CredentialPool (credential-pool.ts)
  ├─ round-robin 轮询 + 60s 冷却
  ├─ markRateLimitedWithInfo: 用 RateLimit header 精确冷却
  └─ 全限流返回 undefined，由 retry 层退避
```

CredentialPool 由每次 `AgentRuntime` 执行根据显式 `runtimeEnv` 创建，轮换状态不会在不同
Runtime Host 之间共享。`CredentialRotationCoordinator` 将实际失败的 key 与 Provider 请求
绑定，避免并发晚到的 429 错误误伤已经切换的新 key。重试和同 Provider 凭证轮换不会改变
当前模型路由；切换模型必须由用户或宿主发起新的显式选择。

### 成本追踪 (CostTracker)

装饰器模式——实现 LLMProvider 接口，内部包裹真实 provider。Engine 毫不知情被监控（AOP）。

```ts
new CostTracker(provider, modelRoute, session);
// generate(): 计时 → 调真 provider → estimateCost → session.recordUsage → 返回
// generateStream(): 透传 onDelta,同样计费
```

### 限流 Header 解析 (`ratelimit.ts`)

统一解析各家 header（`x-ratelimit-remaining` / `retry-after` / `x-ratelimit-reset`）为 `RateLimitInfo`。

### Anthropic Prompt Cache (`anthropic-cache.ts`)

最多 4 个 `cache_control: ephemeral` 断点：system → tools 尾 → 历史前缀尾 → 余量。命中后 cache_read 单价降至约 1/10。

---

## 第二部分：产品入口

`pico` 启动 TUI；Desktop 通过类型化本地 daemon 协议使用同一 Runtime。当前没有公开的
远程或 one-shot/headless 产品入口。

### 入口边界

| 维度         | TUI                                                          | Desktop                                                |
| ------------ | ------------------------------------------------------------ | ------------------------------------------------------ |
| **启动**     | `pico` / `npm run dev`，连接或拉起当前 `PICO_HOME` 的 daemon | Electron Main 连接或拉起同一个本机 daemon              |
| **I/O**      | Ink React TUI + daemon 事件适配                              | React Renderer + 类型化 Preload/Runtime 事件           |
| **Provider** | 实例位于 daemon，客户端只提交路由选择                        | 实例位于 daemon；Renderer 只短暂提交 write-only secret |
| **Session**  | Workspace → Session → 多轮 Run                               | Workspace → Session → 多轮 Run 的连续 Transcript       |
| **审批**     | daemon request → TUI Approval / Ask User                     | daemon request → Transcript 内 Approval / Ask User     |
| **MCP**      | 工作区配置，经 daemon 命令/RPC 管理                          | 同一工作区配置，通过 daemon 类型化方法管理             |

### TUI 启动装配 (`cli/main.ts` → `tui/client-repl.tsx` → daemon)

```
main.ts parseArgs
  └─ startClientRepl
      └─ LocalRuntimeClient.connectOrSpawn
          └─ current-user local daemon
              └─ WorkspaceRuntimeService
                  └─ AgentRuntime.execute
```

`executeAgentRuntime` 只在 Runtime 宿主侧使用，不是公开 one-shot/headless API。TUI 进程
不加载 Provider 或 Engine；它通过 `ClientSessionRuntime` 发送类型化请求、订阅事件并处理
审批/Ask User。共享装配链位于 daemon 的 `AgentRuntime`：

1. loadEffectiveModelRuntime（Session / CLI > 项目 > 用户 > 环境）
2. globalSessionManager.getOrCreate（固定 ID 复用）
3. 从显式 runtimeEnv 创建本次 Runtime 的凭证轮换池
4. CostTracker 包裹
5. GoalManager/TodoStore/ToolDisclosure 单例
6. buildRegistry + Hooks + 审批中间件
7. PromptComposer.build（预组装 system prompt）
8. AgentEngine 构造（`PICO_TRACE=1` 或 `trace: true` 时注入 Tracer）
9. session.commitMessages(user) + engine.run(session)

Desktop 的装配链是 `Renderer → Preload → Electron Main → LocalRuntimeClient → daemon →
DesktopRuntimeService/WorkspaceRuntimeService → AgentRuntime`。协议参数、结果与事件由
`packages/protocol` 定义，Desktop 可调用的方法由同一包的白名单约束。

### TUI (`src/tui/`)

ink + React 19 全屏 REPL（对标 Claude Code）。

```
InputBox ──▶ ClientSessionRuntime ──▶ LocalRuntimeClient ──▶ daemon
                                                            │
daemon 协议事件 ◀───────────────────────────────────────────┘
      │
      ▼
DaemonEventReporter → TuiReporter → TuiEntry[] → ink 重渲染
```

**架构决策**：

- 不用 ink `<Static>`（滚雪球 bug），所有条目留同一渲染树
- `alternateScreen: true`（alt buffer，内容不进 scrollback）
- QueryGuard 三态状态机防并发提交
- SpinnerMode 5 阶段：requesting/thinking/tool-use/responding/idle
- StreamingText 逐行流式（stable/unstable 分割）
- React.memo 跳过静态条目重渲染

---

## 流式输出完整回调链

```
provider.generateStream
  │ onDelta(delta)
  ▼
loop.ts 构造包装 provider，把 generate() 替换为 generateStream()
  │ delta => reporter.onTextDelta?.(delta)
  ▼
Reporter.onTextDelta(delta)
  └── TuiReporter: streamingText += delta → emit()          [公开 TUI]
```

retry / overflowRetry 无需改动自动获得流式能力（构造器已替换 generate）。
