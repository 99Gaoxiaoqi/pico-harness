# 核心引擎层 (`src/engine/`)

> 路径对照（2026-11-30）：旧 `src/engine/*` → 当前 [`packages/runtime/src/agent-engine.ts`](../../packages/runtime/src/agent-engine.ts)（执行内核）与 [`packages/pico-host/src/agent-engine.ts`](../../packages/pico-host/src/agent-engine.ts)、[`session.ts`](../../packages/pico-host/src/session.ts)（宿主装配/Session）；旧 `src/storage/runtime-event-store.ts` → [`packages/storage/src/sqlite/sqlite-runtime-event-store.ts`](../../packages/storage/src/sqlite/sqlite-runtime-event-store.ts)。正文中的 `src/` 路径仅用于对照历史设计。

> 文档状态：部分过期。Engine/ReAct 主线仍可参考；Session JSONL、manifest、commit marker 与
> 文件事务描述已被 `SqliteRuntimeEventStore` 取代。当前状态真源见
> [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md)。

> 引擎是微型 OS 内核：Session 驱动的单阶段 ReAct 循环。Session 承载可恢复状态，引擎负责编排每轮模型调用、工具批次和安全边界。

## 文件总览

| 文件                     | 职责                               |
| ------------------------ | ---------------------------------- |
| `loop.ts`                | AgentEngine 主循环                 |
| `session.ts`             | Session、SessionManager 与内存投影 |
| `session-persistence.ts` | 会话持久化游标与提交回执协议       |
| `reminder.ts`            | 死循环探测与 ToolGuardrail         |
| `goal-manager.ts`        | 长程目标状态机                     |
| `reporter.ts`            | 事件输出接口                       |
| `budget.ts`              | 轮次、Token、成本和墙钟预算        |
| `steer-queue.ts`         | 运行时注入引导文本                 |

---

## 1. AgentEngine 主循环 (`loop.ts`)

### 核心签名

```ts
class AgentEngine {
  constructor(opts: AgentEngineOptions);
  async run(session: Session, runtimeReporter?, runtimeTracer?): Promise<Message[]>;
  setSteerQueue(q: SteerQueue): void; // host 后注入
}
```

配置子代理与 Hook verifier 使用独立 Session 和同一个 `AgentEngine.run()`；不再提供独立子代理字符裁剪入口。当前上下文事实与验收见[上下文体系](../features/context-compaction.md)。

### `run()` 主循环完整流程

每一轮（`for(;;)`）的主要步骤：

```
┌─────────────────────────────────────────────────────────────────┐
│ 步骤 0: 预算门禁 + 文件历史钩子                                    │
│   budget.canStartTurn(turn) → 超限则 break 去 Grace Call          │
│   reporter.onTurnStart(turn)                                      │
│   registry.setPreWriteHook → fileHistoryTrackEdit                │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 1: 上下文组装                                                │
│   allTools = registry.getAvailableTools()                        │
│   availableTools = toolDisclosure.pickForLLM(allTools)  // 渐进披露│
│   modelContext = session.getModelContext()       // 完整历史副本  │
│   contextHistory = [systemPrompt, ...modelContext]               │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 2: token 水位整理                                           │
│   已提交工具投影 → checkpoint 重放；主动条件只看真实用量与声明窗口 │
│   切分仅落在完整 toolCalls/results 批次之外                       │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 2.5: Steer A 点(peek 不 drain)                               │
│   pendingSteer = steerQueue.peek()                               │
│   if (pendingSteer) compactedContext.push([STEER] ...)           │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 3: 模型推理与行动                                            │
│   responseMsg = generate(传入 availableTools,模型生成正文/toolCalls)│
│   thinkingEffort 由当前模型路由映射为 Provider 原生参数           │
│   await session.commitMessages(responseMsg)                      │
│   reporter.onMessage(content)                                    │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 4: 退出/续接判断                                             │
│   toolCalls = responseMsg.toolCalls                              │
│   if (toolCalls.length === 0):                                   │
│     shouldContinueAfterStop?.() → 续接 or onFinish + break       │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 5: 工具执行(资源冲突图调度,maxConcurrency=8)                   │
│   有文件副作用时先建立 File History journal                       │
│   scheduler = new ToolScheduler({maxConcurrency: 8})             │
│   results = Promise.all(toolCalls.map(tc =>                      │
│     scheduler.add({accesses, start: runOneTool(tc)})))           │
│   已启动任务收口后提交 CAS preimage 和 manifest                   │
│   await session.commitMessages(...observations)                  │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 6: Steer C 点(drain 落 session)                               │
│   steerTexts = steerQueue.drain()                                │
│   await session.commitMessages(...steerTexts)                    │
├─────────────────────────────────────────────────────────────────┤
│ 步骤 7: 每轮收尾                                                  │
│   发布/更新当前 Session 的 File History 快照 manifest            │
│   turnSpan.end()                                                 │
└─────────────────────────────────────────────────────────────────┘
```

### 两层重试叠加

```
generateWithOverflowRetry (主 Agent)
  ├─ attempt 0: 完整安全投影
  ├─ 真实 overflow：无可观察输出、有步骤预算且 send 未尝试压缩才恢复
  ├─ 先省略合适的历史工具图片，否则生成并持久化安全前缀摘要
  └─ 恢复一次后仍失败则上报；不隐式裁剪，不硬重置
      │
      ▼
generateWithRetry (内层:普通重试)
  ├─ 429/5xx/网络错误 → 指数退避(300ms~5s)重试 3 次
  ├─ 429 + onRateLimited → 切 key 跳过退避
  └─ ContextOverflowError → 不重试(冒泡到外层)
```

主动条件为 `I + O + min(2O, 8000) >= 用户声明窗口`。一次 send 共享一次尝试标记；成功步骤不重置。

### 其他执行预算

| 常量                   | 值  | 作用         |
| ---------------------- | --- | ------------ |
| `MAX_TOOL_CONCURRENCY` | 8   | 工具并发上限 |
| `maxTurns` 默认        | 50  | 主循环兜底   |

---

## 2. Session (`session.ts`)

### 核心职责

会话运行态隔离（并发 run 不共用 history）+ 完整模型历史的内存投影。同一工作区的 Session
仍共享项目文件和 Runtime 存储根。持久化事实统一由
`RuntimeEventStore` 写入 workspace 的 Session JSONL，Session 可随时从事件重建。

### 关键机制

- **`getModelContext()`**:返回完整历史副本并更新 ToolResult 访问元数据；协议清理由请求投影层完成
- **`commitMessages(...messages)`**：先提交 durable RuntimeEvent，再更新内存历史和 ToolResult 元数据
- **`serialize(task)`**:per-session 串行执行队列，同一 Session 的 engine.run 必须串行
- **跨进程单写者**：持久化 Session 从 recover 到 close 持有 owner lease；每个排队写在提交前后校验所有权，heartbeat 报告丢锁后立即进入 `write_uncertain`，已接纳的后续写也会停止
- **持久化提交**：消息先提交 `RuntimeEventStore`，再更新 Session 内存投影；相同 `eventId` 重试幂等
- **增量投影**：正常提交读取 canonical suffix；首次恢复、rewind、重复事件或游标/分支错位才做全量 replay
- **LRU + TTL 双重驱逐**：maxSessions=128，TTL=24h；活跃 `SessionRuntime` 会 pin Session，关闭时 release

### RuntimeEventStore (`src/storage/runtime-event-store.ts`)

Session 级追加 JSONL 是会话与运行时的唯一事实源：`message.committed`、
`session.state.committed`、`session.forked` 与 run/tool/model 事实共享一条全序列
（旧 `history.rewound` 事件类型仅在 decoder 保留，新代码不写入）。

- **事务提交**：事件批次先发布耐久 commit marker，再原子完成 JSONL 与 manifest 投影
- **Exactly-once**：`(sessionId, eventId)` 唯一；同 ID 同 payload 重试复用原 cursor，不同 payload 拒绝
- **稳定游标**：sequence 在每个 Session 内从 1 连续递增；`SessionCursor.logId` 仍等于原始 sessionId
- **可重建投影**：Session history、usage、Goal、CLI 会话列表和 Transcript 均从事件恢复
- **版本边界**：Store 与 Storage Doctor 共用 RuntimeEvent decoder；未知或未来文件 envelope、完整但损坏的 JSONL 行都 fail closed
- **单一恢复路径**：不读取旧 SQLite 或 `.claw` 会话数据，也不按 Run 复制第二份事件日志

---

## 3. 死循环探测 + Guardrail (`reminder.ts`)

### 核心思想

**为什么 System Prompt 拦不住？** 连续同质错误信息占据主导（上下文偏移）+ 近因偏差（模型对末尾信息响应权重高）。

**破局**：在模型做决定的前一刻（Point of Decision），把高优指令伪装成最新 User Message 怼到脸上。

### 三类监控

| 类型            | 说明                               | warn | block |
| --------------- | ---------------------------------- | ---- | ----- |
| exactFailure    | 相同参数失败（MD5 指纹）           | 3 次 | 5 次  |
| sameToolFailure | 同工具不同参失败                   | 3 次 | 8 次  |
| noProgress      | 只读工具连续返回相同结果（SHA256） | 2 次 | 5 次  |

超 block 阈值写入 `blockedReasons`，后续 `beforeCall` 直接阻断。

---

## 4. 其他引擎组件

### Budget (`budget.ts`)

4 维约束：maxTurns / maxTokens / maxCostCNY / maxWallClockMs。`canStartTurn` 检查轮次+墙钟，`consumeUsage/consumeCost` 累加 Token/成本。

### GoalManager (`goal-manager.ts`)

长程目标状态机：active/paused/blocked/complete。GoalManager 是当前 Session 的进程内状态 owner，host 创建唯一实例注入 registry(3 工具) + engine(PromptComposer)。Session 通过 `session.state.committed` 持久化完整 snapshot；恢复后 `bindGoalManager()` 先水合再订阅变化。`buildGoalContext()` 渲染 Markdown 注入 prompt。

### SteerQueue (`steer-queue.ts`)

运行时注入队列。**两阶段浮现**：

- A 点（provider 调用前）：peek 临时拼进上下文，本轮立即看到
- C 点（工具结果后）：drain 落 session，下一轮永久可见

### Reporter (`reporter.ts`)

8 个回调接口：`onStart/onTurnStart/onThinking/onToolCall/onToolResult/onMessage/onFinish/onTextDelta?`。注入不同实现切换展现层（`TerminalReporter`、`TuiReporter`、`DesktopReporter`、`SilentReporter`）。

---

## 关键设计决策

1. **Compact 不改事实**：字符级压缩只作用于发给 LLM 的临时 Context，`RuntimeEventStore` 保留完整事实
2. **流式能力零侵入**：provider 支持 generateStream 时在构造器包装替换 generate，delta 转发给 reporter.onTextDelta
3. **资源冲突图调度**：工具按文件路径×操作类型声明访问意图，冲突图上最大独立集贪心并行
4. **Point of Decision 注入**：Reminder/Guardrail/Steer/Recovery 四套机制都遵循此范式
5. **单例注入范式**：GoalManager/TodoStore/ToolDisclosure 必须 host 创建唯一实例，杜绝跨实例不可见 bug
