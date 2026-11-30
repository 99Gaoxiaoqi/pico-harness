import { COMPACTION_SUMMARY_CLOSE_TAG, type RequestContextFacts } from "@pico/core";
import { isValidStoredCompactionSummary } from "./history-compact-summary-validation.js";
// 主 Agent 调度：Session/Runtime 生命周期、模型轮次、工具提交与共享预算。
// 主代理、独立 Session 子代理与 Hook verifier 共享相同的上下文策略。

import { providerForReporter } from "@pico/runtime";
import {
  buildRuntimeToolResultInput,
  buildEphemeralToolResult,
  redactToolResult,
} from "@pico/runtime/tool-result-builder";
import { estimateTraceLength } from "@pico/runtime";

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type {
  LLMProvider,
  LLMProviderRequestOptions,
  RuntimeToolResultStatus,
  RuntimeMemoryExtractionBoundary,
  Usage,
} from "@pico/core";
import { ContextOverflowError, isAbortError, ModelCommunicationError } from "@pico/core";
import {
  generateWithRetry,
  type RateLimitFailure,
  type RetryInfo,
} from "@pico/runtime/provider-retry";
import { type Message, type ToolCall, type ToolDefinition, type ToolResult } from "@pico/core";
import { ToolCommitBoundaryError, type ToolExecutionStep } from "./runtime-tool-execution.js";
import {
  type EngineToolRegistry as Registry,
  type EngineToolFileSideEffects as ToolFileSideEffects,
  type EngineSession as Session,
  type EngineRuntimePort,
  type EngineRuntimeRun,
  type EnginePromptLayers as PromptLayers,
  type EngineHookService as HookService,
  type EngineHostServices,
  type EngineDiagnostics,
  SILENT_ENGINE_DIAGNOSTICS,
} from "./agent-engine-ports.js";
import { sanitizeToolPairs } from "@pico/runtime/tool-message-pairs";
import type {
  FullCompactionPreview,
  FullCompactionRequest,
  FullCompactor,
} from "@pico/runtime/full-compactor";
import { recordRuntimeCompactionCheckpoint } from "@pico/runtime/runtime-compaction-checkpoint";
import type { ContextBudget } from "@pico/runtime/context-budget";
import { estimateMessagesTokens } from "@pico/runtime/context-budget";
import { findSafeCompactionCut } from "@pico/runtime/safe-compaction-boundary";
import { withProviderCallContext } from "@pico/runtime";

import { RecoveryManager } from "@pico/runtime/recovery";
import { ToolDisclosure, type ToolDisclosureTurn } from "@pico/runtime/tool-disclosure";
import type { Reporter } from "@pico/core";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import { IterationBudget, SteerQueue, type BudgetConfig, type BudgetDecision } from "@pico/runtime";
import {
  ReminderInjector,
  ToolGuardrailController,
  type GuardrailOptions,
} from "@pico/runtime/reminder";
import type { GoalManager } from "@pico/runtime/goal-manager";
import type { AgentRunOutcome, AgentRunStopReason } from "./runtime-contract.js";
export type { AgentRunOutcome, AgentRunStopReason } from "./runtime-contract.js";
import { Tracer, type Span } from "./trace.js";
import { createToolResultEnvelope, truncateCodePoints, type ToolResultEnvelope } from "@pico/core";
import type { CanonicalTranscriptToolStart } from "@pico/core/transcript-tool-start";
import { PlanHandoffController } from "@pico/runtime/plan-handoff";

import { ToolAccesses } from "@pico/runtime/tool-access";
import { ToolScheduler } from "@pico/runtime/tool-scheduler";
import {
  promptCacheConversationShardSeed,
  snapshotToolDefinitions,
} from "@pico/runtime/prompt-cache";

import { raceWithDeadline } from "@pico/runtime/deadline";

/**
 * 工具批次 settle 兜底超时:仅依赖工具协作收口(settleOnAbort/Promise.allSettled)
 * 存在死锁风险(未来工具/卡 IO 不响应 signal 时 allSettled 永远挂起,主循环卡死)。
 * 超过此阈值强制继续,放弃等待真实收口,优先保证 run 终止。failToolProtocol 与
 * finally 块两处复用同一常量。
 */
const TOOL_SETTLE_TIMEOUT_MS = 10_000;
function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0 };
}

interface EngineSessionExecutionContext {
  readonly capability: string;
  active: boolean;
}

const engineSessionContext = new AsyncLocalStorage<EngineSessionExecutionContext>();
// Plan 模式工具面单源迁移至 tool-surface.ts 的 PLAN_MODE_TOOL_NAMES
// （只读侦察 + ask_user/submit_plan 协议闭环），此处仅保留消费接口。
import { isPlanModeTool } from "@pico/runtime/tool-surface";

function isPlanProviderTool(name: string): boolean {
  return isPlanModeTool(name);
}
export { isPlanProviderTool };

function normalizeToolResultRedactionSecrets(
  secrets: readonly string[] | undefined,
): readonly string[] {
  if (!secrets) return [];
  return Object.freeze(
    [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
      (left, right) => right.length - left.length,
    ),
  );
}

const MAX_PLAN_STOP_CONTINUATIONS = 2;

function isBackgroundBashCall(call: ToolCall): boolean {
  if (call.name !== "bash") return false;
  try {
    const input = JSON.parse(call.arguments) as { background?: unknown | undefined };
    return input.background === true;
  } catch {
    return false;
  }
}

function parseHookToolArguments(argumentsJson: string): unknown {
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return {};
  }
}

function latestVisibleUserInput(messages: readonly Message[]): string {
  return (
    messages.findLast(
      (message) =>
        message.role === "user" &&
        message.toolCallId === undefined &&
        message.providerData?.["picoHiddenFromTranscript"] !== true,
    )?.content ?? ""
  );
}

function appendTurnTail(
  messages: Message[],
  turnTail: string,
  taskAnchor?: Message,
  goalAnchor?: { readonly id: string; readonly revision: number; readonly condition: string },
): Message[] {
  const normalizedTail = turnTail.trim();

  const currentUserIndex = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      message.toolCallId === undefined &&
      message.providerData?.["picoHiddenFromTranscript"] !== true,
  );
  if (currentUserIndex < 0) {
    const checkpointIndex = messages.findLastIndex(
      (message) =>
        message.role === "assistant" &&
        isValidStoredCompactionSummary(
          message.content,
          message.providerData?.["picoSummaryFormat"],
        ),
    );
    if (checkpointIndex < 0 && goalAnchor) {
      const systemIndex = messages.findIndex((message) => message.role === "system");
      if (systemIndex < 0) throw new Error("任务上下文载体不可用");
      const requestMessages = [...messages];
      const system = messages[systemIndex]!;
      requestMessages[systemIndex] = {
        ...system,
        content: `${system.content}\n\n<current-turn-context source="host_projection" anchor_source="goal_authority" goal_id="${goalAnchor.id}" goal_revision="${goalAnchor.revision}">\n<current-task-anchor>\n${goalAnchor.condition}\n</current-task-anchor>\n${normalizedTail}\n</current-turn-context>`,
      };
      return requestMessages;
    }
    if (checkpointIndex < 0 || !taskAnchor) {
      // Host control input (Graph Operator activation and Supervisor wakes) is
      // hidden from the transcript but still the Run's task carrier. Anchor the
      // current-turn context on it instead of failing an otherwise valid Run.
      const hiddenUserIndex = messages.findLastIndex(
        (message) => message.role === "user" && message.toolCallId === undefined,
      );
      if (hiddenUserIndex < 0) throw new Error("任务上下文载体不可用");
      if (!normalizedTail) return messages;
      const hiddenUser = messages[hiddenUserIndex]!;
      const requestMessages = [...messages];
      requestMessages[hiddenUserIndex] = {
        ...hiddenUser,
        content: `${hiddenUser.content}\n\n<current-turn-context>\n${normalizedTail}\n</current-turn-context>`,
      };
      return requestMessages;
    }
    const checkpoint = messages[checkpointIndex]!;
    const end =
      checkpoint.content.indexOf(COMPACTION_SUMMARY_CLOSE_TAG) +
      COMPACTION_SUMMARY_CLOSE_TAG.length;
    const suffix = checkpoint.content.slice(end);
    const content =
      checkpoint.content.slice(0, end) +
      suffix.replace(
        /\n\n(?:当前用户任务（原文）|当前 Host Goal 任务（冻结条件）)：\n[\s\S]*$/u,
        "",
      );
    const requestMessages = [...messages];
    requestMessages[checkpointIndex] = {
      ...checkpoint,
      content: `${content}\n\n<current-turn-context source="host_projection">\n<current-task-anchor>\n${taskAnchor.content}\n</current-task-anchor>\n${normalizedTail}\n</current-turn-context>`,
    };
    return requestMessages;
  }
  if (!normalizedTail) return messages;

  const currentUser = messages[currentUserIndex]!;
  const requestMessages = [...messages];
  requestMessages[currentUserIndex] = {
    ...currentUser,
    content: `${currentUser.content}\n\n<current-turn-context>\n${normalizedTail}\n</current-turn-context>`,
  };
  return requestMessages;
}

interface ToolExecutionOutcome {
  message: Message;
  reminder?: Message | undefined;
  report: ToolResultEnvelope;
}

interface ToolProtocolFailure {
  status: "cancelled" | "interrupted";
  reason: string;
}

function toolProtocolFailureFrom(error: unknown, signal?: AbortSignal): ToolProtocolFailure {
  const cancelled = signal?.aborted === true || isAbortError(error);
  if (cancelled) {
    return {
      status: "cancelled",
      reason: "本轮运行被中止",
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    status: "interrupted",
    reason: `工具批次异常中止: ${truncateCodePoints(detail, 500)}`,
  };
}

function buildSyntheticToolObservation(
  toolCall: ToolCall,
  failure: ToolProtocolFailure,
  runtimeRun?: EngineRuntimeRun,
): ToolExecutionOutcome {
  const prefix = failure.status === "cancelled" ? "工具执行已取消" : "工具执行已中断";
  const content = `${prefix}: ${failure.reason}；该调用未获得可用结果。`;
  const input = {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    status: failure.status,
    body: inlineRuntimeToolResultBody(content),
    projection: {
      version: 1 as const,
      mode: "synthetic" as const,
      text: content,
      strategy: `tool-batch-${failure.status}`,
      truncated: false,
    },
  };
  const message: Message = runtimeRun
    ? runtimeRun.registerProtocolClosureToolResult(input)
    : {
        role: "user",
        content,
        toolCallId: toolCall.id,
      };
  return {
    message,
    report: createToolResultEnvelope(input),
  };
}

function inlineRuntimeToolResultBody(content: string) {
  return {
    storage: "inline" as const,
    content,
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    sizeBytes: Buffer.byteLength(content, "utf8"),
  };
}

function buildRejectedToolResult(
  toolCall: ToolCall,
  content: string,
  strategy: string,
  runtimeRun?: EngineRuntimeRun,
): ToolExecutionOutcome {
  const input = {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    status: "rejected" as const,
    body: inlineRuntimeToolResultBody(content),
    projection: {
      version: 1 as const,
      mode: "synthetic" as const,
      text: content,
      strategy,
      truncated: false,
    },
  };
  const message: Message = runtimeRun
    ? runtimeRun.registerUndispatchedToolResult(input)
    : {
        role: "user",
        content,
        toolCallId: toolCall.id,
      };
  return {
    message,
    report: createToolResultEnvelope(input),
  };
}

function buildPlanSubmitSiblingRejection(
  toolCall: ToolCall,
  submitCall: ToolCall,
  runtimeRun?: EngineRuntimeRun,
): ToolExecutionOutcome {
  return buildRejectedToolResult(
    toolCall,
    `工具执行已拒绝：submit_plan (${submitCall.id}) 必须独占本批，计划提交后当前 Run 立即结束。`,
    "exclusive-plan-submit-rejection",
    runtimeRun,
  );
}

function fileSideEffectKind(registry: Registry, call: ToolCall): ToolFileSideEffects["kind"] {
  try {
    const effects = registry.getFileSideEffects?.(call);
    if (effects) return effects.kind;
    return registry.isReadOnlyTool?.(call.name) ? "none" : "workspace";
  } catch {
    return "workspace";
  }
}

export interface AgentEngineOptions {
  readonly host: EngineHostServices;
  readonly diagnostics?: EngineDiagnostics | undefined;
  provider: LLMProvider;
  registry: Registry;
  /** 工作区:借鉴 OpenClaw 理念,Agent 必须有明确的物理边界 */
  workDir: string;
  /** 系统提示词;由 PromptComposer 动态组装。Plan 协作模式开启时此项被忽略 */
  systemPrompt?: string | undefined;
  /** Host-owned prompt composition with session-scoped memory and runtime state. */
  systemPromptFactory?: (() => Promise<string>) | undefined;
  /**
   * Host-owned layered prompt composition. The first result freezes the system
   * prompt for the run; later turns may rebuild only the turn tail. Takes
   * precedence over systemPromptFactory.
   */
  promptLayersFactory?:
    | ((input: {
        readonly currentUserPrompt: string;
        readonly currentUserEventId?: string;
      }) => Promise<PromptLayers>)
    | undefined;
  memoryRecallContext?:
    | ((messages: readonly Message[]) => Promise<RequestContextFacts["memoryRecall"]>)
    | undefined;
  /**
   * 当前模型的原生思考档位。
   * 控制 provider 向模型发送 reasoning_effort / thinking.budget_tokens 参数。
   * 此字段在 engine 层仅用于子代理继承;provider 的实际参数注入在构造时已完成。
   */
  thinkingEffort?: string | undefined;
  /** 当前主会话的稳定模型路由标识。 */
  modelRouteId?: string | undefined;
  /** Runtime-owned dynamic collaboration mode. */
  collaborationMode?: (() => "agent" | "plan" | "research") | undefined;
  /** Run-scoped latch marked by submit_plan after durable proposal creation. */
  planHandoff?: PlanHandoffController | undefined;
  /** Host-owned tools whose successful durable result ends the current engine Run. */
  stopAfterSuccessfulToolNames?: readonly string[] | undefined;
  /** Host-owned control plane: preserve model/runtime facts without projecting tool rounds to users. */
  controlPlanePresentation?: boolean | undefined;
  /** 当前 route 的上下文预算；仅用户声明窗口用于主动压缩。 */
  contextBudget?: ContextBudget | undefined;
  /** Stable model + connection identity for durable usage anchors. */
  contextRouteIdentity?: string | undefined;
  /** Host-owned memory hooks; snapshots are frozen before each actual provider attempt. */
  memoryHooks?: {
    capture(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<void>;
    checkpoint(checkpointId: string): Promise<void>;
    compactionAdmission?(): Promise<RuntimeMemoryExtractionBoundary | undefined>;
    /** @deprecated A disposition without frozen generations cannot authorize extraction. */
    compactionDisposition?(): Promise<"eligible" | "policy_denied" | undefined>;
  };
  /** 主循环最大轮次兜底(默认 50,防止失控烧穿 Token) */
  maxTurns?: number | undefined;
  /**
   * token 水位主动摘要器，也用于 Provider 真实 overflow 后的一次紧急压缩。
   */
  fullCompactor?: FullCompactor | undefined;
  /**
   * 错误自愈管理器:工具执行失败时注入锦囊妙计 (第 14 讲)。
   * 未提供则默认创建一个,对所有工具报错都尝试匹配恢复建议。
   */
  recovery?: RecoveryManager | undefined;
  /**
   * 死循环探测器:连续同参数失败时注入 [SYSTEM REMINDER] 强行打断 (第 15 讲)。
   * 未提供则默认创建一个,阈值 3 次同参数失败触发干预。
   */
  reminderInjector?: ReminderInjector | undefined;
  /** 工具级 Guardrail 配置:失败循环、同工具失败、只读无进展 */
  guardrailOptions?: GuardrailOptions | undefined;
  /** 轮次/token/成本预算配置 */
  budgetConfig?: BudgetConfig | undefined;
  /**
   * Goal Manager 单例(ROADMAP 3.5 Goal Mode)。
   * 注入后:Plan 协作模式时 PromptComposer 会把 active goal 注入本轮 turn tail。
   * 必须与 buildDefaultToolRegistry 传入的是同一实例,确保工具与引擎状态一致。
   * 未提供则 Goal Mode 不生效,行为不变。
   */
  goalManager?: GoalManager | undefined;
  /**
   * 工具渐进披露状态机(ROADMAP 5.4)。
   * 注入后:每轮只把核心组 + 已披露的扩展组工具喂给大模型,而非全量。
   * 主激活路径是 load_tools 组级激活（枚举选择），search_tools 兜底检索
   * MCP/Plugin 动态工具。registry.execute 仍按全集路由(软安全网)。
   * 未提供则行为不变(全量工具喂给 LLM)。
   */
  toolDisclosure?: ToolDisclosure | undefined;
  /** 可选的轮次日志回调,便于第 19 讲 Tracing 接入 */
  onTurn?: ((info: { turn: number; message: Message }) => void) | undefined;
  /**
   * 可信宿主登记的精确敏感值。所有工具结果在进入 recovery、Provider transcript、
   * Runtime 持久化、Hook 与 trace 前按完整字符串替换；工具参数不能扩充此列表。
   */
  toolResultRedactionSecrets?: readonly string[] | undefined;
  /** 输出 Reporter;默认静默 (第 09 讲) */
  reporter?: Reporter | undefined;
  /**
   * 链路追踪器：记录决策树到 workspace traces 目录（第 19 讲）。
   * 未提供则不追踪。
   */
  tracer?: Tracer | undefined;
  /**
   * Steer 队列(ROADMAP 3.2):host 在 Agent 运行期间注入的引导文本。
   * loop 在 provider 调用前 peek 临时拼进上下文(本轮可见),
   * 工具结果落地后 drain 写进 session(下轮浮现)。
   * 未提供则引擎无 steer 能力,行为不变。
   */
  steerQueue?: SteerQueue | undefined;
  /** Host pause gate. The engine awaits it only at boundaries where no tool is in flight. */
  waitAtSafeBoundary?: (() => Promise<void>) | undefined;
  /**
   * 非工具停止后,host 可决定是否续接(ROADMAP 3.7)。
   * 模型跑完一轮没调工具(toolCalls.length === 0)时,正常是 onFinish + break 退出。
   * host 可借此回调让 Agent 继续(如"任务还没完,接着干"):
   * 返回 {continue:true, continuePrompt?} 则不退出循环,append 续接消息继续下一轮;
   * 返回 void 或 {continue:false} 表示正常退出。
   * 防无限循环是 host 的职责(回调内部自行计数限制)。
   */
  shouldContinueAfterStop?:
    | ((info: {
        turn: number;
        lastMessage: Message;
      }) => Promise<{ continue: boolean; continuePrompt?: string } | void> | void)
    | undefined;
  /**
   * 凭证轮换回调(可选,4.2 Credential Pool)。
   * generateWithRetry 遇到 429 限流时触发:标记当前 key 限流、
   * 切换到下一个可用 key 重建 provider。返回新 provider(已切 key),
   * 或返回 undefined 表示无多凭证可轮换(回退同 key 指数退避)。
   * 仅当配置了多 key 时由调用方注入；单 key 时为 undefined。
   */
  rebuildProvider?: (failure: RateLimitFailure) => LLMProvider | undefined;
  /** 主会话 Hook 生命周期；子代 verifier/agent 不注入以防递归。 */
  hookService?: HookService | undefined;
  /** 宿主在 committed ToolResult 边界执行的 Hook；不得在工具执行期读取 raw 输出。 */
  postToolResultHook?: ((call: ToolCall, result: ToolResultEnvelope) => Promise<void>) | undefined;
  /** 主循环正常结束、仍位于 RuntimeRun capability 内时执行的宿主收口。 */
  onRunComplete?: (() => Promise<void>) | undefined;
  /** 主循环异常或取消时执行的宿主中断收口。 */
  onRunInterrupted?: ((reason: string) => Promise<void>) | undefined;
  /** Runtime-owned lifecycle port; the engine never imports the durable implementation. */
  runtimePort?: EngineRuntimePort | undefined;
}

/** 微型 OS 的核心驱动 */
export class AgentEngine {
  private readonly host: EngineHostServices;
  private readonly diagnostics: EngineDiagnostics;
  private provider: LLMProvider;
  private readonly registry: Registry;
  private readonly workDir: string;
  private readonly systemPrompt: string;
  private readonly systemPromptFactory?: (() => Promise<string>) | undefined;
  private readonly promptLayersFactory?: AgentEngineOptions["promptLayersFactory"] | undefined;
  private readonly thinkingEffort: string;
  private readonly modelRouteId?: string | undefined;
  private readonly contextBudget?: ContextBudget | undefined;
  private readonly contextRouteIdentity: string | undefined;
  private compactionAttemptedThisRun = false;
  private compactionFailedThisRun = false;
  private overflowRecoveryUsed = false;
  private currentStepNumber = 0;
  private lastReplyTokens = 0;
  private readonly omittedHistoricalImages = new Set<string>();
  private readonly historicalImageKeys = new Set<string>();
  private currentTaskAnchor: Message | undefined;
  private currentUserEventId: string | undefined;
  private goalOnlyAnchor:
    | { readonly id: string; readonly revision: number; readonly condition: string }
    | undefined;
  private readonly memoryRecallContext: AgentEngineOptions["memoryRecallContext"];
  private acceptedHistoryPrefixCount: number | undefined;
  private readonly memoryHooks: AgentEngineOptions["memoryHooks"];
  private readonly maxTurns: number;
  private readonly fullCompactor?: FullCompactor | undefined;
  private readonly recovery: RecoveryManager;
  private readonly guardrail: ToolGuardrailController;
  private readonly budget: IterationBudget;
  /**
   * 上一轮 provider 接受的真实输入与输出 token 总和。
   * 用作下一轮 token 估算的锚定基线：
   * 只接纳同一模型连接的 usage；无锚定值时不主动压缩。
   */
  private lastAnchoredPromptTokens?: number | undefined;
  /**
   * Session 成本是累计值。多个子代理并发返回时，以高水位结算增量，
   * 避免每个请求都用自己的 costBefore 导致重复计费。
   */
  private readonly accountedSessionCostCNY = new WeakMap<Session, number>();
  /** Goal Manager 单例(可选);只用于把当前 Goal 注入本轮 turn tail */
  private readonly goalManager?: GoalManager | undefined;
  private primaryUsage = emptyUsage();
  private lastOutcome: AgentRunOutcome = { stopReason: "completed", primaryUsage: emptyUsage() };
  /** 工具渐进披露(可选);注入后每轮只把核心+已披露工具喂给 LLM */
  private readonly toolDisclosure?: ToolDisclosure | undefined;
  private readonly onTurn?: ((info: { turn: number; message: Message }) => void) | undefined;
  private readonly toolResultRedactionSecrets: readonly string[];
  private readonly reporter: Reporter;
  private readonly tracer?: Tracer | undefined;
  /**
   * Steer 队列(运行时注入引导文本)。host 持有同一实例在 run 期间 push。
   * 非 readonly:飞书等 host 由 factory 构造 engine 后,经 setSteerQueue 挂载。
   */
  private steerQueue?: SteerQueue | undefined;
  private readonly waitAtSafeBoundary?: (() => Promise<void>) | undefined;
  /** 非工具停止后续接回调(ROADMAP 3.7):host 可决定让 Agent 接着跑 */
  private readonly shouldContinueAfterStop?:
    | AgentEngineOptions["shouldContinueAfterStop"]
    | undefined;
  /** 凭证轮换回调(4.2):429 时切换 key 重建 provider;无多 key 时为 undefined */
  private readonly rebuildProvider: AgentEngineOptions["rebuildProvider"];
  private readonly hookService?: HookService | undefined;
  private readonly postToolResultHook?: AgentEngineOptions["postToolResultHook"] | undefined;
  private readonly onRunComplete?: AgentEngineOptions["onRunComplete"] | undefined;
  private readonly onRunInterrupted?: AgentEngineOptions["onRunInterrupted"] | undefined;
  private readonly runtimePort?: EngineRuntimePort | undefined;
  private readonly collaborationMode?: (() => "agent" | "plan" | "research") | undefined;
  private readonly planHandoff?: PlanHandoffController | undefined;
  private readonly stopAfterSuccessfulToolNames: ReadonlySet<string>;
  private readonly controlPlanePresentation: boolean;
  constructor(opts: AgentEngineOptions) {
    this.host = opts.host;
    this.diagnostics = opts.diagnostics ?? SILENT_ENGINE_DIAGNOSTICS;
    this.provider = opts.provider;
    this.registry = opts.registry;
    this.workDir = opts.workDir;
    this.systemPrompt =
      opts.systemPrompt ??
      "You are pico, an expert coding assistant running in a Harness engine. " +
        "You have tools to read, write, edit files and run bash. Think step by step.";
    this.systemPromptFactory = opts.systemPromptFactory;
    this.promptLayersFactory = opts.promptLayersFactory;
    this.memoryRecallContext = opts.memoryRecallContext;
    this.thinkingEffort = opts.thinkingEffort ?? "off";
    this.modelRouteId = opts.modelRouteId;
    this.contextBudget = opts.contextBudget;
    this.memoryHooks = opts.memoryHooks;
    this.contextRouteIdentity = opts.contextRouteIdentity;
    this.maxTurns = opts.maxTurns ?? 50;
    this.fullCompactor = opts.fullCompactor;
    this.recovery = opts.recovery ?? new RecoveryManager();
    this.guardrail = new ToolGuardrailController(opts.guardrailOptions);
    this.budget = new IterationBudget({
      ...opts.budgetConfig,
      maxTurns: opts.budgetConfig?.maxTurns ?? this.maxTurns,
    });
    this.goalManager = opts.goalManager;
    this.toolDisclosure = opts.toolDisclosure;
    this.onTurn = opts.onTurn;
    this.toolResultRedactionSecrets = normalizeToolResultRedactionSecrets(
      opts.toolResultRedactionSecrets,
    );
    this.reporter = opts.reporter ?? new SilentReporter();
    this.tracer = opts.tracer;
    this.steerQueue = opts.steerQueue;
    this.waitAtSafeBoundary = opts.waitAtSafeBoundary;
    this.shouldContinueAfterStop = opts.shouldContinueAfterStop;
    this.rebuildProvider = opts.rebuildProvider;
    this.hookService = opts.hookService;
    this.postToolResultHook = opts.postToolResultHook;
    this.onRunComplete = opts.onRunComplete;
    this.onRunInterrupted = opts.onRunInterrupted;
    this.runtimePort = opts.runtimePort;
    this.collaborationMode = opts.collaborationMode;
    this.planHandoff = opts.planHandoff;
    this.stopAfterSuccessfulToolNames = new Set(opts.stopAfterSuccessfulToolNames ?? []);
    this.controlPlanePresentation = opts.controlPlanePresentation === true;
  }

  private isPlanning(): boolean {
    return this.collaborationMode?.() === "plan";
  }

  private rotateProvider(
    failure: RateLimitFailure,
    reporter: Pick<Reporter, "onTextDelta" | "onReasoningDelta">,
    signal?: AbortSignal,
  ): LLMProvider | undefined {
    const provider = this.rebuildProvider?.(failure);
    if (!provider) return undefined;
    this.provider = provider;
    this.lastAnchoredPromptTokens = undefined;
    this.acceptedHistoryPrefixCount = undefined;
    return providerForReporter(provider, reporter, signal);
  }

  /**
   * 组装提示词层。systemPrompt 在一次 run 内冻结（缓存友好）；
   * turnTail 由调用方每轮重新获取以反映最新的 Todo/Goal 状态。
   */
  private async buildPromptLayers(
    currentUserPrompt: string,
    signal?: AbortSignal,
  ): Promise<PromptLayers> {
    if (this.promptLayersFactory) {
      return this.promptLayersFactory({
        currentUserPrompt,
        ...(this.currentUserEventId ? { currentUserEventId: this.currentUserEventId } : {}),
      });
    }
    if (this.systemPromptFactory) {
      return {
        systemPrompt: await this.systemPromptFactory(),
        turnTail: "",
      };
    }
    if (this.isPlanning()) {
      return this.host.buildPlanPrompt(signal);
    }
    signal?.throwIfAborted();
    return {
      systemPrompt: this.systemPrompt,
      turnTail: "",
    };
  }

  /**
   * 暴露 steer 队列给 host(ROADMAP 3.2)。
   * host 在 run 期间调用 queue.push(text) 注入引导文本,
   * engine 在下一轮把文本浮现给模型。未配置 steerQueue 时返回 undefined。
   */
  getSteerQueue(): SteerQueue | undefined {
    return this.steerQueue;
  }

  /**
   * 运行时挂载 steer 队列(ROADMAP 3.2)。
   * 供 host(如飞书 bot)在 engine 由 factory 构造后注入队列,避免改 factory 签名。
   * 仅在构造时未提供时生效(已配置的不覆盖)。
   */
  setSteerQueue(queue: SteerQueue): void {
    if (!this.steerQueue) {
      this.steerQueue = queue;
    }
  }

  /**
   * 构造普通重试(429/5xx/网络错误)的 onRetry 回调:每次重试时打 warn 日志,
   * 并把最近一次重试的 attempt / delayMs 写入对应 Span,供 Tracing 复盘。
   * 多次重试时后值覆盖前值(span 记录最后一次重试的快照)。
   *
   * 流式投影修复(A-P1.2):流式 Provider 已通过 onDelta 把上一轮部分 token 投影到
   * UI(经 providerForReporter 闭包);中途失败重试时若不撤销,第二次尝试会把完整
   * 内容再流一遍,UI 得到"半截 + 完整"拼接。这里在 onRetry 触发时调用
   * reporter.onAssistantResponseSuppressed("network-retry") 撤销上一轮已投影的临时流。
   * reporter 未传入时只记录诊断。
   */
  private makeRetryReporter(
    span?: Span,
    reporter?: Reporter,
  ): (info: RetryInfo, phase: "scheduled" | "started") => void {
    return (info: RetryInfo, phase: "scheduled" | "started") => {
      if (phase === "scheduled") {
        this.diagnostics.warn(
          {
            attempt: `${info.failedAttempt}/${info.maxAttempts}`,
            nextAttempt: info.nextAttempt,
            delayMs: info.delayMs,
            statusCode: info.statusCode,
            model: this.provider.modelName,
          },
          `[Retry] 第 ${info.failedAttempt}/${info.maxAttempts} 次调用失败,${info.delayMs}ms 后重试`,
        );
        span?.addAttributes({
          retryAttempt: info.nextAttempt,
          retryDelayMs: info.delayMs,
        });
        // Clear only this attempt's transient output before any replay.
        reporter?.onAssistantResponseSuppressed?.("network-retry");
      }
      const diagnostic =
        info.error instanceof ModelCommunicationError ? info.error.diagnostic : undefined;
      const httpStatus = info.statusCode ?? diagnostic?.httpStatus;
      reporter?.onProviderRetry?.({
        phase,
        failedAttempt: info.failedAttempt,
        nextAttempt: info.nextAttempt,
        maxAttempts: info.maxAttempts,
        delayMs: info.delayMs,
        failureStatus: info.failureStatus,
        ...(info.error instanceof ModelCommunicationError
          ? { errorCategory: info.error.category }
          : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(diagnostic?.transportCode !== undefined
          ? { transportCode: diagnostic.transportCode }
          : {}),
        ...(diagnostic?.diagnosticId !== undefined
          ? { diagnosticId: diagnostic.diagnosticId }
          : {}),
      });
    };
  }

  /** 单轮工具并发上限；超出的任务排队等待名额释放并保序返回。 */
  private static readonly MAX_TOOL_CONCURRENCY = 8;

  /** RuntimeEvent is the source of truth for production model history; Session is its UI projection. */
  private async readModelHistory(session: Session): Promise<Message[]> {
    const runtimeRun = this.runtimePort?.currentRun();
    if (runtimeRun?.claimsSession(session)) {
      const history = await runtimeRun.readModelHistory(!!this.memoryHooks);
      return session.resolveModelMessageMedia
        ? history.map((message) => session.resolveModelMessageMedia!(message))
        : history;
    }
    return session.getModelContext();
  }

  private isRuntimeSession(session: Session): boolean {
    return this.runtimePort?.currentRun()?.claimsSession(session) === true;
  }

  /**
   * Runtime sessions never destructively compact the Session projection. A checkpoint
   * replaces only the model read model and leaves the immutable facts/UI transcript intact.
   */
  private async recordRuntimeCheckpoint(
    session: Session,
    request: FullCompactionRequest,
    signal?: AbortSignal,
  ): Promise<FullCompactionPreview | undefined> {
    const runtimeRun = this.runtimePort?.currentRun();
    if (!runtimeRun?.claimsSession(session) || !this.fullCompactor) {
      return undefined;
    }
    const result = await recordRuntimeCompactionCheckpoint({
      session,
      runtimeRun,
      compactor: this.fullCompactor,
      request,
      ...(this.memoryHooks?.compactionAdmission
        ? { memoryAdmission: () => this.memoryHooks!.compactionAdmission!() }
        : this.memoryHooks?.compactionDisposition
          ? { memoryDisposition: () => this.memoryHooks!.compactionDisposition!() }
          : {}),
      ...(this.hookService ? { hookService: this.hookService } : {}),
      ...(signal ? { ...(signal === undefined ? {} : { signal }) } : {}),
      logger: this.diagnostics,
    });
    if (result) {
      try {
        await this.memoryHooks?.checkpoint(result.checkpointId);
      } catch (error) {
        this.diagnostics.warn(
          { error: String(error), checkpointId: result.checkpointId },
          "[Memory] checkpoint dispatch unavailable; recovery deferred",
        );
      }
    }
    return result?.preview;
  }

  private async prepareModelContext(
    session: Session,
    systemPrompt: string,
    turnTail: string,
    tools: ToolDefinition[],
    span?: Span,
    signal?: AbortSignal,
    allowFullCompaction = true,
  ): Promise<Message[]> {
    signal?.throwIfAborted();
    const runtimeRun = this.runtimePort?.currentRun();
    if (runtimeRun?.claimsSession(session)) {
      await runtimeRun.prepareToolResultProjections({ stepNumber: this.currentStepNumber, tools });
    }
    const rawHistory = await this.readModelHistory(session);
    const context = appendTurnTail(
      sanitizeToolPairs([{ role: "system", content: systemPrompt }, ...rawHistory]),
      turnTail,
      this.currentTaskAnchor,
      this.goalOnlyAnchor,
    );

    const projected = context.map((message) => {
      if (!message.toolCallId || !this.omittedHistoricalImages.has(historicalImageKey(message)))
        return message;
      const { images: _images, ...rest } = message;
      return {
        ...rest,
        content: `${message.content}\n[Historical tool image omitted after provider context overflow.]`,
      };
    });
    const declaredWindow = this.contextBudget?.declaredContextWindowTokens;
    const baseline = this.lastAnchoredPromptTokens;
    const reserve = Math.min(this.lastReplyTokens * 2, 8_000);
    if (
      !allowFullCompaction ||
      !this.fullCompactor ||
      this.compactionAttemptedThisRun ||
      this.compactionFailedThisRun ||
      declaredWindow === undefined ||
      baseline === undefined ||
      baseline + reserve < declaredWindow
    ) {
      return projected;
    }
    this.compactionAttemptedThisRun = true;
    const request: FullCompactionRequest = {
      protocol: this.contextBudget?.protocol,
      inputBudgetTokens: this.contextBudget!.inputBudgetTokens,
      targetRetainedTokens: 1,
      trigger: "auto",
      phase: this.currentStepNumber === 0 ? "pre_turn" : "mid_turn",
      ...(this.acceptedHistoryPrefixCount !== undefined
        ? { acceptedHistoryPrefixCount: this.acceptedHistoryPrefixCount }
        : {}),
      ...(this.currentTaskAnchor ? { preservedAnchor: this.currentTaskAnchor } : {}),
    };
    try {
      const preview = this.isRuntimeSession(session)
        ? await this.recordRuntimeCheckpoint(session, request, signal)
        : undefined;
      const compacted =
        preview !== undefined ||
        (!this.isRuntimeSession(session) &&
          (await this.fullCompactor.compactInMemorySession(session, request, signal)));
      if (compacted) {
        this.lastAnchoredPromptTokens = undefined;
        this.acceptedHistoryPrefixCount = undefined;
        span?.addAttributes({
          contextFullCompaction: true,
          contextCompactionTrigger: "declared-window",
          contextTriggerTokens: declaredWindow,
          contextTokensBefore: baseline,
        });
        return this.prepareModelContext(
          session,
          systemPrompt,
          turnTail,
          tools,
          span,
          signal,
          false,
        );
      }
      this.compactionFailedThisRun = true;
    } catch (error) {
      if (isAbortError(error)) throw error;
      this.compactionFailedThisRun = true;
      this.diagnostics.warn(
        { error: String(error) },
        "[Compaction] Failed open; keeping history intact",
      );
    }
    span?.addAttributes({ contextCompactionFailedOpen: true });
    return projected;
  }

  /** Provider overflow 只允许一次更紧的模型摘要重试。 */
  private async generateWithOverflowRetry(
    session: Session,
    systemPrompt: string,
    turnTail: string,
    tools: ToolDefinition[],
    baseContext: Message[],
    reporter: Reporter,
    span?: Span,
    signal?: AbortSignal,
    allowEmergencyCompaction = true,
    requestOptions?: Pick<LLMProviderRequestOptions, "toolChoice">,
  ): Promise<Message> {
    const promptCacheCapabilities = this.provider.requestCapabilities;
    const preparePromptCacheSharding = promptCacheCapabilities?.preparePromptCacheSharding;
    const routeThresholdActive = preparePromptCacheSharding?.();
    const promptCacheRequest =
      preparePromptCacheSharding && promptCacheCapabilities.promptCacheRouteIdentity
        ? session.preparePromptCacheSharding(
            promptCacheCapabilities.promptCacheRouteIdentity,
            baseContext,
            routeThresholdActive ?? false,
          )
        : {
            shardSeed: promptCacheConversationShardSeed(baseContext),
            active: routeThresholdActive,
          };
    let sawObservableOutput = false;
    const streamReporter = {
      onTextDelta: (delta: string) => {
        if (delta.length > 0) sawObservableOutput = true;
        reporter.onTextDelta?.(delta);
      },
      onReasoningDelta: (delta: string) => {
        if (delta.length > 0) sawObservableOutput = true;
        reporter.onReasoningDelta?.(delta);
      },
    };
    const generate = async (context: Message[]) => {
      await this.memoryHooks?.capture(context, tools);
      const acceptedPrefixCount = (await this.readModelHistory(session)).length;
      const runtimeRun = this.runtimePort?.currentRun();
      const compaction = runtimeRun?.claimsSession(session)
        ? await runtimeRun.readContextCompactionBoundary()
        : undefined;
      let memoryRecall: RequestContextFacts["memoryRecall"];
      try {
        memoryRecall = await this.memoryRecallContext?.(context);
      } catch {
        memoryRecall = { version: 1, coverage: "unrecorded", recalls: [] };
      }
      const response = await generateWithRetry(
        providerForReporter(this.provider, streamReporter, signal),
        context,
        tools,
        {
          ...(signal === undefined ? {} : { signal }),
          onRetry: (info) => {
            this.makeRetryReporter(span, reporter)(info, "scheduled");
            sawObservableOutput = false;
          },
          onRetryStarted: (info) => this.makeRetryReporter(span, reporter)(info, "started"),
          onRateLimited: (failure) => this.rotateProvider(failure, streamReporter, signal),
          ...(promptCacheRequest.shardSeed
            ? { promptCacheShardSeed: promptCacheRequest.shardSeed }
            : {}),
          ...(promptCacheRequest.active !== undefined
            ? { promptCacheShardActive: promptCacheRequest.active }
            : {}),
          logger: this.diagnostics,
          contextFacts: {
            version: 1,
            ...(compaction ? { compaction } : {}),
            ...(memoryRecall ? { memoryRecall: structuredClone(memoryRecall) } : {}),
          },
          ...requestOptions,
        },
      );
      this.acceptedHistoryPrefixCount = acceptedPrefixCount;
      // The attempt latch belongs to the whole send, including later successful steps.
      return response;
    };
    try {
      return await generate(baseContext);
    } catch (err) {
      if (
        !(err instanceof ContextOverflowError) ||
        !this.fullCompactor ||
        !allowEmergencyCompaction ||
        this.overflowRecoveryUsed ||
        this.compactionAttemptedThisRun ||
        sawObservableOutput ||
        !this.budget.canStartTurn(this.currentStepNumber + 1).allowed
      ) {
        throw err;
      }
      signal?.throwIfAborted();
      this.overflowRecoveryUsed = true;
      // Old tool images may be omitted, never current user images.
      const eligible = baseContext.filter(
        (message) =>
          message.images?.length && this.historicalImageKeys.has(historicalImageKey(message)),
      );
      if (eligible.length > 0) {
        for (const message of eligible)
          this.omittedHistoricalImages.add(historicalImageKey(message));
        this.lastAnchoredPromptTokens = undefined;
        const retryContext = await this.prepareModelContext(
          session,
          systemPrompt,
          turnTail,
          tools,
          span,
          signal,
          false,
        );
        return generate(retryContext);
      }
      if (this.compactionFailedThisRun) throw err;
      this.compactionAttemptedThisRun = true;
      const inputBudgetTokens =
        this.contextBudget?.inputBudgetTokens ?? this.contextBudget?.contextWindowTokens ?? 1;
      const historyBefore = await this.readModelHistory(session);
      const historyTokens = estimateMessagesTokens(historyBefore, this.contextBudget?.protocol);
      const targetRetainedTokens = 1;
      this.diagnostics.warn(
        { trigger: "provider-overflow", inputBudgetTokens, targetRetainedTokens, historyTokens },
        "[Engine] Provider 报告上下文溢出，执行一次紧急 FullCompaction",
      );
      const emergencyCut = findSafeCompactionCut(
        historyBefore,
        targetRetainedTokens,
        undefined,
        this.contextBudget?.protocol,
      );
      const request = {
        protocol: this.contextBudget?.protocol,
        inputBudgetTokens,
        targetRetainedTokens,
        trigger: "overflow" as const,
        phase: this.currentStepNumber === 0 ? ("pre_turn" as const) : ("mid_turn" as const),
        ...(this.acceptedHistoryPrefixCount !== undefined
          ? { acceptedHistoryPrefixCount: this.acceptedHistoryPrefixCount }
          : {}),
        ...(this.currentTaskAnchor ? { preservedAnchor: this.currentTaskAnchor } : {}),
      };
      const runtimePreview = this.isRuntimeSession(session)
        ? await this.recordRuntimeCheckpoint(session, request, signal)
        : undefined;
      const compacted = runtimePreview
        ? true
        : this.isRuntimeSession(session)
          ? false
          : await this.fullCompactor.compactInMemorySession(session, request, signal);
      if (!compacted) {
        this.compactionFailedThisRun = true;
        throw err;
      }
      this.lastAnchoredPromptTokens = undefined;
      this.acceptedHistoryPrefixCount = undefined;
      const retryContext = await this.prepareModelContext(
        session,
        systemPrompt,
        turnTail,
        tools,
        span,
        signal,
        false,
      );
      span?.addAttributes({
        overflowRetry: true,
        overflowRetryAttempt: 1,
        fullCompaction: true,
        fullCompactionRetainedTokens: targetRetainedTokens,
        fullCompactionCutIndex: runtimePreview?.compactedCount ?? emergencyCut?.compactedCount,
        fullCompactionCompactedMessageCount:
          runtimePreview?.compactedCount ?? emergencyCut?.compactedCount,
        fullCompactionRetainedMessageCount:
          runtimePreview?.retainedCount ??
          (emergencyCut ? historyBefore.length - emergencyCut.compactedCount : undefined),
        fullCompactionTokensBefore: historyTokens,
        fullCompactionTokensAfter: estimateMessagesTokens(
          await this.readModelHistory(session),
          this.contextBudget?.protocol,
        ),
      });
      return generate(retryContext);
    }
  }

  /**
   * 启动 Agent 的生命周期(Session 驱动)。
   *
   * 引擎不再"用完即毁":它以传入的 Session 作为上下文承载体,
   * 从 Session.getModelContext 恢复完整协议历史,而非从零开始。
   * 所有 Thinking / Action / Observation 均持久化回 Session。
   *
   * @param session 当前会话(已 append 用户本轮输入)
   * @param runtimeReporter 可选的运行时 Reporter,覆盖构造时的默认值
   *                        (第 09 讲:飞书每次会话用独立 reporter 回写)
   * @returns 本轮新增的消息序列(从用户输入起)
   */
  async run(
    session: Session,
    runtimeReporter?: Reporter,
    runtimeTracer?: Tracer,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const capability = this.host.sessionCapability(session);
    const ambientContext = engineSessionContext.getStore();
    if (ambientContext?.active && ambientContext.capability === capability) {
      throw new Error(`AgentEngine does not support re-entrant runs for Session ${session.id}`);
    }
    this.primaryUsage = emptyUsage();
    this.lastOutcome = { stopReason: "completed", primaryUsage: emptyUsage() };
    const run = () => {
      const context: EngineSessionExecutionContext = { capability, active: true };
      const boundTools = snapshotToolDefinitions(this.registry.getAvailableTools());
      const disclosureTurn = this.toolDisclosure?.beginTurn(boundTools);
      const boundStep = this.registry.captureStep?.(
        randomUUID(),
        boundTools.map((tool) => tool.name),
      );
      const executeTurn = () =>
        engineSessionContext.run(context, async () => {
          try {
            return await this.executeSession(
              session,
              runtimeReporter,
              runtimeTracer,
              signal,
              boundTools,
              disclosureTurn,
              boundStep,
            );
          } finally {
            // Detached work inherits AsyncLocalStorage. Seal only this finished execution so a
            // later exact Graph wake may reuse the same Session without weakening live re-entry.
            context.active = false;
            if (disclosureTurn) this.toolDisclosure?.endTurn(disclosureTurn);
          }
        });
      return disclosureTurn && this.toolDisclosure
        ? this.toolDisclosure.runInTurn(disclosureTurn, executeTurn)
        : executeTurn();
    };
    const execute = (): Promise<Message[]> => {
      return run().catch((error: unknown) => {
        this.publishOutcome(signal?.aborted || isAbortError(error) ? "interrupted" : "failed");
        throw error;
      });
    };
    const ambientRun = this.runtimePort?.currentRun();
    // Tests and explicit in-memory sessions intentionally skip durable runtime facts.
    if (!session.runtimeEventStore) {
      if (ambientRun && !ambientRun.claimsSession(session)) {
        throw new Error("An in-memory Session cannot run inside another RuntimeRun capability");
      }
      return execute();
    }
    // AgentRuntime already owns the canonical RuntimeEvent run. Direct embedders are
    // serialized here so one durable Session cannot execute overlapping model turns.
    if (ambientRun?.claimsSession(session)) {
      if (ambientRun.runtimeEventWriteGuard !== session) {
        throw new Error(
          `Runtime run ${ambientRun.runId} does not hold the exact Session write capability`,
        );
      }
      return execute();
    }
    return session
      .serialize(() => this.runWithRuntimeEvents(session, execute, signal))
      .catch((error: unknown) => {
        this.publishOutcome(signal?.aborted || isAbortError(error) ? "interrupted" : "failed");
        throw error;
      });
  }

  /** Structured terminal facts are available even after `run()` rejects. */
  getLastOutcome(): AgentRunOutcome {
    return structuredClone(this.lastOutcome);
  }

  private publishOutcome(stopReason: AgentRunStopReason): void {
    this.lastOutcome = { stopReason, primaryUsage: structuredClone(this.primaryUsage) };
  }

  private async runWithRuntimeEvents(
    session: Session,
    execute: () => Promise<Message[]>,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const runtimeStore = session.runtimeEventStore;
    const runtimePort = this.runtimePort;
    if (!runtimePort) {
      throw new Error("Durable AgentEngine execution requires an injected runtimePort");
    }
    if (!runtimeStore) {
      throw new Error("Durable AgentEngine execution requires the Session runtime store");
    }
    const runtimeCapability = session.runtimeEventCapability;
    if (!runtimeCapability) {
      throw new Error("Durable AgentEngine execution requires the Session runtime capability");
    }
    await runtimePort.reconcileIncompleteRuns({
      capability: runtimeCapability,
    });
    await runtimePort.repairSessionProjection(session, {
      capability: runtimeCapability,
    });
    const runtimeRun = await runtimePort.startRun({
      capability: runtimeCapability,
    });
    return runtimeRun.run(execute, signal);
  }

  private async executeSession(
    session: Session,
    runtimeReporter?: Reporter,
    runtimeTracer?: Tracer,
    signal?: AbortSignal,
    boundTools?: ToolDefinition[],
    disclosureTurn?: ToolDisclosureTurn,
    boundStep?: ToolExecutionStep,
  ): Promise<Message[]> {
    signal?.throwIfAborted();
    await session.flushPersistence();
    const reporter = runtimeReporter ?? this.reporter;
    const tracer = runtimeTracer ?? this.tracer;
    const collaborationMode = this.collaborationMode?.() ?? "agent";
    const rootSpan = tracer?.startRoot("Agent.Run", {
      sessionId: session.id,
      workDir: session.workDir,
      collaborationMode,
    });
    reporter.onStart(this.workDir);
    this.diagnostics.info(
      { sessionId: session.id, workDir: session.workDir, collaborationMode },
      `[Engine] 唤醒会话 [${session.id}],锁定工作区: ${session.workDir} (CollaborationMode: ${collaborationMode})`,
    );

    const runHistory = await this.readModelHistory(session);
    const anchorRun = this.runtimePort?.currentRun();
    const rawHistory = anchorRun?.claimsSession(session)
      ? await anchorRun.readSessionProjectionEntries()
      : undefined;
    const originalUser = rawHistory?.findLast(
      (entry) =>
        entry.message.role === "user" &&
        !entry.message.toolCallId &&
        entry.message.providerData?.["picoHiddenFromTranscript"] !== true,
    );
    const currentUserPrompt = originalUser?.message.content ?? latestVisibleUserInput(runHistory);
    this.currentUserEventId = originalUser?.eventId;
    const armedGoal = this.goalManager?.getActive();
    this.goalOnlyAnchor =
      !originalUser && !currentUserPrompt && armedGoal
        ? { id: armedGoal.id, revision: armedGoal.revision, condition: armedGoal.condition }
        : undefined;
    const taskIndex = runHistory.findLastIndex(
      (message) =>
        message.role === "user" && !message.toolCallId && message.content === currentUserPrompt,
    );
    this.currentTaskAnchor = originalUser
      ? structuredClone(originalUser.message)
      : taskIndex >= 0
        ? structuredClone(runHistory[taskIndex]!)
        : undefined;
    if (!this.currentTaskAnchor && this.goalOnlyAnchor)
      this.currentTaskAnchor = {
        role: "assistant",
        content: this.goalOnlyAnchor.condition,
        providerData: { picoKind: "host_goal_anchor" },
      };
    this.historicalImageKeys.clear();
    for (const message of runHistory.slice(0, Math.max(0, taskIndex))) {
      if (message.toolCallId && message.images?.length)
        this.historicalImageKeys.add(historicalImageKey(message));
    }
    const initialPromptLayers = await this.buildPromptLayers(currentUserPrompt, signal);
    const systemPrompt = initialPromptLayers.systemPrompt;
    let turnTail = initialPromptLayers.turnTail;
    signal?.throwIfAborted();

    let beforeLen = session.length;
    let turnCount = 0;
    let exhaustedReason: string | undefined;
    let stopReason: AgentRunStopReason = "completed";
    this.currentStepNumber = 0;
    this.compactionAttemptedThisRun = false;
    this.compactionFailedThisRun = false;
    this.overflowRecoveryUsed = false;
    this.omittedHistoricalImages.clear();
    this.lastAnchoredPromptTokens = undefined;
    this.lastReplyTokens = 0;
    this.acceptedHistoryPrefixCount = undefined;
    for (const message of [...runHistory].reverse()) {
      const anchor = message.providerData?.["picoContextUsageAnchor"];
      if (!anchor || typeof anchor !== "object") continue;
      const value = anchor as Record<string, unknown>;
      if (
        this.contextRouteIdentity &&
        value["route"] === this.contextRouteIdentity &&
        typeof value["input"] === "number" &&
        Number.isFinite(value["input"]) &&
        value["input"] > 0 &&
        typeof value["output"] === "number" &&
        Number.isFinite(value["output"]) &&
        value["output"] >= 0
      ) {
        this.lastAnchoredPromptTokens = value["input"] + value["output"];
        this.lastReplyTokens = value["output"];
        this.acceptedHistoryPrefixCount = runHistory.lastIndexOf(message);
      }
      break;
    }
    let consecutiveHookStopBlocks = 0;
    let planStopContinuations = 0;
    let graceCandidateTools: ToolDefinition[] = [];
    const runToolSnapshot =
      boundTools ?? snapshotToolDefinitions(this.registry.getAvailableTools());
    const fileHistory = this.host.createFileHistoryScope(session, this.registry);
    // The Main Loop:心跳开始 (ReAct 循环)
    try {
      for (;;) {
        signal?.throwIfAborted();
        await this.waitAtSafeBoundary?.();
        signal?.throwIfAborted();
        turnCount++;
        this.currentStepNumber = turnCount - 1;
        const turnBudget = this.budget.canStartTurn(turnCount);
        if (!turnBudget.allowed) {
          exhaustedReason = turnBudget.reason ?? `已达到最大轮次 ${this.maxTurns}`;
          stopReason = "step_limit";
          this.diagnostics.warn(
            { turnCount, maxTurns: this.maxTurns },
            `[Engine] ${exhaustedReason},准备触发 Grace Call 收尾`,
          );
          break;
        }
        await this.runtimePort?.currentRun()?.recordTurnStarted(turnCount);
        await this.runtimePort?.currentRun()?.assertNoUnresolvedToolEffects();
        // 首轮直接复用 run 开始时的分层结果，避免重复组装。后续轮次只刷新
        // turnTail，使 TodoStore/GoalManager 等共享状态可见；systemPrompt 保持冻结。
        if (turnCount > 1 && (this.promptLayersFactory || this.isPlanning())) {
          const fresh = await this.buildPromptLayers(currentUserPrompt, signal);
          turnTail = fresh.turnTail;
        }
        reporter.onTurnStart(turnCount);
        const turnSpan = rootSpan?.startChild(`Turn-${turnCount}`);
        this.registry.setPreWriteHook?.((toolName, args) =>
          fileHistory.trackToolWrite(toolName, args),
        );

        try {
          // 获取当前挂载的所有工具定义
          const allTools = runToolSnapshot;
          // 每次推理固定本 Step 可见集合；本轮工具披露在下一 Step 才生效。
          const availableTools = disclosureTurn
            ? [...disclosureTurn.snapshotForStep().tools]
            : allTools;
          // Plan 的终态只能由 submit_plan 形成。渐进披露不得把它（或 ask_user）
          // 隐藏，否则模型会看到 Plan Prompt，却没有完成协议所需的工具。
          // 这里仍使用与 safety middleware 相同的严格白名单，不扩大能力面。
          const providerTools = this.isPlanning()
            ? allTools.filter((tool) => isPlanProviderTool(tool.name))
            : availableTools;
          // A compacted tool result is legal only while this exact tool surface
          // contains a host-bound reader for the same session archive.
          this.runtimePort
            ?.currentRun()
            ?.setToolResultArchiveAvailable?.(
              providerTools.some(
                (tool) => this.registry.isToolResultArchiveReader?.(tool.name) === true,
              ),
            );
          const step = this.registry.captureStep?.(
            randomUUID(),
            providerTools.map((tool) => tool.name),
            boundStep,
          ) ?? {
            id: randomUUID(),
            visibleToolNames: new Set(providerTools.map((tool) => tool.name)),
          };

          // Archive views and safe semantic checkpoints preserve the canonical history.
          const contextChars = estimateTraceLength(
            appendTurnTail(
              [
                { role: "system", content: systemPrompt },
                ...(await this.readModelHistory(session)),
              ],
              turnTail,
              this.currentTaskAnchor,
              this.goalOnlyAnchor,
            ),
          );
          const compactedContext = await this.prepareModelContext(
            session,
            systemPrompt,
            turnTail,
            providerTools,
            turnSpan,
            signal,
          );
          const compactedChars = estimateTraceLength(compactedContext);
          turnSpan?.addAttributes({
            contextMessageCount: session.length + 1,
            compactedMessageCount: compactedContext.length,
            contextChars,
            compactedChars,
            availableToolCount: providerTools.length,
          });
          recordCompaction(turnSpan, contextChars, compactedChars);

          // ====================================================================
          // 【Steer A 点】(ROADMAP 3.2):provider 调用前,把 pending steer 文本
          // 临时拼进 compactedContext 末尾。本轮模型立即看到,
          // 不落 session;真正的落盘在下方 C 点(工具结果 append 后)。
          // 用 peek 而非 drain:让本轮先"瞥见",待本轮工具执行完再正式入 session。
          // ====================================================================
          const pendingSteer = this.steerQueue?.peek();
          if (pendingSteer) {
            compactedContext.push({
              role: "user",
              content: `[STEER] ${pendingSteer}`,
              providerData: { picoKind: "steer", picoHiddenFromTranscript: true },
            });
          }
          graceCandidateTools = [...providerTools];
          const actionSpan = turnSpan?.startChild("LLM.Action", {
            inputMessageCount: compactedContext.length,
            availableToolCount: providerTools.length,
            ...(this.toolDisclosure ? { totalToolCount: allTools.length } : {}),
          });
          let responseMsg: Message;
          const costBefore = session.totalCostCNY;
          try {
            reporter.onThinking();
            responseMsg = await this.generateWithOverflowRetry(
              session,
              systemPrompt,
              turnTail,
              providerTools,
              compactedContext,
              reporter,
              actionSpan,
              signal,
              !this.overflowRecoveryUsed,
            );
            signal?.throwIfAborted();
            // 若本轮内部触发了模型摘要压缩(session.history 被缩短),调整 beforeLen
            // 让返回切片包含摘要起的所有消息(对标硬重置路径的 beforeLen 调整)
            if (!this.isRuntimeSession(session) && session.length < beforeLen) {
              beforeLen = 0;
            }
            recordLlmResponse(actionSpan, responseMsg);
            const budgetDecision = this.consumeResponseBudget(session, responseMsg, costBefore);
            if (!budgetDecision.allowed) {
              exhaustedReason = budgetDecision.reason;
            }
          } catch (err) {
            recordTraceError(actionSpan, err);
            throw err;
          } finally {
            reporter.onThinkingEnd?.();
            actionSpan?.end();
          }

          const toolCalls = responseMsg.toolCalls ?? [];
          if (this.controlPlanePresentation && toolCalls.length > 0) {
            reporter.onAssistantResponseSuppressed?.("internal-control");
            responseMsg = {
              ...responseMsg,
              providerData: {
                ...responseMsg.providerData,
                picoKind: "control_plane_tool_round",
                picoPresentationAudience: "internal",
                picoHiddenFromTranscript: true,
              },
            };
          }
          // 将大模型的行动响应持久化到 Session。
          await session.commitMessages(responseMsg);
          compactedContext.push(responseMsg);
          const settledResults: Array<ToolExecutionOutcome | undefined> = new Array(
            toolCalls.length,
          );
          const scheduled: Array<Promise<ToolExecutionOutcome>> = [];
          const completedToolReportIndexes: number[] = [];
          let hasFileEffects = false;
          let fileEffectToolNames: string[] = [];
          let abortSettlement: Promise<void> | undefined;
          const waitForAbortSettlement = (): Promise<void> => {
            abortSettlement ??= (async () => {
              const settledBeforeDeadline = await raceWithDeadline(
                scheduled,
                TOOL_SETTLE_TIMEOUT_MS,
              );
              if (!settledBeforeDeadline) {
                try {
                  reporter.onMessage(
                    "取消尚未完成：工作区写操作仍在执行，当前运行与工作区隔离会保持到操作收口。",
                  );
                } catch (error) {
                  this.diagnostics.warn(
                    { error: String(error) },
                    "[Engine] 取消未收口提示未能显示",
                  );
                }
                this.diagnostics.warn(
                  { timeoutMs: TOOL_SETTLE_TIMEOUT_MS, toolNames: fileEffectToolNames },
                  "[Engine] 取消期限已到，但工作区写工具仍未收口；继续保留 Run/Session 隔离",
                );
              }
              await Promise.allSettled(scheduled);
            })();
            return abortSettlement;
          };
          const onAbort = () => {
            if (hasFileEffects) void waitForAbortSettlement();
          };
          let toolProtocolClosed = toolCalls.length === 0;
          let toolStartsRecorded = toolCalls.length === 0;
          const closeToolProtocol = async (failure: ToolProtocolFailure): Promise<void> => {
            if (toolProtocolClosed) return;
            await this.closeToolProtocolBatch(
              session,
              toolCalls,
              settledResults,
              completedToolReportIndexes,
              failure,
              reporter,
            );
            toolProtocolClosed = true;
          };
          const failToolProtocol = async (error: unknown): Promise<never> => {
            // loop-1 兜底:仅依赖工具协作收口存在死锁风险(未来工具/卡 IO 不响应
            // signal 时 Promise.allSettled 永远挂起,主循环卡死)。TOOL_SETTLE_TIMEOUT_MS
            // 超时强制继续,放弃等待 settleOnAbort 任务的真实收口,优先保证 run 终止。
            // loop-6:定时器句柄清理已收敛进 raceWithDeadline(范式同 retry.ts
            // abortableSleep 的 clearTimeout),杜绝正常批次下的悬挂定时器泄漏。
            await raceWithDeadline(scheduled, TOOL_SETTLE_TIMEOUT_MS);
            if (error instanceof ToolCommitBoundaryError) throw error;
            // The assistant tool-call batch is durable, but no ToolResult may
            // become canonical until its structured starts are known durable.
            // Reconciliation will later close this still-pending model batch.
            if (!toolStartsRecorded) throw error;
            try {
              await closeToolProtocol(toolProtocolFailureFrom(error, signal));
            } catch (closureError) {
              throw new AggregateError(
                [error, closureError],
                "Agent run failed and its committed tool-call batch could not be closed",
                { cause: closureError },
              );
            }
            throw error;
          };

          try {
            const durableStarts = await this.recordAcceptedToolCalls(
              session,
              toolCalls,
              this.runtimePort?.currentRun(),
            );
            toolStartsRecorded = true;
            this.publishAcceptedToolCalls(reporter, toolCalls, durableStarts);
            this.onTurn?.({ turn: turnCount, message: responseMsg });
            if (exhaustedReason) {
              stopReason = "step_limit";
              await closeToolProtocol({
                status: "cancelled",
                reason: `执行预算已耗尽: ${exhaustedReason}`,
              });
              break;
            }

            // 模型回复纯文本时广播 (通常是思考过程或最终结果)
            if (responseMsg.content) {
              await this.reportMessage(reporter, responseMsg.content, signal);
            }

            if (toolCalls.length === 0 && responseMsg.providerData?.["finishReason"] === "length") {
              stopReason = "output_limit";
              reporter.onMessage(
                "模型输出达到长度上限；以上为部分回复，尚未完整完成。请继续提问以接着处理。",
              );
              reporter.onFinish();
              break;
            }

            // 3. 退出条件:模型没有请求任何工具调用,说明任务完成,挂起等待下一条指令
            if (toolCalls.length === 0) {
              if (this.isPlanning() && !this.planHandoff?.hasPending()) {
                if (planStopContinuations >= MAX_PLAN_STOP_CONTINUATIONS) {
                  throw new Error(
                    "Plan Mode 模型连续停止但未调用 submit_plan，规划 Run 不能作为成功完成。",
                  );
                }
                planStopContinuations++;
                await session.commitMessages({
                  role: "user",
                  content:
                    "[Plan continuation] 规划尚未提交。继续调查或整理方案，完成后必须调用 submit_plan；不要仅用文字结束。",
                  providerData: {
                    picoKind: "plan_continuation",
                    picoHiddenFromTranscript: true,
                  },
                });
                continue;
              }
              const stopHookDecision = await this.hookService?.dispatch(
                "Stop",
                { reason: "model_stop", response: responseMsg.content },
                { ...(signal === undefined ? {} : { signal }) },
              );
              signal?.throwIfAborted();
              const hookRequestsContinuation = stopHookDecision?.decision === "deny";
              const hookCanContinue = hookRequestsContinuation && consecutiveHookStopBlocks < 3;
              if (hookCanContinue) consecutiveHookStopBlocks++;
              else if (!hookRequestsContinuation) consecutiveHookStopBlocks = 0;
              // 3.7: host 可决定续接(返回 {continue:true} 则不退出,append 续接消息继续)
              const decision = hookCanContinue
                ? {
                    continue: true,
                    continuePrompt:
                      stopHookDecision?.additionalContext ??
                      stopHookDecision?.reason ??
                      "Stop hook 要求继续推进任务。",
                  }
                : await this.shouldContinueAfterStop?.({
                    turn: turnCount,
                    lastMessage: responseMsg,
                  });
              signal?.throwIfAborted();

              // steer 可能在最后一次 provider 调用期间到达。必须在真正 stop
              // 前同步 drain 并续接本轮，否则它会泄漏到下一次无关 run。
              const stopSteers = this.steerQueue?.drain() ?? [];
              for (const text of stopSteers) {
                await session.commitMessages({
                  role: "user",
                  content: text,
                  providerData: { picoKind: "steer" },
                });
              }
              if (decision?.continue) {
                await session.commitMessages({
                  role: "user",
                  content: decision.continuePrompt ?? "请继续推进任务。",
                  providerData: { picoKind: "continuation", picoHiddenFromTranscript: true },
                });
              }
              if (stopSteers.length > 0 || decision?.continue) {
                continue; // 不 break,回 for(;;) 顶部继续下一轮
              }

              reporter.onFinish();
              break;
            }

            // A pause requested during provider inference takes effect before any new tool starts.
            // A pause requested while tools are running is observed at the next loop boundary,
            // after the whole scheduled batch and file journal have safely settled.
            await this.waitAtSafeBoundary?.();
            signal?.throwIfAborted();
          } catch (error) {
            await failToolProtocol(error);
          }

          // 4. 执行行动 (Action) 与 获取观察结果 (Observation)
          // 资源冲突图调度(对标 kimi-code ToolScheduler):工具按文件路径 × 操作类型
          // 声明访问意图,调度器在冲突图上做最大独立集贪心并行。
          //   - 不冲突(read+read / write 不同文件)→ 并行
          //   - 冲突(同文件含写 / kind:"all")→ 串行
          // 结果按 provider 原始顺序回传(add 顺序即 resolve 顺序)。
          // maxConcurrency 限制并发执行的工具数，防止一批大量不冲突的
          // 只读工具同时发起 I/O。
          let scheduler: ToolScheduler<ToolExecutionOutcome> | undefined;
          let results: ToolExecutionOutcome[] = [];
          const submitPlanIndex = toolCalls.findIndex((call) => call.name === "submit_plan");
          const submitPlanCall = submitPlanIndex >= 0 ? toolCalls[submitPlanIndex] : undefined;
          try {
            try {
              const getAccesses = this.registry.getAccesses;
              const fileSideEffectKinds = toolCalls.map((call) =>
                fileSideEffectKind(this.registry, call),
              );
              hasFileEffects = fileSideEffectKinds.some((kind) => kind !== "none");
              fileEffectToolNames = toolCalls
                .filter((_, index) => fileSideEffectKinds[index] !== "none")
                .map((toolCall) => toolCall.name);
              if (hasFileEffects) {
                await fileHistory.beginJournal(signal);
                if (toolCalls.some((call) => isBackgroundBashCall(call))) {
                  fileHistory.addJournalWarning(
                    "background bash 在工具返回后仍可继续写入，本轮 rewind 只覆盖返回前的变化",
                  );
                }
              }
              scheduler = new ToolScheduler<ToolExecutionOutcome>({
                maxConcurrency: AgentEngine.MAX_TOOL_CONCURRENCY,
                ...(signal === undefined ? {} : { signal }),
              });
              for (const [index, tc] of toolCalls.entries()) {
                const execution: Promise<ToolExecutionOutcome> =
                  memoryStepRejects(toolCalls, index) && !submitPlanCall
                    ? Promise.resolve(
                        buildRejectedToolResult(
                          tc,
                          "memory_remember 必须独占模型工具步骤；请在下一步单独调用。",
                          "exclusive-memory-rejection",
                          this.runtimePort?.currentRun(),
                        ),
                      )
                    : submitPlanCall && index !== submitPlanIndex
                      ? Promise.resolve(
                          buildPlanSubmitSiblingRejection(
                            tc,
                            submitPlanCall,
                            this.runtimePort?.currentRun(),
                          ),
                        )
                      : scheduler.add({
                          accesses: getAccesses
                            ? getAccesses.call(this.registry, tc)
                            : ToolAccesses.all(),
                          // 文件事务只能在活跃写任务的 start Promise 真实收口后提交，
                          // 故所有文件类工具在 abort 时一律等待 settle。文件写很快完成、
                          // 不会无限挂起；即便工具不协作 signal，failToolProtocol / finally
                          // 的 10s 超时兜底也会强制收口，防止主循环卡死（loop-1）。
                          settleOnAbort: fileSideEffectKinds[index] !== "none",
                          start: async () => {
                            signal?.throwIfAborted();
                            return this.runtimePort
                              ? this.runtimePort.runWithToolCall(tc.id, () =>
                                  this.runOneTool(tc, reporter, turnSpan, signal, step),
                                )
                              : this.runOneTool(tc, reporter, turnSpan, signal, step);
                          },
                        });
                scheduled.push(
                  execution.then((result) => {
                    settledResults[index] = result;
                    completedToolReportIndexes.push(index);
                    return result;
                  }),
                );
              }
              if (hasFileEffects && signal) {
                signal.addEventListener("abort", onAbort, { once: true });
                if (signal.aborted) onAbort();
              }
              results = await Promise.all(scheduled);
              signal?.throwIfAborted();
            } finally {
              const settledBeforeDeadline = await raceWithDeadline(
                scheduled,
                TOOL_SETTLE_TIMEOUT_MS,
              );
              if (!settledBeforeDeadline && hasFileEffects) {
                if (signal?.aborted) {
                  await waitForAbortSettlement();
                } else {
                  this.diagnostics.warn(
                    { timeoutMs: TOOL_SETTLE_TIMEOUT_MS, toolNames: fileEffectToolNames },
                    "[Engine] 工作区写工具超过收口期限仍未结束；保留 Run/Session 隔离",
                  );
                  await Promise.allSettled(scheduled);
                }
              }
              if (signal?.aborted && hasFileEffects) await waitForAbortSettlement();
              signal?.removeEventListener("abort", onAbort);
              scheduler?.dispose();
            }
          } catch (error) {
            await failToolProtocol(error);
          }

          const observations: Message[] = new Array(toolCalls.length);
          const reminderMessages: Message[] = [];
          for (let i = 0; i < results.length; i++) {
            const { message, reminder } = results[i]!;
            observations[i] = message;
            if (reminder) {
              reminderMessages.push(reminder);
            }
          }

          // 将所有 Observation 持久化到 Session,开启下一轮复盘与推理
          await session.commitMessages(...observations);
          toolProtocolClosed = true;
          // Reporter 是派生展示层。必须等 canonical ToolResult durable 且 Session
          // 投影完成后再通知；否则 Reporter 异常会让 pending actual 与 synthetic
          // closure 错配。按工具实际完成顺序保持并发批次既有的展示次序。
          await this.publishCommittedToolBatch(
            reporter,
            toolCalls,
            results,
            completedToolReportIndexes,
          );
          const successfulTerminalTool = toolCalls.some(
            (call, index) =>
              this.stopAfterSuccessfulToolNames.has(call.name) &&
              results[index]?.report.status === "succeeded",
          );
          if (successfulTerminalTool) {
            if (
              toolCalls.some(
                (call, index) =>
                  call.name === "submit_plan" && results[index]?.report.status === "succeeded",
              )
            ) {
              stopReason = "plan_handoff";
            }
            reporter.onFinish();
            break;
          }
          if (this.planHandoff?.hasPending()) {
            this.planHandoff.consume();
            stopReason = "plan_handoff";
            reporter.onFinish();
            break;
          }
          if (reminderMessages.length > 0) {
            await session.commitMessages(...reminderMessages);
          }

          // ====================================================================
          // 【Steer C 点】(ROADMAP 3.2):工具结果落地后,drain 整个 steer 队列,
          // 把每条引导文本落成一条 user 消息写进 session。
          // 下一轮 getModelContext 自动浮现 → 永久可见。drain 清空队列,
          // 避免重复注入。与上方 A 点(本轮临时 peek)配合形成"先瞥见后落盘"。
          // ====================================================================
          const steerTexts = this.steerQueue?.drain() ?? [];
          for (const text of steerTexts) {
            await session.commitMessages({
              role: "user",
              content: text,
              providerData: { picoKind: "steer" },
            });
          }

          // ====================================================================
          // 在工具批次结束后检查是否需要主动压缩：
          // 此时工具结果、reminder、stallWarning、steer 都已 commitMessages 落盘,
          // 已完成的工具批次在下一次请求前统一检查上下文。
          // 失败 fail-open,不阻塞主循环。
          // ====================================================================
          // The next provider request runs the single declared-window compaction gate.
        } finally {
          turnSpan?.end();
        }
      }
      if (exhaustedReason) {
        stopReason = "step_limit";
        signal?.throwIfAborted();
        await this.runGraceCall(
          session,
          systemPrompt,
          turnTail,
          graceCandidateTools,
          exhaustedReason,
          reporter,
          rootSpan,
          signal,
        );
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) reporter.onInterrupted?.();
      await this.onRunInterrupted?.(
        signal?.aborted || isAbortError(error)
          ? "Run was cancelled."
          : `Run failed: ${error instanceof Error ? error.message : String(error)}`,
      ).catch((hookError) =>
        this.diagnostics.warn({ hookError: String(hookError) }, "[Engine] 运行中断收口失败"),
      );
      throw error;
    } finally {
      const changedPaths = await fileHistory.commit();
      if (changedPaths.length > 0) {
        await this.hookService?.dispatch("FileChanged", {
          paths: changedPaths,
          origin: "internal",
        });
      }
      fileHistory.finish();
      rootSpan?.end();
      if (rootSpan) {
        const tracePath = this.host.exportTrace(rootSpan, session);
        this.diagnostics.info({ tracePath }, `[Tracing] 执行回放链路已保存: ${tracePath}`);
      }
    }

    await this.onRunComplete?.();
    this.publishOutcome(stopReason);

    // 返回本轮新增的消息序列(从用户输入起到最终答案止)
    const runMessages = session.getHistory().slice(beforeLen);
    assertRunProducedModelOutput(runMessages);
    return runMessages;
  }

  /**
   * Acceptance is the single durable start boundary. Reporter callbacks happen
   * only after the complete structured batch has committed.
   */
  private async recordAcceptedToolCalls(
    session: Session,
    toolCalls: readonly ToolCall[],
    runtimeRun: EngineRuntimeRun | undefined,
  ): Promise<readonly CanonicalTranscriptToolStart[] | undefined> {
    if (toolCalls.length === 0) return [];
    if (this.controlPlanePresentation) return undefined;
    const durableStarts = runtimeRun
      ? await runtimeRun.recordTranscriptToolStarts(session, toolCalls)
      : undefined;
    if (durableStarts && durableStarts.length !== toolCalls.length) {
      throw new Error("Durable tool start batch must contain every accepted provider call");
    }
    return durableStarts;
  }

  /** Notify every accepted call exactly once in provider order. */
  private publishAcceptedToolCalls(
    reporter: Reporter,
    toolCalls: readonly ToolCall[],
    durableStarts: readonly CanonicalTranscriptToolStart[] | undefined,
  ): void {
    let firstError: unknown;
    for (const [index, toolCall] of toolCalls.entries()) {
      if (this.controlPlanePresentation) continue;
      const durableStart: CanonicalTranscriptToolStart | undefined = durableStarts?.[index];
      try {
        reporter.onToolCall(
          toolCall.name,
          toolCall.arguments,
          toolCall.id,
          durableStart ? structuredClone(durableStart) : undefined,
        );
      } catch (error) {
        firstError ??= error;
        this.diagnostics.warn(
          { error: String(error), tool: toolCall.name },
          "[Engine] ToolCall start 已持久化，但 Reporter 通知失败",
        );
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async closeToolProtocolBatch(
    session: Session,
    toolCalls: readonly ToolCall[],
    settledResults: readonly (ToolExecutionOutcome | undefined)[],
    completedToolReportIndexes: readonly number[],
    failure: ToolProtocolFailure,
    reporter: Reporter,
  ): Promise<void> {
    const syntheticIndexes: number[] = [];
    const outcomes = toolCalls.map((toolCall, index) => {
      const settled = settledResults[index];
      if (settled) return settled;
      const synthetic = buildSyntheticToolObservation(
        toolCall,
        failure,
        this.runtimePort?.currentRun(),
      );
      syntheticIndexes.push(index);
      return synthetic;
    });

    const reminders = settledResults.flatMap((result) =>
      result?.reminder ? [result.reminder] : [],
    );
    await session.commitMessages(...outcomes.map((outcome) => outcome.message), ...reminders);
    // Settled outcomes are notified in their true completion order. Calls without
    // an outcome become synthetic only after the batch closes, so they follow in
    // provider order. Every notification happens after the whole canonical batch
    // is durable, and a broken Reporter cannot mask the original protocol failure.
    await this.publishCommittedToolBatch(
      reporter,
      toolCalls,
      outcomes,
      [...completedToolReportIndexes, ...syntheticIndexes],
      false,
    );
  }

  private async publishCommittedToolBatch(
    reporter: Reporter,
    toolCalls: readonly ToolCall[],
    outcomes: readonly ToolExecutionOutcome[],
    notificationOrder: readonly number[],
    propagateErrors = true,
  ): Promise<void> {
    if (toolCalls.length !== outcomes.length) {
      throw new Error("ToolResult batch calls and outcomes must have the same length");
    }
    if (toolCalls.length === 0) return;
    if (
      notificationOrder.length !== toolCalls.length ||
      new Set(notificationOrder).size !== toolCalls.length
    ) {
      throw new Error("ToolResult notification order must contain every batch index exactly once");
    }

    let firstError: unknown;
    try {
      await this.publishCommittedToolResults(
        reporter,
        notificationOrder.map((index) => {
          const call = toolCalls[index];
          const outcome = outcomes[index];
          if (!call || !outcome) {
            throw new Error(`ToolResult notification index is invalid: ${String(index)}`);
          }
          return { call, envelope: outcome.report };
        }),
      );
    } catch (error) {
      firstError = error;
    }

    try {
      await this.hookService?.dispatch("PostToolBatch", {
        tools: toolCalls.map((call, index) => ({
          tool_name: call.name,
          tool_input: parseHookToolArguments(call.arguments),
          tool_call_id: call.id,
          tool_result: structuredClone(outcomes[index]!.report),
        })),
      });
    } catch (error) {
      firstError ??= error;
      this.diagnostics.warn(
        { error: String(error), toolCount: toolCalls.length },
        "[Engine] ToolResult 批次已持久化，但 PostToolBatch Hook 通知失败",
      );
    }

    if (propagateErrors && firstError !== undefined) throw firstError;
  }

  private async publishCommittedToolResults(
    reporter: Reporter,
    results: readonly { call: ToolCall; envelope: ToolResultEnvelope }[],
    propagateErrors = true,
  ): Promise<void> {
    let firstError: unknown;
    for (const { call, envelope } of results) {
      try {
        if (!this.controlPlanePresentation) reporter.onToolResult(structuredClone(envelope));
      } catch (error) {
        firstError ??= error;
        this.diagnostics.warn(
          { error: String(error), tool: envelope.toolName },
          "[Engine] ToolResult 已持久化，但 Reporter 通知失败",
        );
      }
      try {
        await this.hookService?.dispatch(
          envelope.status === "succeeded" ? "PostToolUse" : "PostToolUseFailure",
          {
            tool_name: call.name,
            tool_input: parseHookToolArguments(call.arguments),
            tool_call_id: call.id,
            tool_result: structuredClone(envelope),
          },
        );
      } catch (error) {
        firstError ??= error;
        this.diagnostics.warn(
          { error: String(error), tool: envelope.toolName },
          "[Engine] ToolResult 已持久化，但 PostToolUse Hook 通知失败",
        );
      }
      try {
        await this.postToolResultHook?.(call, structuredClone(envelope));
      } catch (error) {
        firstError ??= error;
        this.diagnostics.warn(
          { error: String(error), tool: envelope.toolName },
          "[Engine] ToolResult 已持久化，但宿主结果 Hook 通知失败",
        );
      }
    }
    if (propagateErrors && firstError !== undefined) throw firstError;
  }

  /** 执行单个工具调用并返回观察结果消息 + 原始结果 (带日志 + 错误自愈注入) */
  private async runOneTool(
    toolCall: ToolCall,
    reporter: Reporter,
    parentSpan?: Span,
    signal?: AbortSignal,
    step?: ToolExecutionStep,
  ): Promise<ToolExecutionOutcome> {
    const toolSpan = parentSpan?.startChild("Tool.Execute", {
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      arguments: toolCall.arguments,
    });
    try {
      signal?.throwIfAborted();
      const guardDecision = this.guardrail.beforeCall(toolCall);
      const runtimeRun = this.runtimePort?.currentRun();
      let result: ToolResult;
      let runtimeStatus: RuntimeToolResultStatus;
      let dispatched = false;
      if (!guardDecision.allowed) {
        await this.hookService?.dispatch(
          "PermissionDenied",
          {
            tool_name: toolCall.name,
            tool_input: parseHookToolArguments(toolCall.arguments),
            tool_call_id: toolCall.id,
            source: "guardrail",
            reason: guardDecision.reason ?? "未知 Guardrail 原因",
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        result = {
          toolCallId: toolCall.id,
          output: `执行被 Guardrail 阻断。原因: ${guardDecision.reason ?? "未知"}`,
          isError: true,
        };
        runtimeStatus = "rejected";
      } else {
        signal?.throwIfAborted();
        // Registry 在最终参数/权限与资源准入通过后，物理执行前提交 T1。
        result = await this.registry.execute(toolCall, {
          ...(signal === undefined ? {} : { signal }),
          ...(step === undefined ? {} : { step }),
          origin: "model",
          beforeDispatch: async (finalCall) => {
            await runtimeRun?.recordToolStarted(finalCall.id, finalCall.name, finalCall.arguments, {
              ...(step === undefined ? {} : { step }),
              origin: "model",
              ...(this.registry.getRecoveryPolicy
                ? { recoveryPolicy: this.registry.getRecoveryPolicy(finalCall.name, step) }
                : {}),
              argumentRedactionSecrets: this.toolResultRedactionSecrets,
            });
            dispatched = true;
          },
          onOutput: ({ stream, chunk }) => {
            // 精确值可能横跨多个 chunk，不能安全地逐块替换。启用宿主清理边界时
            // 禁止转发原始流；完成后的 ToolResult 仍会以已清理形式正常发布。
            if (!signal?.aborted && this.toolResultRedactionSecrets.length === 0) {
              reporter.onToolOutput?.(toolCall.name, stream, chunk, toolCall.id);
            }
          },
        });
        runtimeStatus = !dispatched ? "rejected" : result.isError ? "failed" : "succeeded";
      }
      result = redactToolResult(result, this.toolResultRedactionSecrets);

      // 【核心拦截与注入】工具执行失败时,交由 RecoveryManager 诊断并注入"锦囊妙计"。
      // 化被动为主动:不再冷冰冰陈述报错,而是给出带强烈倾向性的行动指南,
      // 引导大模型进入标准排障 SOP(如"请先使用 read_file 重新查看文件")。
      let finalOutput = result.output;
      if (result.isError) {
        finalOutput = this.recovery.analyzeAndInject(toolCall.name, result.output);
        this.diagnostics.warn(
          { tool: toolCall.name },
          `-> [Recovery] ❌ 注入救援指南: ${toolCall.name}`,
        );
      }
      const readOnly = this.registry.isReadOnlyTool?.(toolCall.name) ?? false;
      const reminder = guardDecision.allowed
        ? this.guardrail.afterCall(toolCall, result, { readOnly })
        : null;
      const builtResult = runtimeRun
        ? await this.buildRuntimeToolResultMessage(
            runtimeRun,
            toolCall,
            result,
            finalOutput,
            runtimeStatus,
          )
        : buildEphemeralToolResult(toolCall, result, finalOutput, runtimeStatus, this.diagnostics);
      const { message, envelope } = builtResult;

      try {
        toolSpan?.addAttributes({
          isError: result.isError,
          outputPreview: truncateCodePoints(message.content, 500),
          rawOutputPreview:
            finalOutput === result.output ? undefined : truncateCodePoints(result.output, 500),
        });
      } catch (error) {
        this.diagnostics.warn(
          { error: String(error), tool: toolCall.name },
          "[Tracing] ToolResult 属性记录失败",
        );
      }
      return {
        message,
        report: envelope,
        ...(reminder ? { reminder } : {}),
      };
    } catch (err) {
      recordTraceError(toolSpan, err);
      throw err;
    } finally {
      try {
        toolSpan?.end();
      } catch (error) {
        this.diagnostics.warn(
          { error: String(error), tool: toolCall.name },
          "[Tracing] Tool span 收口失败",
        );
      }
    }
  }

  private async buildRuntimeToolResultMessage(
    runtimeRun: EngineRuntimeRun,
    toolCall: ToolCall,
    result: ToolResult,
    modelOutput: string,
    status: RuntimeToolResultStatus,
  ): Promise<{ message: Message; envelope: ToolResultEnvelope }> {
    const built = buildRuntimeToolResultInput(
      toolCall,
      result,
      modelOutput,
      status,
      this.diagnostics,
    );
    return {
      message:
        status === "rejected"
          ? runtimeRun.registerUndispatchedToolResult(built.input)
          : runtimeRun.registerToolResult(built.input),
      envelope: built.envelope,
    };
  }

  private async runGraceCall(
    session: Session,
    systemPrompt: string,
    turnTail: string,
    candidateTools: ToolDefinition[],
    reason: string,
    reporter: Reporter,
    parentSpan?: Span,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const preserveToolPrefix =
      candidateTools.length > 0 &&
      this.provider.requestCapabilities?.toolChoiceNoneWithTools === true;
    // Claude 的 auto → none 会使 messages 层重新计算；保留相同 tools 后，
    // 显式 tools/system cache breakpoint 仍可复用，避免 grace 整段前缀全失效。
    const graceTools = preserveToolPrefix ? candidateTools : [];
    // 本轮 Goal/Plan/Todo 已在 ephemeral turn tail 中可见，grace 消息只持久化控制指令。
    const gracePrompt = `[SYSTEM] 已达执行预算: ${reason}。立即停止工具调用,用纯文本总结:1)已完成 2)未完成 3)下一步建议。`;
    await session.commitMessages({
      role: "user",
      content: gracePrompt,
      providerData: { picoKind: "grace", picoHiddenFromTranscript: true },
    });
    const graceSpan = parentSpan?.startChild("LLM.GraceCall", {
      reason,
      availableToolCount: graceTools.length,
      toolChoiceNone: preserveToolPrefix,
    });
    try {
      const context = await this.prepareModelContext(
        session,
        systemPrompt,
        turnTail,
        graceTools,
        graceSpan,
        signal,
      );
      const costBefore = session.totalCostCNY;
      const providerResponse = await withProviderCallContext({ purpose: "grace" }, () =>
        this.generateWithOverflowRetry(
          session,
          systemPrompt,
          turnTail,
          graceTools,
          context,
          reporter,
          graceSpan,
          signal,
          false,
          preserveToolPrefix ? { toolChoice: "none" } : undefined,
        ),
      );
      signal?.throwIfAborted();
      // A compatible endpoint may ignore tool_choice:none. Grace never executes tools,
      // and it must not persist an unmatched assistant tool_use into the next request.
      const response: Message = { ...providerResponse };
      if (response.toolCalls !== undefined) {
        graceSpan?.addAttributes({ discardedToolCallCount: response.toolCalls.length });
        delete response.toolCalls;
      }
      if (response.content.trim().length === 0) {
        response.content = "已达执行预算，但模型未返回可用的纯文本总结。";
      }
      recordLlmResponse(graceSpan, response);
      // Grace Call is the one permitted over-budget summary; its usage remains part of
      // the primary execution total reported to the Host.
      this.consumeResponseBudget(session, response, costBefore);
      await session.commitMessages(response);
      if (response.content) {
        await this.reportMessage(reporter, response.content, signal);
      }
      reporter.onFinish();
    } catch (err) {
      recordTraceError(graceSpan, err);
      throw err;
    } finally {
      graceSpan?.end();
    }
  }

  private consumeResponseBudget(
    session: Session,
    response: Message,
    costBefore: number,
  ): BudgetDecision {
    const decisions: BudgetDecision[] = [];
    if (response.usage) {
      this.primaryUsage = {
        ...this.primaryUsage,
        promptTokens: this.primaryUsage.promptTokens + Math.max(0, response.usage.promptTokens),
        completionTokens:
          this.primaryUsage.completionTokens + Math.max(0, response.usage.completionTokens),
        ...(response.usage.inputTokens !== undefined
          ? {
              inputTokens:
                (this.primaryUsage.inputTokens ?? 0) + Math.max(0, response.usage.inputTokens),
            }
          : {}),
        ...(response.usage.cacheReadTokens !== undefined
          ? {
              cacheReadTokens:
                (this.primaryUsage.cacheReadTokens ?? 0) +
                Math.max(0, response.usage.cacheReadTokens),
            }
          : {}),
        ...(response.usage.cacheWriteTokens !== undefined
          ? {
              cacheWriteTokens:
                (this.primaryUsage.cacheWriteTokens ?? 0) +
                Math.max(0, response.usage.cacheWriteTokens),
            }
          : {}),
        ...(response.usage.reasoningTokens !== undefined
          ? {
              reasoningTokens:
                (this.primaryUsage.reasoningTokens ?? 0) +
                Math.max(0, response.usage.reasoningTokens),
            }
          : {}),
        ...(response.usage.reportedFields !== undefined
          ? {
              reportedFields: [
                ...new Set([
                  ...(this.primaryUsage.reportedFields ?? []),
                  ...response.usage.reportedFields,
                ]),
              ],
            }
          : {}),
      };
      // Each independent Session owns its usage anchor; children never mutate the parent anchor.
      {
        const input = response.usage.promptTokens;
        const output = response.usage.completionTokens;
        if (Number.isFinite(input) && input > 0 && Number.isFinite(output) && output >= 0) {
          this.lastAnchoredPromptTokens = input + output;
          this.lastReplyTokens = output;
          if (this.contextRouteIdentity)
            response.providerData = {
              ...response.providerData,
              picoContextUsageAnchor: { route: this.contextRouteIdentity, input, output },
            };
        }
      }
      decisions.push(this.budget.consumeUsage(response.usage));
    }

    const accountedCost = this.accountedSessionCostCNY.get(session) ?? costBefore;
    const observedCost = session.totalCostCNY;
    const costDelta = Math.max(0, observedCost - accountedCost);
    this.accountedSessionCostCNY.set(session, Math.max(accountedCost, observedCost));
    if (costDelta > 0) {
      decisions.push(this.budget.consumeCost(costDelta));
    }
    return decisions.find((decision) => !decision.allowed) ?? { allowed: true };
  }

  private async reportMessage(
    reporter: Reporter,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> {
    reporter.onMessage(content);
    await this.hookService?.dispatch(
      "MessageDisplay",
      { role: "assistant", content },
      { ...(signal === undefined ? {} : { signal }) },
    );
  }
}

function recordCompaction(span: Span | undefined, beforeChars: number, afterChars: number): void {
  if (!span || beforeChars === afterChars) {
    return;
  }
  const compactionSpan = span.startChild("Context.Compaction", {
    beforeChars,
    afterChars,
  });
  compactionSpan.end();
}

function recordLlmResponse(span: Span | undefined, response: Message): void {
  span?.addAttributes({
    outputContentLength: response.content.length,
    toolCallCount: response.toolCalls?.length ?? 0,
    promptTokens: response.usage?.promptTokens,
    completionTokens: response.usage?.completionTokens,
  });
}

function recordTraceError(span: Span | undefined, error: unknown): void {
  span?.addAttributes({
    isError: true,
    outputPreview: truncateCodePoints(error instanceof Error ? error.message : String(error), 500),
  });
}

/**
 * 空 run 防线：主循环正常走完但本轮没有任何带内容/工具调用的 assistant 消息，
 * 几乎必是 provider 端点返回了空流（网关 200 + 0 字节 SSE 的实测形态，会话层
 * 表现为 run "succeeded" 但零 assistantMessage，TUI 无任何显示）。此处
 * fail-loud 抛错，复用既有 run 失败可见性链路，把静默空回合变成可诊断错误。
 */
function assertRunProducedModelOutput(messages: readonly Message[]): void {
  const produced = messages.some(
    (message) =>
      message.role === "assistant" &&
      (message.content.trim() !== "" || (message.toolCalls?.length ?? 0) > 0),
  );
  if (!produced) {
    throw new Error(
      "模型本轮零输出（无回复内容、无工具调用）：疑似 provider 端点返回空流（HTTP 200 + 0 字节）。请检查模型路由或端点状态后重试。",
    );
  }
}

function memoryStepRejects(calls: readonly ToolCall[], index: number): boolean {
  const first = calls.findIndex((call) => call.name === "memory_remember");
  return first === 0 ? index !== 0 : first > 0 && calls[index]?.name === "memory_remember";
}

/** Content-scoped identity avoids reusing tool-call IDs across different batches. */
function historicalImageKey(message: Message): string {
  return createHash("sha256")
    .update(JSON.stringify([message.toolCallId, message.content, message.images]))
    .digest("hex");
}
