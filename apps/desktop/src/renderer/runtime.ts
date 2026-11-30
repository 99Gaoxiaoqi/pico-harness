import type { MemoryScopePage, MemoryScopeTab } from "./memory-scope.js";
import {
  PendingSendRepository,
  SESSION_SEND_REPLAY_CAPABILITY,
  type PendingSendEntry,
} from "./pending-send.js";
import { clearPersistentDraftIfUnchanged } from "./conversation/usePersistentDraft.js";
import { FileSendPreparation, FileUploadError } from "./file-upload.js";
import { captureFileDraftClear } from "./conversation/useFileDraft.js";
import { controlGoalRequest } from "./conversation/goal-control.js";
import { parseDesktopToolApproval } from "./runtime-projections/approval.js";
import { TerminalInteractions } from "./runtime-projections/terminal-interactions.js";
import {
  CAPABILITY_SCOPE_RUNTIME_CAPABILITY,
  REVIEW_IDEMPOTENCY_RUNTIME_CAPABILITY,
  MEMORY_PAGINATION_RUNTIME_CAPABILITY,
  isJsonValue,
  isTerminalRunStatus,
  type DesktopRuntimeMethod,
  type RuntimeDiagnosticCheck,
  type RuntimeMcpServerInput,
  type RuntimeRun,
  type RuntimeMemoryItem,
  type RuntimeMemoryConsolidationReceipt,
  type RuntimeMemoryConsolidationUndoResult,
  type RuntimeGoalSnapshot,
  type RuntimeMemorySettings,
  type RuntimeNotification,
  type RuntimeParams,
  type RuntimeArtifactInputAttachment,
  type RuntimeProviderInput,
  type RuntimeQueuedInput,
  type RuntimeUserInput,
  type RuntimeResult,
  type RuntimeSubagentAvailability,
  type RuntimeSubagentPreset,
  type RuntimeSubagentSettingsSnapshot,
  type RuntimeUserDefaults,
} from "@pico/protocol";
import type { TranscriptReplicaView } from "@pico/transcript-replica";
import type { ExperienceReview, TaskExperienceCandidate } from "@pico/core";
import type { ExperienceFeedbackRequest, ExperienceReviewRequest } from "./useTaskExperience.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopBridge, DesktopResult } from "../preload/contract.js";
import { ConversationLoadTracker } from "./conversation-load-tracker.js";
import { mergeHydratedConversationItems } from "./conversation/items.js";
import {
  approvalFromPlanControlSnapshot,
  conversationItemsFromReplica,
  ResolvedInteractionCache,
  overlayRuntimeItem,
  parseConversation,
  parseGoalItem,
  resolveApprovalState,
  resolvePromptState,
} from "./conversation/runtime-projection.js";
import type { ComposerBehavior } from "./conversation/types.js";
import { previewData } from "./fixture.js";
import {
  emptyData,
  type AppData,
  type AppRuntimePhase,
  type CapabilityView,
  type ChangeView,
  type ConversationView,
  type MemoryItemPatch,
  type MemorySettingsPatch,
  type ProviderDraft,
  type ProviderView,
  type UsageView,
  type WebSearchSettingsView,
  type WorkspaceView,
} from "./model.js";
import { saveProviderConnection } from "./provider-connection.js";
import {
  applyProviderRetryNotification,
  clearProviderRetry,
  providerRetryKey,
} from "./provider-retry.js";
import {
  parseCatalogAgents,
  parseCatalogSkills,
  parseModelRoutes,
  parseProviderConfig,
  scopedMcpServer,
  scopedSkill,
} from "./runtime-projections/configuration.js";
import {
  booleanValue,
  numberValue,
  recordArray,
  stringValue,
} from "./runtime-projections/values.js";
import { isRecord } from "@pico/core/json";
import {
  compareSessions,
  mergeRunViews,
  parseChanges,
  parseRuns,
  parseSessionContext,
  parseSessionSettings,
  parseSessions,
  parseSessionDetail,
  parseWorkspaceCapabilities,
  parseWorkspaceList,
  parseWorkspaceMode,
} from "./runtime-projections/workspace.js";
import {
  DesktopSessionContinuity,
  type DesktopSessionContinuityTransport,
} from "./session-continuity.js";
import { parseSwarmCommand } from "./swarm-command.js";
import { TemporaryWorkspaceRequest } from "./temporary-workspace-request.js";
import { applyTimelineNotification } from "./timeline.js";
import { parseUsage } from "./usage/runtime-projection.js";
import {
  TEMPORARY_WORKSPACE_LABEL,
  replaceWorkspaceItems,
  workspaceName,
  workspaceSessionKey,
  type WorkspaceSessionRef,
} from "./workspace-session.js";

const SHARED_CONFIG_CAPABILITY = "shared-config-v1";

const WORKSPACE_MEMORY_CAPABILITY = "workspace-memory-v1";
const TASK_EXPERIENCE_CAPABILITY = "memory-learning-v2";
const MEMORY_LEARNING_V3_CAPABILITY = "memory-learning-v3";
const EXPERIENCE_FEEDBACK_CAPABILITY = "memory-experience-feedback-v1";

const MAX_RENDERER_SEEN_EVENT_IDS = 10_000;

export function isMemoryNotificationTopic(topic: string): boolean {
  return (
    topic === "memory.changed" || topic === "memory.deleted" || topic === "memory.learning.changed"
  );
}

function latestUserMemorySettings(
  current: RuntimeMemorySettings | undefined,
  incoming: RuntimeMemorySettings | undefined,
): RuntimeMemorySettings | undefined {
  return current && (!incoming || current.version > incoming.version) ? current : incoming;
}

export function shouldBatchHydrateRuntimeNotification(topic: string): boolean {
  return (
    topic === "plan.updated" ||
    topic === "discovery.updated" ||
    topic.startsWith("session.") ||
    (topic.startsWith("run.") && topic !== "run.started" && topic !== "run.timeline")
  );
}

export function isMemoryConflict(error: unknown): boolean {
  return error instanceof RuntimeInvocationError && error.code === "CONFLICT";
}

function getBridge(): DesktopBridge | undefined {
  return window.pico;
}

export function isPreviewMode(): boolean {
  const params = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  return params.get("demo") === "1" || hashParams.get("demo") === "1";
}

const UNKNOWN_ERROR_MESSAGE = "Runtime 返回了未知错误。";

function friendlyErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : UNKNOWN_ERROR_MESSAGE;
  const code =
    typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : undefined;
  return friendlyRuntimeMessage(raw, code);
}

/**
 * Actionable fallback for operations whose failure would otherwise surface
 * opaque runtime text. Host-provided Chinese explanations still win (see
 * reportFailure); this only replaces technical text.
 */
const ACTION_FAILURE_FALLBACKS: Readonly<Record<string, string>> = {
  "send-message": "发送未完成，任务内容已保留 · 重试",
};

/**
 * 把常见的技术性运行时错误归一化为可理解的中文提示 + 可操作建议，让普通用户知道
 * "出错了"和"该怎么做"，而非面对 socket/auth 英文报错。未匹配的原始错误原样返回。
 */
function friendlyRuntimeMessage(raw: string, code?: string): string {
  if (code === "RUNTIME_UNAVAILABLE" || code === "RUNTIME_DISCONNECTED") {
    return "无法连接本地 Runtime，连接恢复后会自动重试；若持续失败可重启 Pico 桌面应用。";
  }
  if (code === "RUNTIME_REQUEST_TIMEOUT") {
    return "发送响应超时，原请求可能已经执行。请恢复发送结果，或查看原会话；草稿和待确认记录已保留。";
  }
  if (code === "SEND_RECOVERY_UNAVAILABLE") {
    return "Host 已无法提供这次发送的回执（仅保留最近 500 个结果）。原请求可能已经执行，请查看原会话；待确认记录已保留。";
  }
  if (code === "RUNTIME_AUTH_FAILED") {
    return "本地 Runtime 认证失败，请重启 Pico 桌面应用。";
  }
  const lower = raw.toLowerCase();
  if (/api key|unauthorized|\b401\b|invalid.*credential|authentication failed/.test(lower)) {
    return "模型凭证无效或未配置，请到“模型”页检查连接的 API Key。";
  }
  if (/econnrefused|etimedout|fetch failed|socket hang up|network error/.test(lower)) {
    return "无法连接本地 Runtime 或模型服务，请检查网络或重启 Pico。";
  }
  if (/rate limit|\b429\b|too many requests/.test(lower)) {
    return "请求过于频繁或触发限流，请稍后重试。";
  }
  return raw;
}

export class RuntimeInvocationError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: string,
    message: string,
    retryable: boolean,
    readonly outcome: "not_executed" | "unknown" = "unknown",
  ) {
    super(`${code}: ${message}`);
    this.name = "RuntimeInvocationError";
    this.retryable = code === "RUNTIME_REQUEST_TIMEOUT" ? false : retryable;
  }
}

async function invoke<Method extends DesktopRuntimeMethod>(
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
): Promise<RuntimeResult<Method>> {
  const call = bridge.runtime[method];
  const result = await call(params);
  if (!result.ok) {
    throw new RuntimeInvocationError(
      result.error.code,
      result.error.message,
      result.error.retryable,
      result.error.outcome ?? "unknown",
    );
  }
  return result.value;
}

async function optionalInvoke<Method extends DesktopRuntimeMethod>(
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
): Promise<
  | { readonly value: RuntimeResult<Method>; readonly error?: never }
  | { readonly value?: never; readonly error: string }
> {
  try {
    return { value: await invoke(bridge, method, params) };
  } catch (error) {
    return { error: friendlyErrorMessage(error) };
  }
}

async function optionalEntry<Key extends string, Method extends DesktopRuntimeMethod>(
  key: Key,
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
) {
  return [key, await optionalInvoke(bridge, method, params)] as const;
}

function mergeLoadedData(
  base: AppData,
  workspacePath: string,
  results: Readonly<Record<string, unknown>>,
): AppData {
  const workspaceResult = isRecord(results.workspace) ? results.workspace : {};
  const workspaceMode = parseWorkspaceMode(workspaceResult.mode, base.workspaceMode);
  const jobResult = isRecord(results.jobs) ? results.jobs : {};
  const usageResult = isRecord(results.usage) ? results.usage : {};
  const usage = isRecord(usageResult.usage) ? usageResult.usage : {};
  const configResult = isRecord(results.config) ? results.config : {};
  const changeResult = isRecord(results.changes) ? results.changes : {};
  const agentCatalogResult = isRecord(results.agentCatalog) ? results.agentCatalog : {};
  const skillCatalogResult = isRecord(results.skillCatalog) ? results.skillCatalog : {};
  const workspace = base.workspaces.find((candidate) => candidate.path === workspacePath);
  const project =
    workspace && workspace.projectId !== undefined
      ? {
          projectId: workspace.projectId,
          projectName: workspace.projectName ?? null,
        }
      : undefined;

  return {
    ...base,
    workspaceMode,
    workspaceBranch: stringValue(workspaceResult.branch) || undefined,
    workspaceCapabilities: parseWorkspaceCapabilities(
      workspaceResult.capabilities,
      workspaceMode,
      base.workspaceCapabilities,
    ),
    sessions: [
      ...replaceWorkspaceItems(
        base.sessions,
        workspacePath,
        parseSessions(results.sessions, workspacePath, project),
      ),
    ].sort(compareSessions),
    runs: mergeRunViews(base.runs, parseRuns(results.runs, workspacePath)),
    jobs: recordArray(jobResult.jobs).map((item) => ({
      id: stringValue(item.jobId),
      workspacePath: stringValue(item.workspacePath, workspacePath),
      name: stringValue(item.name, "未命名自动化"),
      prompt: stringValue(item.prompt),
      schedule: stringValue(item.schedule),
      enabled: booleanValue(item.enabled),
      status: stringValue(item.status, "idle"),
      updatedAt: numberValue(item.updatedAt, Date.now()),
      ...(typeof item.timeZone === "string" ? { timeZone: item.timeZone } : {}),
      ...(typeof item.nextRunAt === "number" ? { nextRunAt: item.nextRunAt } : {}),
      ...(typeof item.latestRunId === "string" ? { latestRunId: item.latestRunId } : {}),
    })),
    modelRoutes:
      isRecord(results.effectiveConfig) && isRecord(results.effectiveConfig.config)
        ? parseModelRoutes(results.effectiveConfig.config)
        : base.modelRoutes,
    catalogAgents: parseCatalogAgents(agentCatalogResult),
    catalogSkills: parseCatalogSkills(skillCatalogResult),
    changes: recordArray(changeResult.changes).map((item) => ({
      path: stringValue(item.path),
      status:
        item.status === "added" || item.status === "deleted" || item.status === "renamed"
          ? item.status
          : "modified",
      additions: numberValue(item.additions),
      deletions: numberValue(item.deletions),
      patch: stringValue(item.patch) || undefined,
    })),
    changeFingerprint: stringValue(changeResult.fingerprint) || undefined,
    usage: parseUsage({ usage }),
    configVersion: numberValue(configResult.version),
  };
}

function withConversationQueue(
  data: AppData,
  ref: WorkspaceSessionRef,
  queuedInputs: readonly RuntimeQueuedInput[],
): AppData {
  const key = workspaceSessionKey(ref);
  const conversation = data.conversations[key];
  if (!conversation) return data;
  return {
    ...data,
    conversations: {
      ...data.conversations,
      [key]: {
        ...conversation,
        queuedInputs,
        queuedCount: queuedInputs.length,
      },
    },
  };
}

export interface RuntimeActions {
  loadUserMemorySettings(): Promise<RuntimeMemorySettings>;
  updateUserMemorySettings(
    expectedVersion: number,
    patch: MemorySettingsPatch,
  ): Promise<RuntimeMemorySettings>;
  loadSubagentSettings(): Promise<RuntimeSubagentSettingsSnapshot>;
  updateSubagentSettings(
    presets: readonly RuntimeSubagentPreset[],
    expectedRevision: string,
  ): Promise<RuntimeSubagentSettingsSnapshot>;
  dismissMessage(): void;
  showMessage?(message: string, kind?: "notice" | "error"): void;
  listExternalSessionSources(): Promise<RuntimeResult<"externalSessions.sources">["sources"]>;
  listExternalSessions(
    params: RuntimeParams<"externalSessions.list">,
  ): Promise<RuntimeResult<"externalSessions.list">>;
  importExternalSession(
    params: RuntimeParams<"externalSessions.import">,
  ): Promise<RuntimeResult<"externalSessions.import">["session"]>;
  chooseWorkspace(): Promise<string | undefined>;
  registerWorkspace(): Promise<string | undefined>;
  ensureTemporaryWorkspace(): Promise<string | undefined>;
  selectWorkspace(workspacePath: string): Promise<void>;
  trustWorkspace(workspacePath: string, trusted: boolean): Promise<void>;
  unregisterWorkspace(workspacePath: string): Promise<boolean>;
  reload(): Promise<void>;
  createGoalSession(
    workspacePath: string,
    initialSettings?: RuntimeUserDefaults,
  ): Promise<WorkspaceSessionRef | undefined>;
  controlGoal(
    ref: WorkspaceSessionRef,
    input: Omit<RuntimeParams<"goal.control">, "workspacePath" | "sessionId">,
  ): Promise<boolean>;
  loadSession(ref: WorkspaceSessionRef): Promise<void>;
  loadEarlierSession(ref: WorkspaceSessionRef): Promise<void>;
  recoverPendingSend?(sourceKey: string): Promise<{
    readonly succeeded: boolean;
    readonly workspacePath?: string;
    readonly sessionId?: string;
  }>;
  abandonPendingSend?(sourceKey: string): void;
  sendMessage(input: {
    readonly workspacePath: string;
    readonly sourceKey?: string;
    readonly draftSnapshot?: string;
    readonly sessionId?: string;
    readonly text: string;
    readonly files?: readonly File[];
    readonly initialSettings?: RuntimeUserDefaults;
    readonly behavior?: ComposerBehavior;
    readonly expectedRunId?: string;
    readonly skills?: readonly {
      readonly name: string;
      readonly sourceId?: string;
      readonly sourcePath?: string;
    }[];
    readonly activation?:
      | { readonly kind: "skill"; readonly name: string }
      | { readonly kind: "agent"; readonly name: string; readonly subagentId?: string };
  }): Promise<{
    readonly succeeded: boolean;
    readonly workspacePath?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly fileError?: { readonly file: File; readonly message: string };
  }>;
  renameSession(ref: WorkspaceSessionRef, title: string): Promise<boolean>;
  forkSession(ref: WorkspaceSessionRef): Promise<WorkspaceSessionRef | undefined>;
  reviseSessionMessage(
    ref: WorkspaceSessionRef,
    targetEventId: string,
    replacementText: string,
    idempotencyKey: string,
  ): Promise<WorkspaceSessionRef | undefined>;
  updateQueuedInput(
    ref: WorkspaceSessionRef,
    queueId: string,
    input: RuntimeUserInput,
  ): Promise<boolean>;
  removeQueuedInput(ref: WorkspaceSessionRef, queueId: string): Promise<boolean>;
  reorderQueuedInputs(ref: WorkspaceSessionRef, queueIds: readonly string[]): Promise<boolean>;
  moveQueuedInputToNext(ref: WorkspaceSessionRef, queueId: string): Promise<boolean>;
  steerQueuedInput(
    ref: WorkspaceSessionRef,
    queueId: string,
    expectedRunId: string,
  ): Promise<boolean>;
  compactSession(ref: WorkspaceSessionRef): Promise<boolean>;
  updateSessionSettings(
    ref: WorkspaceSessionRef,
    patch: Readonly<{
      modelRouteId?: string;
      collaborationMode?: "agent" | "plan" | "research";
      orchestrationMode?: "default" | "graph" | "swarm";
      permissionMode?: "ask" | "auto" | "full-access";
      thinkingEffort?: string;
    }>,
  ): Promise<boolean>;
  setSessionArchived(ref: WorkspaceSessionRef, archived: boolean): Promise<boolean>;
  setSessionPinned(ref: WorkspaceSessionRef, pinned: boolean): Promise<void>;
  deleteSession(ref: WorkspaceSessionRef): Promise<boolean>;
  pauseRun(runId: string): Promise<void>;
  resumeRun(runId: string): Promise<void>;
  stopRun(runId: string): Promise<void>;
  steerRun(runId: string, message: string): Promise<void>;
  respondApproval(id: string, decision: "allow_once" | "allow_session" | "deny"): Promise<void>;
  respondPlan(input: {
    readonly workspacePath?: string;
    readonly planId: string;
    readonly sessionId: string;
    readonly action:
      | "execute"
      | "continue_editing"
      | "reject_exit"
      | "resume_execution"
      | "cancel_execution"
      | "replan_execution";
    readonly expectedRevision: number;
    readonly expectedSessionSequence: number;
    readonly controlEpoch: string;
    readonly feedback?: string;
  }): Promise<boolean>;
  respondPrompt(id: string, answer: string): Promise<void>;
  queryReview(
    workspacePath: string,
    runId: string,
  ): Promise<{
    readonly changes: readonly ChangeView[];
    readonly fingerprint: string;
  }>;
  queryReviewDiff(
    workspacePath: string,
    runId: string,
    path: string,
  ): Promise<{
    readonly patch: string;
    readonly fingerprint: string;
  }>;
  loadChangeDiff(input: {
    readonly workspacePath: string;
    readonly sessionId?: string;
    readonly runId: string;
    readonly path: string;
  }): Promise<void>;
  supportsReviewIdempotency(): boolean;
  reviewChanges(
    decision: "approve" | "request_changes",
    message?: string,
    target?: {
      readonly workspacePath?: string;
      readonly runId: string;
      readonly fingerprint: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<boolean>;
  applyChanges(target?: {
    readonly workspacePath?: string;
    readonly runId: string;
    readonly fingerprint: string;
  }): Promise<void>;
  previewRewind(ref: WorkspaceSessionRef): Promise<
    | {
        readonly checkpointId: string;
        readonly fingerprint: string;
        readonly changeCount: number;
      }
    | undefined
  >;
  applyRewind(
    ref: WorkspaceSessionRef,
    checkpointId: string,
    fingerprint: string,
  ): Promise<WorkspaceSessionRef | undefined>;
  toggleJob(id: string, enabled: boolean): Promise<void>;
  createJob(input: {
    readonly name: string;
    readonly prompt: string;
    readonly schedule: string;
    readonly timeZone?: string;
  }): Promise<boolean>;
  loadJobHistory(id: string): Promise<readonly RuntimeRun[]>;
  previewJobSchedule(input: {
    readonly schedule: string;
    readonly timeZone: string;
  }): Promise<number | undefined>;
  runJob(id: string): Promise<void>;
  deleteJob(id: string): Promise<void>;
  loadCapabilityScope(kind: "skills" | "mcp", workspacePath?: string): Promise<void>;
  addUserMcp(server: RuntimeMcpServerInput): Promise<boolean>;
  deleteUserMcp(serverName: string): Promise<boolean>;
  upsertProvider(
    provider: ProviderDraft,
    newConnectionSecret?: string,
    createOnly?: boolean,
  ): Promise<boolean>;
  deleteProvider(providerId: string): Promise<boolean>;
  setDefaultModelRoute(modelRouteId?: string): Promise<boolean>;
  refreshProviders(): Promise<void>;
  testProviderConnection(
    providerId: string,
    model: string,
  ): Promise<RuntimeResult<"provider.test">>;
  setWebSearch(settings: WebSearchSettingsView): Promise<boolean>;
  queryUsage(input?: {
    readonly workspacePath?: string;
    readonly from?: number;
    readonly to?: number;
  }): Promise<UsageView | undefined>;
  setProviderCredential(
    providerId: string,
    secret: string,
    expectedRevision: string,
  ): Promise<boolean>;
  deleteProviderCredential(providerId: string, expectedRevision: string): Promise<boolean>;
  refreshMemory(): Promise<void>;
  queryMemoryScope?(
    workspacePath: string,
    tab: MemoryScopeTab,
    cursor?: string,
  ): Promise<MemoryScopePage>;
  queryMemoryConsolidationHistory(
    workspacePath: string,
  ): Promise<{ readonly receipts: readonly RuntimeMemoryConsolidationReceipt[] }>;
  undoMemoryConsolidation(
    workspacePath: string,
    batchId: string,
  ): Promise<RuntimeMemoryConsolidationUndoResult>;
  queryTaskExperiences(
    workspacePath: string,
    options?: {
      sessionId?: string | undefined;
      review?: ExperienceReview | undefined;
      representation?: "case" | "method";
    },
  ): Promise<RuntimeResult<"memory.learning.query">>;
  detailTaskExperience(
    workspacePath: string,
    candidateId: string,
  ): Promise<RuntimeResult<"memory.learning.detail">>;
  reviewTaskExperience(
    workspacePath: string,
    input: ExperienceReviewRequest,
  ): Promise<TaskExperienceCandidate>;
  feedbackTaskExperience(
    workspacePath: string,
    input: ExperienceFeedbackRequest,
  ): Promise<TaskExperienceCandidate>;
  queryExperienceUses(
    workspacePath: string,
    options?: Omit<RuntimeParams<"memory.experience.query">, "workspacePath">,
  ): Promise<RuntimeResult<"memory.experience.query">>;
  detailExperienceUse(
    workspacePath: string,
    useId: string,
  ): Promise<RuntimeResult<"memory.experience.detail">>;
  getExperienceMemoryItem(
    workspacePath: string,
    itemId: string,
  ): Promise<RuntimeMemoryItem | undefined>;
  feedbackExperienceUse(
    workspacePath: string,
    input: Omit<RuntimeParams<"memory.experience.feedback">, "workspacePath">,
  ): Promise<RuntimeResult<"memory.experience.feedback">>;
  loadMoreMemory(): Promise<void>;
  createMemoryItem(text: string): Promise<RuntimeMemoryItem | undefined>;
  queryMemoryContext(query: string): Promise<RuntimeResult<"memory.context.preview"> | undefined>;
  queryMemoryMetrics(input?: {
    includeJobs?: boolean;
    from?: number;
    to?: number;
  }): Promise<RuntimeResult<"memory.metrics.get"> | undefined>;
  updateMemoryItem(
    itemId: string,
    expectedVersion: number,
    patch: MemoryItemPatch,
  ): Promise<RuntimeMemoryItem | undefined>;
  deleteMemoryItem(itemId: string, expectedVersion: number): Promise<boolean>;
  updateMemorySettings(
    expectedVersion: number,
    patch: MemorySettingsPatch,
  ): Promise<RuntimeMemorySettings | undefined>;
  setLaunchAtLogin(enabled: boolean): Promise<void>;
  setBackgroundMode(enabled: boolean): Promise<void>;
  openWorkspace(workspacePath?: string): Promise<void>;
  initializeWorkspace(workspacePath?: string): Promise<void>;
  runDiagnostics(
    kind: "runtime" | "resources",
    workspacePath?: string,
  ): Promise<DesktopDiagnosticReport | undefined>;
}

export interface DesktopDiagnosticReport {
  readonly kind: "runtime" | "resources";
  readonly healthy: boolean;
  readonly checks: readonly RuntimeDiagnosticCheck[];
  readonly output: string;
}

export interface RuntimeStore {
  readonly preview: boolean;
  readonly connection: AppRuntimePhase;
  readonly data: AppData;
  readonly busy: string | undefined;
  readonly message: string | undefined;
  /** `error` messages stay until dismissed; `notice` messages clear themselves. */
  readonly messageKind?: "notice" | "error";
  readonly actions: RuntimeActions;
  readonly executionLearningRevision?: number;
  readonly taskExperienceSupported?: boolean;
  readonly memoryLearningVersion?: 2 | 3;
  readonly experienceFeedbackSupported?: boolean;
  readonly memoryExtractionDurableSupported?: boolean;
  readonly pendingSends?: readonly PendingSendEntry[];
  readonly pendingSendBusy?: readonly string[];
  readonly sendRecoverySupported?: boolean;
  readonly queueSteerSupported?: boolean;
}

export function useRuntimeStore(): RuntimeStore {
  const preview = useMemo(isPreviewMode, []);
  const [connection, setConnection] = useState<AppRuntimePhase>(
    preview ? { kind: "ready" } : { kind: "loading" },
  );
  const [data, setData] = useState<AppData>(preview ? previewData : emptyData);
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; kind: "notice" | "error" }>();
  // Notices confirm or inform and may clear themselves; errors need to stay on
  // screen until the user reads the next step (UX-28). Default stays `notice`
  // so existing success call sites keep their auto-dismiss behavior.
  const setMessage = useCallback(
    (text: string | undefined, kind: "notice" | "error" = "notice") =>
      setFeedback(text === undefined ? undefined : { text, kind }),
    [],
  );
  const message = feedback?.text;
  const [executionLearningRevision, setExecutionLearningRevision] = useState(0);
  const [pendingSends, setPendingSends] = useState<readonly PendingSendEntry[]>([]);
  const [pendingSendBusy, setPendingSendBusy] = useState<readonly string[]>([]);
  const dataRef = useRef(data);
  const runtimeCapabilitiesRef = useRef(
    new Set<string>(
      preview
        ? [
            SHARED_CONFIG_CAPABILITY,
            WORKSPACE_MEMORY_CAPABILITY,
            CAPABILITY_SCOPE_RUNTIME_CAPABILITY,
          ]
        : [],
    ),
  );
  const seenEventIdsRef = useRef(new Set<string>());
  const workspaceIndexLoadGenerationRef = useRef(0);
  const workspaceLoadGenerationRef = useRef(0);
  const workspaceLoadIntentRef = useRef<string | undefined>(undefined);
  const providerConfigLoadGenerationRef = useRef(0);
  const memoryLoadGenerationRef = useRef(0);
  const conversationLoadTracker = useRef(new ConversationLoadTracker());
  const temporaryWorkspaceRequest = useRef(new TemporaryWorkspaceRequest());
  const desktopContinuityRef = useRef<DesktopSessionContinuity | undefined>(undefined);
  const desktopContinuityBridgeRef = useRef<DesktopBridge | undefined>(undefined);
  const usageRefreshRef = useRef(
    new Map<string, { stamp: string; timer?: ReturnType<typeof setTimeout> }>(),
  );
  const usageLoadTracker = useRef(new ConversationLoadTracker());
  const resolvedInteractions = useRef(new ResolvedInteractionCache());
  const terminalInteractions = useRef(new TerminalInteractions());
  const pendingGoalControls = useRef(new Set<string>());
  const fileSendPreparation = useRef(new FileSendPreparation());
  const pendingFileDrafts = useRef(new Map<string, () => void>());
  const pendingSendRepositoryRef = useRef<PendingSendRepository | undefined>(undefined);
  const getPendingSendRepository = useCallback(() => {
    pendingSendRepositoryRef.current ??= new PendingSendRepository(window.localStorage);
    return pendingSendRepositoryRef.current;
  }, []);
  const syncPendingSends = useCallback(() => {
    try {
      const repository = getPendingSendRepository();
      const entries = dataRef.current.picoHome ? repository.list(dataRef.current.picoHome) : [];
      setPendingSends(entries);
      setPendingSendBusy(
        entries
          .filter((entry) => repository.isSending(entry.scope))
          .map((entry) => entry.scope.sourceKey),
      );
    } catch {
      setMessage("无法读取待确认发送记录。请恢复本地存储后重试；草稿已保留。", "error");
    }
  }, [getPendingSendRepository]);
  useEffect(() => {
    if (!preview && data.picoHome) syncPendingSends();
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith("pico.pending-send:")) syncPendingSends();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [data.picoHome, preview, syncPendingSends]);
  dataRef.current = data;

  useEffect(
    () => () => {
      for (const pending of usageRefreshRef.current.values()) {
        if (pending.timer) clearTimeout(pending.timer);
      }
      usageRefreshRef.current.clear();
    },
    [],
  );

  const applyReplicaView = useCallback(
    (workspacePath: string, sessionId: string, view: TranscriptReplicaView) => {
      const conversationKey = workspaceSessionKey({ workspacePath, sessionId });
      const activeRun =
        view.activeRun && !isTerminalRunStatus(view.activeRun.status) ? view.activeRun : undefined;
      setData((current) => {
        const existing = current.conversations[conversationKey] ?? {
          workspacePath,
          sessionId,
          items: [],
          queuedCount: 0,
        };
        const retryRunId = activeRun?.runId;
        const retryState = retryRunId
          ? current.providerRetries[providerRetryKey(workspacePath, retryRunId)]
          : undefined;
        const newModelOutput =
          retryState?.notice &&
          view.activeOverlay.some((entry) => {
            if (
              entry.runId !== retryRunId ||
              (entry.kind !== "text" && entry.kind !== "thinking") ||
              !entry.text
            )
              return false;
            const existingOutput = existing.items.find((item) => item.id === entry.itemId);
            return (
              !existingOutput ||
              ((existingOutput.kind === "assistantMessage" || existingOutput.kind === "thinking") &&
                existingOutput.text !== entry.text)
            );
          });
        // A failed open may recover through the continuity controller's background retry.
        // Once a ready replica arrives, the old load error is no longer authoritative.
        const {
          runId: _previousRunId,
          loadError: _previousLoadError,
          ...conversationWithoutRun
        } = existing;
        return {
          ...current,
          providerRetries:
            newModelOutput && retryRunId
              ? clearProviderRetry(current.providerRetries, workspacePath, retryRunId, Date.now())
              : current.providerRetries,
          conversations: {
            ...current.conversations,
            [conversationKey]: {
              ...conversationWithoutRun,
              items: resolvedInteractions.current.project(
                conversationKey,
                view.watermark?.historyEpoch ?? "",
                conversationItemsFromReplica(view),
                existing.items,
              ),
              hasEarlier: view.olderCursor !== undefined,
              queuedCount: view.queuedInputs.length,
              queuedInputs: view.queuedInputs,
              ...(activeRun ? { runId: activeRun.runId } : {}),
            },
          },
          runs: view.activeRun
            ? [
                {
                  id: view.activeRun.runId,
                  workspacePath,
                  sessionId,
                  description: view.activeRun.description,
                  status: view.activeRun.status,
                  version: view.activeRun.version,
                  startedAt: view.activeRun.startedAt,
                  updatedAt: view.activeRun.updatedAt,
                },
                ...current.runs.filter(
                  (run) => run.workspacePath !== workspacePath || run.id !== view.activeRun?.runId,
                ),
              ]
            : current.runs,
        };
      });
      // Usage is a durable aggregate, not an overlay token estimate. Refresh only
      // when the session's durable boundary advances, coalescing rapid frames.
      if (view.phase === "ready" && view.watermark) {
        const stamp = JSON.stringify(view.watermark);
        const previous = usageRefreshRef.current.get(conversationKey);
        if (previous?.stamp === stamp) return;
        if (previous?.timer) clearTimeout(previous.timer);
        const load = usageLoadTracker.current.begin(conversationKey);
        const pending = {
          stamp,
          timer: setTimeout(() => {
            const bridge = getBridge();
            if (!bridge || usageRefreshRef.current.get(conversationKey) !== pending) return;
            void optionalInvoke(bridge, "usage.get", { workspacePath, sessionId }).then(
              (result) => {
                if (
                  result.error ||
                  !usageLoadTracker.current.isCurrent(load) ||
                  usageRefreshRef.current.get(conversationKey) !== pending
                )
                  return;
                setData((current) => {
                  const conversation = current.conversations[conversationKey];
                  if (!conversation) return current;
                  return {
                    ...current,
                    conversations: {
                      ...current.conversations,
                      [conversationKey]: { ...conversation, usage: parseUsage(result.value) },
                    },
                  };
                });
              },
            );
          }, 50),
        };
        usageRefreshRef.current.set(conversationKey, pending);
      }
    },
    [],
  );

  const ensureDesktopContinuity = useCallback(
    (bridge: DesktopBridge): DesktopSessionContinuity => {
      if (desktopContinuityRef.current && desktopContinuityBridgeRef.current === bridge) {
        return desktopContinuityRef.current;
      }
      desktopContinuityRef.current?.dispose();
      const transport: DesktopSessionContinuityTransport = {
        open: (params) => invoke(bridge, "session.subscription.open", params),
        close: (params) => invoke(bridge, "session.subscription.close", params),
        page: (params) => invoke(bridge, "session.transcript.page", params),
        advance: (params) => invoke(bridge, "session.transcript.advance", params),
        subscribeFrames: (listener, onDisconnect) =>
          bridge.sessionFrames.subscribe(listener, onDisconnect),
      };
      const continuity = new DesktopSessionContinuity({
        transport,
        onView: applyReplicaView,
        onPlanControl: (_workspacePath, sessionId, control) => {
          const approval = approvalFromPlanControlSnapshot(control, sessionId);
          setData((current) => ({
            ...current,
            approvals: [
              ...current.approvals.filter(
                (candidate) => candidate.kind !== "plan" || candidate.sessionId !== sessionId,
              ),
              ...(approval ? [approval] : []),
            ],
          }));
        },
        onError: (error) => setMessage(friendlyErrorMessage(error), "error"),
      });
      desktopContinuityBridgeRef.current = bridge;
      desktopContinuityRef.current = continuity;
      return continuity;
    },
    [applyReplicaView],
  );

  const reportFailure = useCallback((error: unknown, fallback?: string) => {
    const message = friendlyErrorMessage(error);
    // Keep host-provided Chinese explanations; only replace opaque technical text
    // with an actionable fallback that says what was preserved and what to do.
    const technical = !/[\u4e00-\u9fff]/u.test(message) || message === UNKNOWN_ERROR_MESSAGE;
    setMessage(fallback && technical ? fallback : message, "error");
  }, []);

  const loadWorkspaceIndex = useCallback(
    async (bridge: DesktopBridge, reset = false): Promise<readonly WorkspaceView[]> => {
      const generation = workspaceIndexLoadGenerationRef.current + 1;
      workspaceIndexLoadGenerationRef.current = generation;
      const workspaceValue = await invoke(bridge, "workspace.list", {});
      const indexed = await Promise.all(
        parseWorkspaceList(workspaceValue).flatMap((workspace) => {
          const workspacePath = stringValue(workspace.workspacePath);
          if (!workspacePath || !booleanValue(workspace.registered, true)) return [];
          const projectId =
            typeof workspace.projectId === "string" || workspace.projectId === null
              ? workspace.projectId
              : undefined;
          const projectName =
            typeof workspace.projectName === "string" || workspace.projectName === null
              ? workspace.projectName
              : undefined;
          const project =
            projectId !== undefined ? { projectId, projectName: projectName ?? null } : undefined;
          return [
            (async () => {
              const trust = await optionalInvoke(bridge, "workspace.trustStatus", {
                workspacePath,
              });
              const trusted = booleanValue(trust.value?.trusted);
              const [sessions, runs] = trusted
                ? await Promise.all([
                    optionalInvoke(bridge, "session.list", {
                      workspacePath,
                      includeArchived: true,
                    }),
                    optionalInvoke(bridge, "runs.list", { workspacePath }),
                  ])
                : [{ value: { sessions: [] } }, { value: { runs: [] } }];
              return {
                workspace: {
                  path: workspacePath,
                  name:
                    workspace.temporary === true
                      ? TEMPORARY_WORKSPACE_LABEL
                      : workspaceName(workspacePath),
                  ...(project
                    ? { projectId: project.projectId, projectName: project.projectName }
                    : {}),
                  mode: parseWorkspaceMode(workspace.mode, "folder") ?? "folder",
                  registered: true,
                  trusted,
                  ...(workspace.temporary === true ? { temporary: true as const } : {}),
                } satisfies WorkspaceView,
                sessions: parseSessions(sessions.value, workspacePath, project),
                runs: parseRuns(runs.value, workspacePath),
              };
            })(),
          ];
        }),
      );
      const workspaces = indexed.map((item) => item.workspace);
      const sessions = indexed.flatMap((item) => item.sessions).sort(compareSessions);
      const runs = indexed
        .flatMap((item) => item.runs)
        .sort((left, right) => right.updatedAt - left.updatedAt);
      if (workspaceIndexLoadGenerationRef.current !== generation) return workspaces;
      terminalInteractions.current.record(runs);
      setData((current) => {
        if (workspaceIndexLoadGenerationRef.current !== generation) return current;
        const base = reset ? emptyData : current;
        return terminalInteractions.current.reconcile({
          ...base,
          workspaces,
          sessions,
          runs,
          memory: reset ? { ...base.memory, settings: current.memory.settings } : base.memory,
          providerConfig: {
            ...base.providerConfig,
            supported: runtimeCapabilitiesRef.current.has(SHARED_CONFIG_CAPABILITY),
          },
        });
      });
      return workspaces;
    },
    [],
  );

  const loadUserCapabilities = useCallback(async (bridge: DesktopBridge) => {
    if (!runtimeCapabilitiesRef.current.has(CAPABILITY_SCOPE_RUNTIME_CAPABILITY)) {
      setData((current) => ({
        ...current,
        notices: {
          ...current.notices,
          skills: "当前 Runtime 未提供全局 Skills 作用域能力。",
          mcp: "当前 Runtime 未提供全局 MCP 作用域能力。",
        },
      }));
      return;
    }
    const [skillResult, mcpResult, subagentResult] = await Promise.all([
      optionalInvoke(bridge, "skills.user.list", {}),
      optionalInvoke(bridge, "mcp.user.list", {}),
      optionalInvoke(bridge, "subagents.get", {}),
    ]);
    setData((current) => {
      const skills = skillResult.value?.skills.map(scopedSkill);
      const mcpServers = mcpResult.value?.servers.map(scopedMcpServer);
      const skillRevision = skillResult.value?.revision;
      const mcpRevision = mcpResult.value?.revision;
      const notices = { ...current.notices };
      if (subagentResult.error) notices.subagents = subagentResult.error;
      else delete notices.subagents;
      if (skillResult.error) notices.skills = skillResult.error;
      else delete notices.skills;
      if (mcpResult.error) notices.mcp = mcpResult.error;
      else delete notices.mcp;
      return {
        ...current,
        ...(subagentResult.value ? { subagentSettings: subagentResult.value } : {}),
        ...(skills && skillRevision
          ? {
              skills: current.skillScope.workspacePath ? current.skills : skills,
              skillScope: {
                ...current.skillScope,
                userItems: skills,
                userRevision: skillRevision,
              },
            }
          : {}),
        ...(mcpServers && mcpRevision
          ? {
              mcpServers: current.mcpScope.workspacePath ? current.mcpServers : mcpServers,
              mcpScope: {
                ...current.mcpScope,
                userItems: mcpServers,
                userRevision: mcpRevision,
              },
            }
          : {}),
        notices,
      };
    });
  }, []);

  const loadGlobalProviderConfig = useCallback(async (bridge: DesktopBridge) => {
    const generation = providerConfigLoadGenerationRef.current + 1;
    providerConfigLoadGenerationRef.current = generation;
    const sharedConfigSupported = runtimeCapabilitiesRef.current.has(SHARED_CONFIG_CAPABILITY);
    if (!sharedConfigSupported) {
      setData((current) => ({
        ...current,
        providerConfig: parseProviderConfig({}, false),
        notices: {
          ...current.notices,
          providers: "当前 Runtime 缺少统一配置能力。请完全退出并重新启动 Pico 后再管理连接。",
        },
      }));
      return;
    }

    const entries = await Promise.all([
      optionalEntry("providerRegistry", bridge, "provider.list", {}),
      optionalEntry("userConfig", bridge, "config.user.get", {}),
    ]);
    if (providerConfigLoadGenerationRef.current !== generation) return;
    const values: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const [key, result] of entries) {
      if (result.error) errors.push(result.error);
      else values[key] = result.value;
    }
    setData((current) => {
      const notices = { ...current.notices };
      if (errors.length > 0) notices.providers = errors.join("；");
      else delete notices.providers;
      return {
        ...current,
        providerConfig: parseProviderConfig(values, true),
        notices,
      };
    });
  }, []);

  const loadDesktopPreferences = useCallback(async (bridge: DesktopBridge): Promise<void> => {
    const [launchResult, backgroundResult] = await Promise.all([
      bridge.platform.getLaunchAtLogin(),
      bridge.lifecycle.getBackgroundMode(),
    ]);
    setData((current) => {
      const notices = { ...current.notices };
      const errors = [
        !launchResult.ok ? launchResult.error.message : undefined,
        !backgroundResult.ok ? backgroundResult.error.message : undefined,
      ].filter((message): message is string => Boolean(message));
      if (errors.length > 0) notices.desktopPreferences = errors.join("；");
      else delete notices.desktopPreferences;
      return {
        ...current,
        ...(launchResult.ok ? { launchAtLogin: launchResult.value } : {}),
        ...(backgroundResult.ok ? { backgroundMode: backgroundResult.value } : {}),
        notices,
      };
    });
  }, []);

  const loadScopedCapabilities = useCallback(
    async (bridge: DesktopBridge, kind: "skills" | "mcp", workspacePath?: string) => {
      if (!workspacePath) {
        await loadUserCapabilities(bridge);
        setData((current) => ({
          ...current,
          ...(kind === "skills"
            ? {
                skills: current.skillScope.userItems,
                skillScope: { ...current.skillScope, workspacePath: undefined },
              }
            : {
                mcpServers: current.mcpScope.userItems,
                mcpScope: { ...current.mcpScope, workspacePath: undefined },
              }),
        }));
        return;
      }
      try {
        if (kind === "skills") {
          const result = await invoke(bridge, "skills.effective.list", { workspacePath });
          setData((current) => {
            const notices = { ...current.notices };
            delete notices.skills;
            return {
              ...current,
              skills: result.skills.map(scopedSkill),
              skillScope: { ...current.skillScope, workspacePath },
              notices,
            };
          });
        } else {
          const result = await invoke(bridge, "mcp.effective.list", { workspacePath });
          setData((current) => {
            const notices = { ...current.notices };
            delete notices.mcp;
            return {
              ...current,
              mcpServers: result.servers.map(scopedMcpServer),
              mcpScope: { ...current.mcpScope, workspacePath },
              notices,
            };
          });
        }
      } catch (error) {
        const detail =
          error instanceof RuntimeInvocationError && error.code === "FORBIDDEN"
            ? "该项目尚未信任，无法读取项目级能力；已继续显示用户级列表。"
            : `${friendlyErrorMessage(error)}；已继续显示用户级列表。`;
        setData((current) => ({
          ...current,
          ...(kind === "skills"
            ? {
                skills: current.skillScope.userItems,
                skillScope: { ...current.skillScope, workspacePath: undefined },
              }
            : {
                mcpServers: current.mcpScope.userItems,
                mcpScope: { ...current.mcpScope, workspacePath: undefined },
              }),
          notices: {
            ...current.notices,
            [kind]: detail,
          },
        }));
        throw error;
      }
    },
    [loadUserCapabilities],
  );

  const applyUserMemorySettings = useCallback((settings: RuntimeMemorySettings) => {
    setData((current) => ({
      ...current,
      memory: {
        ...current.memory,
        settings: latestUserMemorySettings(current.memory.settings, settings),
      },
    }));
  }, []);

  const loadUserMemorySettings = useCallback(
    async (bridge: DesktopBridge): Promise<RuntimeMemorySettings> => {
      if (preview && dataRef.current.memory.settings) return dataRef.current.memory.settings;
      const { settings } = await invoke(bridge, "memory.settings.get", {});
      applyUserMemorySettings(settings);
      return settings;
    },
    [applyUserMemorySettings, preview],
  );

  const loadMemory = useCallback(
    async (bridge: DesktopBridge, workspacePath: string) => {
      const generation = memoryLoadGenerationRef.current + 1;
      memoryLoadGenerationRef.current = generation;
      const isCurrentLoad = () =>
        memoryLoadGenerationRef.current === generation &&
        dataRef.current.workspacePath === workspacePath;
      if (!runtimeCapabilitiesRef.current.has(WORKSPACE_MEMORY_CAPABILITY)) {
        setData((current) => ({
          ...current,
          memory: {
            workspacePath,
            items: [],
            settings: current.memory.settings,
            status: "degraded",
            error: "当前 Runtime 未提供工作区记忆能力。请完整重启 Pico 后重试。",
          },
        }));
        return;
      }
      if (preview) {
        setData((current) => ({
          ...current,
          memory: {
            ...previewData.memory,
            settings: latestUserMemorySettings(
              current.memory.settings,
              previewData.memory.settings,
            ),
          },
        }));
        return;
      }
      setData((current) => ({
        ...current,
        memory: { ...current.memory, workspacePath, status: "loading", error: undefined },
      }));
      try {
        const [itemsResult, settingsResult] = await Promise.all([
          invoke(bridge, "memory.list", {
            workspacePath,
            lifecycleStates: ["active", "archived"],
            limit: 50,
            ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
              ? {
                  learningVersion: (runtimeCapabilitiesRef.current.has(
                    MEMORY_LEARNING_V3_CAPABILITY,
                  )
                    ? 3
                    : 2) as 2 | 3,
                }
              : {}),
            ...(runtimeCapabilitiesRef.current.has(MEMORY_PAGINATION_RUNTIME_CAPABILITY)
              ? { paged: true as const }
              : {}),
          }),
          invoke(bridge, "memory.settings.get", { workspacePath }),
        ]);
        if (!isCurrentLoad()) return;
        setData((current) => ({
          ...current,
          memory: {
            workspacePath,
            items: itemsResult.items,
            pageInfo: itemsResult.pageInfo,
            settings: latestUserMemorySettings(current.memory.settings, settingsResult.settings),
            status: "ready",
          },
        }));
      } catch (error) {
        if (isCurrentLoad()) {
          setData((current) => ({
            ...current,
            memory: {
              ...current.memory,
              workspacePath,
              status: "error",
              error: friendlyErrorMessage(error),
            },
          }));
        }
        throw error;
      }
    },
    [preview],
  );

  const loadWorkspace = useCallback(async (bridge: DesktopBridge, workspacePath: string) => {
    workspaceLoadIntentRef.current = workspacePath;
    // Refreshing the current workspace (notably after a native picker focus event)
    // must not invalidate a concurrent global index refresh after registration.
    if (dataRef.current.workspacePath !== workspacePath) {
      workspaceIndexLoadGenerationRef.current += 1;
    }
    const generation = workspaceLoadGenerationRef.current + 1;
    workspaceLoadGenerationRef.current = generation;
    const isCurrentLoad = () => workspaceLoadGenerationRef.current === generation;
    const params = { workspacePath };
    // Main may be awaiting native storage-repair confirmation. Do not open dependent stores yet.
    const workspaceEntry = await optionalEntry("workspace", bridge, "workspace.status", params);
    if (!isCurrentLoad()) return;
    if (workspaceEntry[1].error) throw new Error(workspaceEntry[1].error);
    const requests = [
      Promise.resolve(workspaceEntry),
      optionalEntry("sessions", bridge, "session.list", { ...params, includeArchived: true }),
      optionalEntry("runs", bridge, "runs.list", params),
      optionalEntry("jobs", bridge, "jobs.list", params),
      optionalEntry("agentCatalog", bridge, "catalog.agents", params),
      optionalEntry("skillCatalog", bridge, "catalog.skills", params),
      optionalEntry("usage", bridge, "usage.get", params),
      optionalEntry("config", bridge, "config.get", params),
      optionalEntry("effectiveConfig", bridge, "config.effective.get", params),
    ];
    const entries = await Promise.all(requests);
    const values: Record<string, unknown> = {};
    const notices: Record<string, string> = {};
    for (const [key, result] of entries) {
      if (result.error) notices[key] = result.error;
      else values[key] = result.value;
    }
    const trustResult = await optionalInvoke(bridge, "workspace.trustStatus", params);
    if (!isCurrentLoad()) return;
    if (trustResult.error) notices.trust = trustResult.error;
    terminalInteractions.current.record(parseRuns(values.runs, workspacePath));
    setData((current) => {
      if (current.notices.providers) notices.providers = current.notices.providers;
      else delete notices.providers;
      if (current.notices.desktopPreferences)
        notices.desktopPreferences = current.notices.desktopPreferences;
      const trusted = booleanValue(trustResult.value?.trusted);
      const switchingWorkspace = current.workspacePath !== workspacePath;
      const workspaceMode = parseWorkspaceMode(
        isRecord(values.workspace) ? values.workspace.mode : undefined,
        "folder",
      );
      const temporary = isRecord(values.workspace) && values.workspace.temporary === true;
      const selectedWorkspace: WorkspaceView = {
        path: workspacePath,
        name: temporary ? TEMPORARY_WORKSPACE_LABEL : workspaceName(workspacePath),
        mode: workspaceMode ?? "folder",
        registered: true,
        trusted,
        ...(temporary ? { temporary: true as const } : {}),
      };
      const workspaces = [
        selectedWorkspace,
        ...current.workspaces.filter((workspace) => workspace.path !== workspacePath),
      ];
      return terminalInteractions.current.reconcile(
        mergeLoadedData(
          {
            ...current,
            workspaces,
            workspacePath,
            trusted,
            notices,
            memory:
              trusted && !switchingWorkspace
                ? current.memory
                : { workspacePath, items: [], settings: current.memory.settings, status: "idle" },
            ...(switchingWorkspace
              ? {
                  timeline: [],
                  approvals: [],
                  prompts: [],
                  changes: [],
                  changeFingerprint: undefined,
                  modelRoutes: [],
                }
              : {}),
          },
          workspacePath,
          values,
        ),
      );
    });
  }, []);

  const loadConversation = useCallback(
    async (bridge: DesktopBridge, workspacePath: string, sessionId: string) => {
      if (preview) return;
      const conversationKey = workspaceSessionKey({ workspacePath, sessionId });
      // D12 收编：过期响应护栏在 ConversationLoadTracker（分页/游标算法只在
      // daemon 服务层一处，本层仅丢弃迟到的旧加载）。
      const load = conversationLoadTracker.current.begin(conversationKey);
      const isCurrentLoad = () => conversationLoadTracker.current.isCurrent(load);
      let continuity: DesktopSessionContinuity;
      let value: unknown;
      try {
        continuity = ensureDesktopContinuity(bridge);
        const view = await continuity.open(workspacePath, sessionId);
        value = {
          items: [
            ...view.records.map((record) => record.item),
            ...view.activeOverlay.map(overlayRuntimeItem),
          ],
          queuedInputs: view.queuedInputs,
          ...(view.activeRun ? { activeRun: view.activeRun } : {}),
        };
      } catch (error) {
        if (!isCurrentLoad()) return;
        setData((current) => ({
          ...current,
          conversations: {
            ...current.conversations,
            [conversationKey]: {
              workspacePath,
              sessionId,
              items: [],
              queuedCount: 0,
              session: current.conversations[conversationKey]?.session,
              loadError: friendlyErrorMessage(error),
            },
          },
        }));
        throw error;
      }
      if (!isCurrentLoad()) return;
      const record = isRecord(value) ? value : {};
      const hydratedPlanApproval = approvalFromPlanControlSnapshot(
        continuity.planControl(workspacePath, sessionId),
        sessionId,
      );
      const activeRun = isRecord(record.activeRun) ? record.activeRun : undefined;
      const activeRunId = stringValue(activeRun?.runId) || undefined;
      const changeRunId =
        activeRunId ||
        dataRef.current.runs.find(
          (run) =>
            run.workspacePath === workspacePath &&
            run.sessionId === sessionId &&
            isTerminalRunStatus(run.status),
        )?.id;
      const usageLoad = usageLoadTracker.current.begin(conversationKey);
      const parsedConversation = parseConversation(record, workspacePath, sessionId);
      // Publish read-only statistics as they arrive, independently of run-locked metadata.
      void optionalInvoke(bridge, "usage.get", { workspacePath, sessionId }).then((result) => {
        if (result.error || !isCurrentLoad() || !usageLoadTracker.current.isCurrent(usageLoad))
          return;
        const usage = parseUsage(result.value);
        setData((current) => ({
          ...current,
          conversations: {
            ...current.conversations,
            [conversationKey]: {
              ...(current.conversations[conversationKey] ?? parsedConversation),
              usage,
            },
          },
        }));
      });
      void optionalInvoke(bridge, "session.context.get", { workspacePath, sessionId }).then(
        (result) => {
          if (result.error || !isCurrentLoad()) return;
          const context = parseSessionContext(result.value);
          setData((current) => ({
            ...current,
            conversations: {
              ...current.conversations,
              [conversationKey]: {
                ...(current.conversations[conversationKey] ?? parsedConversation),
                context,
              },
            },
          }));
        },
      );
      const [settingsResult, goalResult, sessionResult] = await Promise.all([
        optionalInvoke(bridge, "session.settings.get", { workspacePath, sessionId }),
        optionalInvoke(bridge, "goal.get", { workspacePath, sessionId }),
        optionalInvoke(bridge, "session.get", { workspacePath, sessionId }),
      ]);
      if (!isCurrentLoad()) return;
      let conversation: ConversationView = {
        ...parsedConversation,
        session: !sessionResult.error
          ? parseSessionDetail(
              sessionResult.value,
              workspacePath,
              (() => {
                const workspace = dataRef.current.workspaces.find(
                  (candidate) => candidate.path === workspacePath,
                );
                return workspace?.projectId !== undefined
                  ? {
                      projectId: workspace.projectId,
                      projectName: workspace.projectName ?? null,
                    }
                  : undefined;
              })(),
            )
          : dataRef.current.conversations[conversationKey]?.session,
        ...(activeRunId ? { runId: activeRunId } : {}),
        ...(!settingsResult.error ? { settings: parseSessionSettings(settingsResult.value) } : {}),
        ...(goalResult.value
          ? { goal: goalResult.value.goal, goalItem: parseGoalItem(goalResult.value) }
          : {}),
      };
      if (changeRunId) {
        const changeList = await optionalInvoke(bridge, "changes.list", {
          workspacePath,
          runId: changeRunId,
        });
        if (!isCurrentLoad()) return;
        if (!changeList.error && changeList.value) {
          const parsed = parseChanges(changeList.value);
          conversation = {
            ...conversation,
            changes: parsed.changes,
            changeFingerprint: parsed.fingerprint,
          };
        }
      }
      if (!isCurrentLoad()) return;
      const latestReplicaView = continuity?.view(workspacePath, sessionId);
      // Metadata may finish after a terminal frame. Use the same live revision for
      // the transcript and run controls, including an explicitly absent active run.
      const latestRun = latestReplicaView ? latestReplicaView.activeRun : activeRun;
      setData((current) => ({
        ...current,
        approvals: [
          ...current.approvals.filter(
            (approval) => approval.kind !== "plan" || approval.sessionId !== sessionId,
          ),
          ...(hydratedPlanApproval ? [hydratedPlanApproval] : []),
        ],
        conversations: {
          ...current.conversations,
          [conversationKey]: {
            ...conversation,
            usage: current.conversations[conversationKey]?.usage,
            context: current.conversations[conversationKey]?.context,
            ...(latestReplicaView
              ? {
                  items: resolvedInteractions.current.project(
                    conversationKey,
                    latestReplicaView.watermark?.historyEpoch ?? "",
                    conversationItemsFromReplica(latestReplicaView),
                    current.conversations[conversationKey]?.items ?? [],
                  ),
                  hasEarlier: latestReplicaView.olderCursor !== undefined,
                  queuedCount: latestReplicaView.queuedInputs.length,
                  queuedInputs: latestReplicaView.queuedInputs,
                  runId:
                    latestRun && !isTerminalRunStatus(stringValue(latestRun.status))
                      ? stringValue(latestRun.runId)
                      : undefined,
                }
              : {
                  items: mergeHydratedConversationItems(
                    conversation.items,
                    current.conversations[conversationKey]?.items ?? [],
                    activeRunId,
                  ),
                }),
          },
        },
        runs: latestRun
          ? mergeRunViews(current.runs, parseRuns({ runs: [latestRun] }, workspacePath))
          : current.runs.filter(
              (run) =>
                run.workspacePath !== workspacePath ||
                run.sessionId !== sessionId ||
                isTerminalRunStatus(run.status),
            ),
      }));
    },
    [ensureDesktopContinuity, preview],
  );

  const bootstrap = useCallback(async () => {
    if (preview) return;
    setConnection({ kind: "loading" });
    setMessage(undefined);
    const bridge = getBridge();
    if (!bridge) {
      setConnection({
        kind: "error",
        detail: "安全桥接未加载。请从 Pico 桌面应用启动，而不是直接打开页面。",
        retryable: false,
      });
      return;
    }
    try {
      const pingValue = await invoke(bridge, "runtime.ping", {});
      const capabilities = pingValue.capabilities.map((capability) => stringValue(capability));
      runtimeCapabilitiesRef.current = new Set(capabilities);
      if (!capabilities.includes("session-conversation-v1")) {
        throw new Error("当前 Runtime 缺少会话能力。请完全退出并重新启动 Pico。");
      }
      await loadWorkspaceIndex(bridge, true);
      setData((current) => ({ ...current, picoHome: pingValue.picoHome }));
      await Promise.all([
        loadUserCapabilities(bridge),
        loadGlobalProviderConfig(bridge),
        loadDesktopPreferences(bridge),
      ]);
      setConnection({ kind: "ready" });
    } catch (error) {
      setConnection({ kind: "error", detail: friendlyErrorMessage(error), retryable: true });
    }
  }, [
    loadDesktopPreferences,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadWorkspaceIndex,
    preview,
  ]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // 主进程监督器判定 Runtime 不可达（连续探活失败）时降级到恢复屏；降级后重新
  // 探活成功则广播 recovered，自动 re-bootstrap 回到就绪（3-C：消除 fail-stuck，
  // 渲染层只消费推送相位，不自建重试循环）。
  useEffect(() => {
    if (preview) return;
    const bridge = getBridge();
    if (!bridge) return;
    return bridge.onUnavailable(() => {
      setConnection((current) =>
        current.kind === "error"
          ? current
          : {
              kind: "error",
              detail: "本地 Runtime 已断开，正在自动恢复连接…",
              retryable: true,
            },
      );
    });
  }, [preview]);

  useEffect(() => {
    if (preview) return;
    const bridge = getBridge();
    if (!bridge) return;
    return bridge.onRecovered(() => {
      // 恢复路径与手动"立即重试"同源：重新引导（能力/工作区索引/配置）后重载
      // 当前工作区数据；会话 transcript 由路由树重挂载时的 loadSession 效应
      // 重取（error 相位下路由整体卸载，回 ready 后自然重挂）。失败则留在
      // 恢复屏等待下一轮 recovered。
      void bootstrap()
        .then(async () => {
          const workspacePath = dataRef.current.workspacePath;
          const recoveredBridge = getBridge();
          if (!workspacePath || !recoveredBridge) return;
          await loadWorkspace(recoveredBridge, workspacePath);
        })
        .catch(() => undefined);
    });
  }, [bootstrap, loadWorkspace, preview]);

  useEffect(() => {
    if (preview || connection.kind !== "ready") return;
    const bridge = getBridge();
    if (!bridge) return;
    const refreshOnFocus = () => {
      const workspacePath = dataRef.current.workspacePath;
      void loadWorkspaceIndex(bridge)
        .then(() =>
          Promise.all([
            loadUserCapabilities(bridge),
            loadGlobalProviderConfig(bridge),
            loadDesktopPreferences(bridge),
            runtimeCapabilitiesRef.current.has(WORKSPACE_MEMORY_CAPABILITY)
              ? loadUserMemorySettings(bridge)
              : undefined,
          ]),
        )
        .then(() =>
          workspacePath &&
          dataRef.current.workspacePath === workspacePath &&
          workspaceLoadIntentRef.current === workspacePath
            ? loadWorkspace(bridge, workspacePath)
            : undefined,
        )
        .catch(reportFailure);
    };
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [
    connection.kind,
    loadDesktopPreferences,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadUserMemorySettings,
    loadWorkspace,
    loadWorkspaceIndex,
    preview,
    reportFailure,
  ]);

  useEffect(() => {
    if (preview || connection.kind !== "ready" || !data.workspacePath) return;
    const bridge = getBridge();
    if (!bridge) return;
    seenEventIdsRef.current.clear();
    const workspacePath = data.workspacePath;
    let disposed = false;
    let subscription: ReturnType<DesktopBridge["events"]["subscribe"]> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let memoryRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    const dirtySessions = new Set<string>();
    const scheduleHydration = (sessionId?: string) => {
      if (sessionId) dirtySessions.add(sessionId);
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (disposed) return;
        const currentWorkspace = dataRef.current.workspacePath;
        if (!currentWorkspace) return;
        const sessions = [...dirtySessions];
        dirtySessions.clear();
        void loadWorkspace(bridge, currentWorkspace)
          .then(() =>
            Promise.all(
              sessions.map((candidate) => loadConversation(bridge, currentWorkspace, candidate)),
            ),
          )
          .catch(reportFailure);
      }, 25);
    };
    const scheduleMemoryRefresh = () => {
      if (memoryRefreshTimer) return;
      memoryRefreshTimer = setTimeout(() => {
        memoryRefreshTimer = undefined;
        if (disposed || dataRef.current.workspacePath !== workspacePath) return;
        void loadMemory(bridge, workspacePath).catch(reportFailure);
      }, 25);
    };
    const handleEvent = (event: RuntimeNotification) => {
      const scope = event.scope;
      const scopedWorkspacePath = stringValue(scope.workspacePath);
      if (scopedWorkspacePath && scopedWorkspacePath !== dataRef.current.workspacePath) return;
      const eventId = stringValue(event.eventId);
      if (eventId && seenEventIdsRef.current.has(eventId)) return;
      if (eventId) {
        seenEventIdsRef.current.add(eventId);
        if (seenEventIdsRef.current.size > MAX_RENDERER_SEEN_EVENT_IDS) {
          const oldest = seenEventIdsRef.current.values().next().value;
          if (oldest !== undefined) seenEventIdsRef.current.delete(oldest);
        }
      }
      const payload = isRecord(event.payload) ? event.payload : {};
      const topic = stringValue(event.topic);
      if (topic === "run.providerRetry") {
        const runId = stringValue(scope.runId);
        const sessionId = stringValue(scope.sessionId);
        setData((current) => {
          const run = current.runs.find(
            (candidate) =>
              candidate.workspacePath === workspacePath &&
              candidate.id === runId &&
              candidate.sessionId === sessionId &&
              !isTerminalRunStatus(candidate.status),
          );
          if (!run) return current;
          const providerRetries = applyProviderRetryNotification(current.providerRetries, event);
          return providerRetries === current.providerRetries
            ? current
            : { ...current, providerRetries };
        });
      } else if (isMemoryNotificationTopic(topic)) {
        if (topic === "memory.learning.changed") {
          setExecutionLearningRevision((revision) => revision + 1);
          scheduleMemoryRefresh();
        } else if (topic === "memory.changed" && payload.entityType === "settings") {
          void loadUserMemorySettings(bridge).catch(reportFailure);
        } else {
          scheduleMemoryRefresh();
        }
      } else if (topic === "approval.requested") {
        // wire 语义读取经 @pico/protocol parseApprovalRequestedPayload（与 TUI
        // 客户端同源；planId 不回退 approvalId 的兜底语义由此回流）。
        const approval = parseDesktopToolApproval(payload, {
          runId: stringValue(scope.runId),
          sessionId: stringValue(scope.sessionId) || undefined,
        });
        // Plan cards are recovery-capable controls, so only the durable PlanControl
        // snapshot/projection may create them. Generic approval replay remains display
        // authority for non-Plan approvals only.
        if (approval && !terminalInteractions.current.has(workspacePath, approval.runId)) {
          setData((current) => ({
            ...current,
            approvals: [
              ...current.approvals.filter((item) => item.id !== approval.id),
              {
                ...approval,
              },
            ],
          }));
        }
      } else if (topic === "prompt.requested") {
        const runId = stringValue(payload.runId ?? scope.runId);
        if (terminalInteractions.current.has(workspacePath, runId)) return;
        const prompt = isRecord(payload.prompt) ? payload.prompt : {};
        const options = Array.isArray(prompt.options)
          ? prompt.options.map((item) =>
              isRecord(item) ? stringValue(item.label) : stringValue(item),
            )
          : [];
        setData((current) => ({
          ...current,
          prompts: [
            ...current.prompts.filter((item) => item.id !== stringValue(payload.promptId)),
            {
              id: stringValue(payload.promptId),
              runId,
              question: stringValue(prompt.question ?? prompt.message, "Pico 需要你的选择"),
              options,
            },
          ],
        }));
      } else if (topic === "approval.resolved") {
        const approvalId = stringValue(payload.approvalId);
        setData((current) =>
          resolveApprovalState(current, {
            approvalId,
            decision: stringValue(payload.decision),
            workspacePath,
            sessionId: stringValue(scope.sessionId),
            runId: stringValue(scope.runId ?? payload.runId),
          }),
        );
      } else if (topic === "prompt.resolved") {
        const promptId = stringValue(payload.promptId);
        setData((current) =>
          resolvePromptState(current, {
            promptId,
            workspacePath,
            sessionId: stringValue(scope.sessionId),
            runId: stringValue(scope.runId ?? payload.runId),
          }),
        );
      } else if (topic === "run.started") {
        const run = isRecord(payload.run) ? payload.run : {};
        const runId = stringValue(scope.runId ?? run.runId);
        const sessionId = stringValue(scope.sessionId ?? run.sessionId);
        const conversationKey = sessionId
          ? workspaceSessionKey({ workspacePath, sessionId })
          : undefined;
        if (runId) {
          const startedRun = {
            id: runId,
            workspacePath,
            sessionId: sessionId || undefined,
            description: stringValue(run.description, "会话运行"),
            status: stringValue(run.status, "running"),
            ...(typeof run.version === "number" ? { version: run.version } : {}),
            startedAt: numberValue(run.startedAt, event.at),
            updatedAt: numberValue(run.updatedAt, event.at),
          };
          terminalInteractions.current.record([startedRun]);
          setData((current) => ({
            ...current,
            runs: [
              startedRun,
              ...current.runs.filter(
                (candidate) => candidate.workspacePath !== workspacePath || candidate.id !== runId,
              ),
            ],
            ...(sessionId && conversationKey
              ? {
                  conversations: {
                    ...current.conversations,
                    [conversationKey]: {
                      ...(current.conversations[conversationKey] ?? {
                        workspacePath,
                        sessionId,
                        items: [],
                        queuedCount: 0,
                      }),
                      runId,
                      items: (current.conversations[conversationKey]?.items ?? []).filter(
                        (candidate) =>
                          (candidate.kind !== "thinking" &&
                            candidate.kind !== "assistantMessage") ||
                          candidate.streaming !== true,
                      ),
                    },
                  },
                }
              : {}),
          }));
        }
        scheduleHydration(sessionId || undefined);
      } else if (topic === "run.timeline") {
        setData((current) => ({
          ...current,
          timeline: applyTimelineNotification(current.timeline, event),
          providerRetries: applyProviderRetryNotification(current.providerRetries, event),
        }));
      } else if (topic === "run.finished") {
        setData((current) => ({
          ...current,
          providerRetries: applyProviderRetryNotification(current.providerRetries, event),
        }));
        scheduleHydration(stringValue(scope.sessionId) || undefined);
      } else if (topic === "config.updated") {
        const changedCapabilities = Array.isArray(payload.capabilities)
          ? payload.capabilities.map((item) => stringValue(item))
          : [];
        if (
          changedCapabilities.includes("skills") ||
          changedCapabilities.includes("mcp") ||
          changedCapabilities.includes("subagents") ||
          Array.isArray(payload.providerIds)
        ) {
          void loadUserCapabilities(bridge)
            .then(async () => {
              const current = dataRef.current;
              await Promise.all([
                changedCapabilities.includes("skills") && current.skillScope.workspacePath
                  ? loadScopedCapabilities(bridge, "skills", current.skillScope.workspacePath)
                  : undefined,
                changedCapabilities.includes("mcp") && current.mcpScope.workspacePath
                  ? loadScopedCapabilities(bridge, "mcp", current.mcpScope.workspacePath)
                  : undefined,
              ]);
            })
            .catch(reportFailure);
        }
        if (Array.isArray(payload.providerIds)) {
          void loadGlobalProviderConfig(bridge).catch(reportFailure);
        }
        scheduleHydration();
      } else if (shouldBatchHydrateRuntimeNotification(topic)) {
        scheduleHydration(stringValue(scope.sessionId) || undefined);
      }
    };
    void (async () => {
      // Capture the durable boundary first, hydrate current state once, then only
      // subscribe after that high-watermark. Historical events never enter the
      // Main/preload pending buffers or trigger one refresh per old event.
      const boundary = await bridge.runtime["events.replay"]({ workspacePath, limit: 1 });
      if (!boundary.ok) throw new Error(boundary.error.message);
      if (
        disposed ||
        dataRef.current.workspacePath !== workspacePath ||
        workspaceLoadIntentRef.current !== workspacePath
      ) {
        return;
      }
      await loadWorkspace(bridge, workspacePath);
      if (disposed) return;
      const highWatermarkEventId = boundary.value.highWatermarkEventId;
      subscription = bridge.events.subscribe(
        {
          workspacePath,
          ...(highWatermarkEventId ? { afterEventId: highWatermarkEventId } : {}),
        },
        handleEvent,
      );
      const result = await subscription.ready;
      if (!result.ok && !disposed) setMessage(`事件订阅失败：${result.error.message}`, "error");
    })().catch((error: unknown) => {
      if (!disposed) reportFailure(error);
    });
    return () => {
      disposed = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (memoryRefreshTimer) clearTimeout(memoryRefreshTimer);
      subscription?.dispose();
      desktopContinuityRef.current?.dispose();
      desktopContinuityRef.current = undefined;
      desktopContinuityBridgeRef.current = undefined;
    };
  }, [
    connection.kind,
    data.workspacePath,
    loadConversation,
    loadGlobalProviderConfig,
    loadMemory,
    loadScopedCapabilities,
    loadUserCapabilities,
    loadUserMemorySettings,
    loadWorkspace,
    preview,
    reportFailure,
  ]);

  const perform = useCallback(
    async (
      label: string,
      operation: (bridge: DesktopBridge) => Promise<void>,
    ): Promise<boolean> => {
      setBusy(label);
      // 不在此处清空上一条 message：错误反馈若被新动作开始即抹去，用户来不及看清。
      // 新动作完成（成功或失败）会自行设置 message 覆盖；进行中的 busy 态另有指示。
      try {
        if (preview) {
          await operation(createPreviewBridge());
          return true;
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("桌面安全桥接不可用。");
        await operation(bridge);
        return true;
      } catch (error) {
        if (!preview && label.startsWith("memory-") && isMemoryConflict(error)) {
          const bridge = getBridge();
          const workspacePath = dataRef.current.workspacePath;
          if (bridge && workspacePath) {
            try {
              await loadMemory(bridge, workspacePath);
            } catch (reloadError) {
              reportFailure(reloadError);
              return false;
            }
          }
          setMessage("记忆已在另一处更新，已重新加载最新内容。请检查后重试本次操作。", "error");
          return false;
        }
        if (
          !preview &&
          label.startsWith("mcp-user-") &&
          error instanceof RuntimeInvocationError &&
          (error.code === "CONFIG_REVISION_CONFLICT" || error.code === "CONFLICT")
        ) {
          const bridge = getBridge();
          if (bridge) {
            try {
              await loadUserCapabilities(bridge);
            } catch (reloadError) {
              reportFailure(reloadError);
              return false;
            }
          }
          setMessage("MCP 配置已在另一处更新，已刷新用户级列表。请检查后重试。", "error");
          return false;
        }
        if (
          !preview &&
          error instanceof RuntimeInvocationError &&
          error.code === "METHOD_NOT_FOUND"
        ) {
          if (label.startsWith("queue-")) {
            setMessage("当前 Runtime 版本不支持队列管理，请更新 Pico 桌面端后重试。", "error");
            return false;
          }
          if (label.startsWith("transcript-") || label === "revise-session-message") {
            setMessage(
              "当前 Runtime 版本不支持这项会话历史操作，请更新 Pico 桌面端后重试。",
              "error",
            );
            return false;
          }
        }
        if (
          !preview &&
          label.startsWith("provider-") &&
          error instanceof RuntimeInvocationError &&
          (error.code === "CONFIG_REVISION_CONFLICT" || error.code === "CONFLICT")
        ) {
          const bridge = getBridge();
          if (bridge) {
            try {
              await loadGlobalProviderConfig(bridge);
              const workspacePath = dataRef.current.workspacePath;
              if (workspacePath) await loadWorkspace(bridge, workspacePath);
            } catch (reloadError) {
              reportFailure(reloadError);
              return false;
            }
          }
          // CONFLICT also includes dependency guards (stored keys, default routes, active
          // runs). Refresh the snapshot, but preserve the actionable server explanation.
          setMessage(error.message, "error");
          return false;
        }
        reportFailure(error, ACTION_FAILURE_FALLBACKS[label]);
        return false;
      } finally {
        setBusy(undefined);
      }
    },
    [
      loadGlobalProviderConfig,
      loadMemory,
      loadUserCapabilities,
      loadWorkspace,
      preview,
      reportFailure,
    ],
  );

  const refreshQueue = useCallback(
    (bridge: DesktopBridge, ref: WorkspaceSessionRef) => {
      // Queue mutations do not advance the transcript watermark. Reopen the
      // replica immediately so later stream frames cannot restore its old queue.
      void loadConversation(bridge, ref.workspacePath, ref.sessionId).catch((cause) =>
        setMessage(`队列操作已完成，但刷新失败：${friendlyErrorMessage(cause)}`, "error"),
      );
    },
    [loadConversation],
  );

  const actions = useMemo<RuntimeActions>(
    () => ({
      dismissMessage() {
        setMessage(undefined);
      },
      showMessage(text, kind) {
        setMessage(text, kind);
      },
      async listExternalSessionSources() {
        if (preview) {
          return [
            { id: "codex", name: "Codex", available: false },
            { id: "claude-code", name: "Claude Code", available: false },
            { id: "opencode", name: "OpenCode", available: false },
          ];
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return (await invoke(bridge, "externalSessions.sources", {})).sources;
      },
      async listExternalSessions(params) {
        if (preview) return { sessions: [], nextCursor: null };
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return invoke(bridge, "externalSessions.list", params);
      },
      async importExternalSession(params) {
        if (preview) throw new Error("预览模式无法导入外部任务");
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        const result = await invoke(bridge, "externalSessions.import", params);
        try {
          await loadWorkspace(bridge, result.session.workspacePath);
        } catch (error) {
          setMessage(`任务已导入，但工作区刷新失败：${friendlyErrorMessage(error)}`, "error");
        }
        return result.session;
      },
      async chooseWorkspace() {
        let selectedWorkspacePath: string | undefined;
        await perform("choose-workspace", async (bridge) => {
          const result = await bridge.platform.chooseWorkspace();
          if (!result.ok) throw new Error(result.error.message);
          if (!result.value) return;
          if (preview) {
            selectedWorkspacePath = result.value;
            setData((current) => ({
              ...previewData,
              memory: { ...previewData.memory, settings: current.memory.settings },
            }));
            return;
          }
          const registeredValue = await invoke(bridge, "workspace.register", {
            workspacePath: result.value,
          });
          const workspacePath = stringValue(registeredValue.workspacePath, result.value);
          selectedWorkspacePath = workspacePath;
          await loadWorkspaceIndex(bridge);
          await loadWorkspace(bridge, workspacePath);
        });
        return selectedWorkspacePath;
      },
      async registerWorkspace() {
        let registeredWorkspacePath: string | undefined;
        await perform("register-workspace", async (bridge) => {
          const result = await bridge.platform.chooseWorkspace();
          if (!result.ok) throw new Error(result.error.message);
          if (!result.value) return;
          if (preview) {
            registeredWorkspacePath = result.value;
            return;
          }
          const registeredValue = await invoke(bridge, "workspace.register", {
            workspacePath: result.value,
          });
          registeredWorkspacePath = stringValue(registeredValue.workspacePath, result.value);
          await loadWorkspaceIndex(bridge);
          setMessage("项目已添加；当前会话和新任务选择保持不变。");
        });
        return registeredWorkspacePath;
      },
      async ensureTemporaryWorkspace() {
        return temporaryWorkspaceRequest.current.run(async () => {
          let temporaryWorkspacePath: string | undefined;
          await perform("ensure-temporary-workspace", async (bridge) => {
            if (preview) {
              temporaryWorkspacePath = previewData.workspacePath;
              setData((current) => ({
                ...previewData,
                memory: { ...previewData.memory, settings: current.memory.settings },
              }));
              return;
            }
            const status = await invoke(bridge, "workspace.temporary.ensure", {});
            temporaryWorkspacePath = status.workspacePath;
            // The Host has registered and trusted this temporary workspace. Publish
            // that fact before admission/navigation, without waiting for page metadata.
            workspaceIndexLoadGenerationRef.current += 1;
            workspaceLoadGenerationRef.current += 1;
            workspaceLoadIntentRef.current = status.workspacePath;
            setData((current) => ({
              ...current,
              workspacePath: status.workspacePath,
              workspaceMode: status.mode,
              workspaceBranch: status.branch || undefined,
              workspaceCapabilities: status.capabilities,
              trusted: true,
              workspaces: [
                {
                  path: status.workspacePath,
                  name: TEMPORARY_WORKSPACE_LABEL,
                  mode: status.mode,
                  registered: true,
                  trusted: true,
                  temporary: true,
                },
                ...current.workspaces.filter(
                  (workspace) => workspace.path !== status.workspacePath,
                ),
              ],
              timeline: [],
              approvals: [],
              prompts: [],
              changes: [],
              changeFingerprint: undefined,
              modelRoutes: parseModelRoutes({ providers: current.providerConfig.providers }),
              memory: {
                workspacePath: status.workspacePath,
                items: [],
                settings: current.memory.settings,
                status: "idle",
              },
            }));
          });
          return temporaryWorkspacePath;
        });
      },
      async selectWorkspace(workspacePath) {
        if (!workspacePath) return;
        if (preview) {
          setData((current) => ({
            ...previewData,
            memory: { ...previewData.memory, settings: current.memory.settings },
          }));
          return;
        }
        await perform("select-workspace", async (bridge) => {
          await loadWorkspace(bridge, workspacePath);
        });
      },
      async trustWorkspace(workspacePath, trusted) {
        if (!workspacePath) return;
        await perform("trust-workspace", async (bridge) => {
          if (!preview) await invoke(bridge, "workspace.trust", { workspacePath, trusted });
          if (!preview) {
            await loadWorkspaceIndex(bridge);
            if (
              dataRef.current.workspacePath === workspacePath &&
              workspaceLoadIntentRef.current === workspacePath
            ) {
              await loadWorkspace(bridge, workspacePath);
            }
            return;
          }
          setData((current) => ({
            ...current,
            trusted,
            workspaces: current.workspaces.map((workspace) =>
              workspace.path === workspacePath ? { ...workspace, trusted } : workspace,
            ),
          }));
        });
      },
      async unregisterWorkspace(workspacePath) {
        if (!workspacePath) return false;
        return perform("unregister-workspace", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "workspace.unregister", { workspacePath });
            await loadWorkspaceIndex(bridge);
          } else {
            setData((current) => ({
              ...current,
              workspaces: current.workspaces.filter(
                (workspace) => workspace.path !== workspacePath,
              ),
              sessions: current.sessions.filter(
                (session) => session.workspacePath !== workspacePath,
              ),
              runs: current.runs.filter((run) => run.workspacePath !== workspacePath),
            }));
          }
          setMessage("项目已从 Pico 列表移除，磁盘文件未被删除。");
        });
      },
      reload: bootstrap,
      async createGoalSession(workspacePath, initialSettings) {
        let ref: WorkspaceSessionRef | undefined;
        const succeeded = await perform("create-goal-session", async (bridge) => {
          const created = await invoke(bridge, "session.create", { workspacePath });
          ref = { workspacePath, sessionId: created.session.sessionId };
          if (initialSettings && Object.keys(initialSettings).length > 0) {
            await invoke(bridge, "session.settings.update", {
              ...ref,
              ...(initialSettings.modelRouteId
                ? { modelRouteId: initialSettings.modelRouteId }
                : {}),
              ...(initialSettings.collaborationMode
                ? { collaborationMode: initialSettings.collaborationMode }
                : {}),
              ...(initialSettings.orchestrationMode
                ? { orchestrationMode: initialSettings.orchestrationMode }
                : {}),
              ...(initialSettings.permissionMode
                ? { permissionMode: initialSettings.permissionMode }
                : {}),
              ...(initialSettings.thinkingEffort !== undefined
                ? { thinkingEffort: initialSettings.thinkingEffort }
                : {}),
            });
          }
          await loadWorkspace(bridge, workspacePath);
          await loadConversation(bridge, workspacePath, ref.sessionId);
        });
        return succeeded ? ref : undefined;
      },
      async controlGoal(ref, input) {
        const key = workspaceSessionKey(ref);
        if (pendingGoalControls.current.has(key)) return false;
        pendingGoalControls.current.add(key);
        const applyGoal = (goal: RuntimeGoalSnapshot | null) =>
          setData((current) => ({
            ...current,
            conversations: {
              ...current.conversations,
              [key]: {
                ...(current.conversations[key] ?? { ...ref, items: [], queuedCount: 0 }),
                goal,
                goalItem: parseGoalItem({ goal }),
              },
            },
          }));
        try {
          return await perform(`goal-control:${key}`, async (bridge) => {
            const succeeded = await controlGoalRequest(
              (method, params) => invoke(bridge, method, params),
              ref,
              input,
              applyGoal,
            );
            if (!succeeded)
              throw new Error("Goal 已在另一处更新，已刷新最新状态；请检查后重新操作。");
            setMessage(
              input.action === "arm"
                ? "Goal 已设置，发送下一条消息后开始执行。"
                : input.action === "pause"
                  ? "Goal 已暂停。"
                  : input.action === "resume"
                    ? "Goal 已恢复。"
                    : "Goal 已清除，历史记录会保留。",
            );
          });
        } finally {
          pendingGoalControls.current.delete(key);
        }
      },
      async loadSession(ref) {
        if (!ref.workspacePath || !ref.sessionId) return;
        await perform("load-session", async (bridge) => {
          if (preview) return;
          if (dataRef.current.workspacePath !== ref.workspacePath) {
            await loadWorkspace(bridge, ref.workspacePath);
          }
          await loadConversation(bridge, ref.workspacePath, ref.sessionId);
        });
      },
      async loadEarlierSession(ref) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return;
        await perform("load-earlier-session", async (bridge) => {
          if (preview) return;
          await loadConversation(bridge, workspacePath, sessionId);
        });
      },
      async sendMessage(input) {
        let workspacePath = input.workspacePath;
        if (!workspacePath || (!input.text.trim() && !input.skills?.length && !input.files?.length))
          return { succeeded: false };
        const swarmCommand =
          !input.activation && !input.skills?.length ? parseSwarmCommand(input.text) : undefined;
        let resolvedSessionId = input.sessionId;
        const sourceKey =
          input.sourceKey ??
          (input.sessionId
            ? workspaceSessionKey({ workspacePath, sessionId: input.sessionId })
            : `new:${workspacePath}`);
        let confirmedSend = false;
        let fileError: { readonly file: File; readonly message: string } | undefined;
        let preparationKey: string | undefined;
        const succeeded = await perform("send-message", async (bridge) => {
          if (input.files?.length && (input.activation || input.skills?.length || swarmCommand))
            throw new Error("附件暂不支持技能、Agent 或 Swarm 命令，请先移除附件或改为普通消息。");
          if (input.files?.length && input.behavior === "steer")
            throw new Error("附件需要新回合，请选择排队或停止并替换。");
          if (input.files?.length && preview) throw new Error("预览模式不支持上传附件。");
          if (
            input.skills?.length &&
            !preview &&
            !runtimeCapabilitiesRef.current.has("structured-skills-v1")
          ) {
            throw new Error(
              "当前 Runtime 尚不支持多个技能。请完全退出 Pico 并更新 Runtime 后重试；草稿已保留。",
            );
          }
          if (input.skills?.length && input.activation)
            throw new Error("技能与 Agent 不能在同一条消息中使用。");
          if (input.skills?.length && input.behavior === "steer")
            throw new Error("技能需要新回合，请选择排队或停止并替换。");
          if (preview) {
            confirmedSend = true;
            resolvedSessionId ??= "session-atlas";
            const sessionId = resolvedSessionId;
            if (!sessionId) return;
            const conversationKey = workspaceSessionKey({ workspacePath, sessionId });
            setData((current) => {
              const conversation = current.conversations[conversationKey] ?? {
                workspacePath,
                sessionId,
                items: [],
                queuedCount: 0,
              };
              return {
                ...current,
                conversations: {
                  ...current.conversations,
                  [conversationKey]: {
                    ...conversation,
                    items: [
                      ...conversation.items,
                      {
                        id: `preview-user-${Date.now()}`,
                        kind: "userMessage" as const,
                        text: input.text.trim(),
                        at: Date.now(),
                      },
                    ],
                  },
                },
              };
            });
            return;
          }
          const picoHome = dataRef.current.picoHome;
          if (!picoHome) throw new Error("尚未确认 Pico 存储位置，请等待连接恢复后发送。");
          if (getPendingSendRepository().get({ picoHome, sourceKey }))
            throw new Error("这份草稿有待确认的发送，请先恢复发送结果或放弃恢复。");
          preparationKey = JSON.stringify([picoHome, sourceKey]);
          let attachments: readonly RuntimeArtifactInputAttachment[] = [];
          if (input.files?.length || fileSendPreparation.current.session(preparationKey)) {
            try {
              const prepared = await fileSendPreparation.current.prepare(
                (method, params) => invoke(bridge, method, params),
                preparationKey,
                {
                  workspacePath,
                  ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                  ...(input.initialSettings ? { initialSettings: input.initialSettings } : {}),
                  files: input.files ?? [],
                },
              );
              resolvedSessionId = prepared.ref.sessionId;
              workspacePath = prepared.ref.workspacePath;
              attachments = prepared.attachments;
            } catch (cause) {
              resolvedSessionId ??= fileSendPreparation.current.session(preparationKey)?.sessionId;
              if (cause instanceof FileUploadError)
                fileError = { file: cause.file, message: cause.message };
              throw cause;
            }
          }
          if (input.files?.length)
            pendingFileDrafts.current.set(
              preparationKey,
              captureFileDraftClear(sourceKey, input.files),
            );
          const pending = await getPendingSendRepository().send(
            { picoHome, sourceKey },
            {
              workspacePath,
              ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
              input:
                input.activation?.kind === "skill"
                  ? { kind: "skill", name: input.activation.name, args: input.text.trim() }
                  : input.activation?.kind === "agent"
                    ? {
                        kind: "agent",
                        name: input.activation.name,
                        task: input.text.trim(),
                        ...(input.activation.subagentId
                          ? { subagentId: input.activation.subagentId }
                          : {}),
                      }
                    : swarmCommand?.kind === "run_once"
                      ? {
                          kind: "text",
                          text: swarmCommand.task,
                          orchestrationMode: "swarm",
                        }
                      : {
                          kind: "text",
                          text: input.text.trim(),
                          ...(attachments.length ? { attachments } : {}),
                          ...(input.skills?.length ? { skills: input.skills } : {}),
                        },
              ...(!resolvedSessionId && input.initialSettings
                ? { initialSettings: input.initialSettings }
                : {}),
              behavior: input.behavior ?? "auto",
              ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
              idempotencyKey: crypto.randomUUID(),
            },
            input.draftSnapshot ?? input.text,
            (params) => invoke(bridge, "session.send", params),
            syncPendingSends,
          );
          if (!pending.confirmed) return;
          confirmedSend = true;
          if (preparationKey) {
            fileSendPreparation.current.complete(preparationKey);
            pendingFileDrafts.current.get(preparationKey)?.();
            pendingFileDrafts.current.delete(preparationKey);
          }
          clearPersistentDraftIfUnchanged(sourceKey, pending.record.draftSnapshot);
          const session = pending.value.session;
          resolvedSessionId = stringValue(session.sessionId, input.sessionId);
          // Admission succeeded. Inspection may wait behind the active run; it must
          // neither delay clearing the sent draft nor turn a refresh error into a
          // failed send that the user might submit again.
          void (async () => {
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await Promise.all([
              resolvedSessionId
                ? loadConversation(bridge, workspacePath, resolvedSessionId)
                : undefined,
              loadWorkspace(bridge, workspacePath),
            ]);
          })().catch((cause) =>
            setMessage(`发送已确认，但原会话暂时不可用：${friendlyErrorMessage(cause)}`, "error"),
          );
        });
        return {
          succeeded: succeeded && confirmedSend,
          ...(succeeded && confirmedSend ? { workspacePath } : {}),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          ...(fileError ? { fileError } : {}),
        };
      },
      async recoverPendingSend(sourceKey) {
        let recovered: { workspacePath: string; sessionId: string } | undefined;
        const succeeded = await perform("recover-send", async (bridge) => {
          const picoHome = dataRef.current.picoHome;
          if (!picoHome) throw new Error("尚未确认 Pico 存储位置，请等待连接恢复。");
          const pending = await getPendingSendRepository().recover(
            { picoHome, sourceKey },
            runtimeCapabilitiesRef.current.has(SESSION_SEND_REPLAY_CAPABILITY),
            (params) => invoke(bridge, "session.send", params),
            syncPendingSends,
          );
          if (!pending.confirmed) return;
          clearPersistentDraftIfUnchanged(sourceKey, pending.record.draftSnapshot);
          const sessionId = pending.value.session.sessionId;
          const workspacePath = pending.record.params.workspacePath;
          const preparationKey = JSON.stringify([picoHome, sourceKey]);
          fileSendPreparation.current.complete(preparationKey);
          pendingFileDrafts.current.get(preparationKey)?.();
          pendingFileDrafts.current.delete(preparationKey);
          recovered = { workspacePath, sessionId };
          setMessage("发送结果已确认。");
          void (async () => {
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await loadWorkspace(bridge, workspacePath);
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await loadConversation(bridge, workspacePath, sessionId);
          })().catch((cause) => {
            setMessage(`发送已确认，但原会话暂时不可用：${friendlyErrorMessage(cause)}`, "error");
          });
        });
        return { succeeded: succeeded && Boolean(recovered), ...recovered };
      },
      abandonPendingSend(sourceKey) {
        const picoHome = dataRef.current.picoHome;
        if (!picoHome) return;
        try {
          getPendingSendRepository().abandon({ picoHome, sourceKey });
          syncPendingSends();
          setMessage("已放弃恢复，文字草稿已保留。原请求可能已经执行，Host 上的执行不会被取消。");
        } catch (cause) {
          reportFailure(cause);
        }
      },
      async renameSession(ref, title) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !title.trim()) return false;
        return perform("rename-session", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "session.rename", {
              workspacePath,
              sessionId,
              title: title.trim(),
            });
            await loadWorkspace(bridge, workspacePath);
            await loadConversation(bridge, workspacePath, sessionId);
            return;
          }
          setData((current) => ({
            ...current,
            sessions: current.sessions.map((session) =>
              session.workspacePath === workspacePath && session.id === sessionId
                ? { ...session, title: title.trim() }
                : session,
            ),
          }));
        });
      },
      async forkSession(ref) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return undefined;
        let forkedSessionId: string | undefined;
        await perform("fork-session", async (bridge) => {
          if (preview) {
            forkedSessionId = `${sessionId}-fork`;
            return;
          }
          const value = await invoke(bridge, "session.fork", { workspacePath, sessionId });
          const session = value.session;
          forkedSessionId = stringValue(session.sessionId);
          await loadWorkspace(bridge, workspacePath);
          if (forkedSessionId) await loadConversation(bridge, workspacePath, forkedSessionId);
        });
        return forkedSessionId ? { workspacePath, sessionId: forkedSessionId } : undefined;
      },
      async reviseSessionMessage(ref, targetEventId, replacementText, idempotencyKey) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId || !replacementText.trim()) return undefined;
        let revisedSessionId: string | undefined;
        await perform("revise-session-message", async (bridge) => {
          if (preview) throw new Error("预览会话不支持编辑旧消息。");
          const result = await invoke(bridge, "session.revise", {
            workspacePath,
            sourceSessionId: sessionId,
            targetEventId,
            replacementText,
            idempotencyKey,
          });
          revisedSessionId = stringValue(result.session.sessionId) || undefined;
          await loadWorkspace(bridge, workspacePath);
          if (revisedSessionId) await loadConversation(bridge, workspacePath, revisedSessionId);
        });
        return revisedSessionId ? { workspacePath, sessionId: revisedSessionId } : undefined;
      },
      async updateQueuedInput(ref, queueId, input) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return false;
        return perform("queue-update", async (bridge) => {
          try {
            const result = await invoke(bridge, "session.queue.update", {
              workspacePath,
              sessionId,
              queueId,
              input,
            });
            const key = workspaceSessionKey(ref);
            const current = dataRef.current.conversations[key]?.queuedInputs ?? [];
            setData((value) =>
              withConversationQueue(
                value,
                ref,
                current.map((item) => (item.queueId === queueId ? result.queuedInput : item)),
              ),
            );
            refreshQueue(bridge, ref);
          } catch (error) {
            if (error instanceof RuntimeInvocationError && error.code === "CONFLICT") {
              await loadConversation(bridge, workspacePath, sessionId);
            }
            throw error;
          }
        });
      },
      async removeQueuedInput(ref, queueId) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return false;
        return perform("queue-remove", async (bridge) => {
          try {
            await invoke(bridge, "session.queue.remove", { workspacePath, sessionId, queueId });
            const key = workspaceSessionKey(ref);
            const current = dataRef.current.conversations[key]?.queuedInputs ?? [];
            setData((value) =>
              withConversationQueue(
                value,
                ref,
                current.filter((item) => item.queueId !== queueId),
              ),
            );
            refreshQueue(bridge, ref);
          } catch (error) {
            if (error instanceof RuntimeInvocationError && error.code === "CONFLICT") {
              await loadConversation(bridge, workspacePath, sessionId);
            }
            throw error;
          }
        });
      },
      async reorderQueuedInputs(ref, queueIds) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return false;
        return perform("queue-reorder", async (bridge) => {
          try {
            const result = await invoke(bridge, "session.queue.reorder", {
              workspacePath,
              sessionId,
              queueIds: [...queueIds],
            });
            setData((value) => withConversationQueue(value, ref, result.queuedInputs));
            refreshQueue(bridge, ref);
          } catch (error) {
            if (error instanceof RuntimeInvocationError && error.code === "CONFLICT") {
              await loadConversation(bridge, workspacePath, sessionId);
            }
            throw error;
          }
        });
      },
      async moveQueuedInputToNext(ref, queueId) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return false;
        return perform("queue-move-next", async (bridge) => {
          try {
            const result = await invoke(bridge, "session.queue.moveToNext", {
              workspacePath,
              sessionId,
              queueId,
            });
            setData((value) => withConversationQueue(value, ref, result.queuedInputs));
            refreshQueue(bridge, ref);
          } catch (error) {
            if (error instanceof RuntimeInvocationError && error.code === "CONFLICT") {
              await loadConversation(bridge, workspacePath, sessionId);
            }
            throw error;
          }
        });
      },
      async steerQueuedInput(ref, queueId, expectedRunId) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !sessionId) return false;
        return perform("queue-steer", async (bridge) => {
          if (!runtimeCapabilitiesRef.current.has("session-queue-steer-v1")) {
            throw new Error("当前 Runtime 不支持队列引导，请更新并重启 Pico。");
          }
          try {
            await invoke(bridge, "session.queue.steer", {
              workspacePath,
              sessionId,
              queueId,
              expectedRunId,
            });
            const key = workspaceSessionKey(ref);
            setData((value) =>
              withConversationQueue(
                value,
                ref,
                (value.conversations[key]?.queuedInputs ?? []).filter(
                  (item) => item.queueId !== queueId,
                ),
              ),
            );
            refreshQueue(bridge, ref);
            setMessage("已引导当前运行，将在下一次模型调用前接收这条指令。");
          } catch (error) {
            if (error instanceof RuntimeInvocationError && error.code === "CONFLICT") {
              await loadConversation(bridge, workspacePath, sessionId);
            }
            throw error;
          }
        });
      },
      async compactSession(ref) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return false;
        return perform("compact-session", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "session.compact", { workspacePath, sessionId });
            await loadConversation(bridge, workspacePath, sessionId);
          }
          setMessage("会话上下文已压缩，可见历史已从 Runtime 重新加载。");
        });
      },
      async updateSessionSettings(ref, patch) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return false;
        return perform("session-settings", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "session.settings.update", {
              workspacePath,
              sessionId,
              ...patch,
            });
            await loadConversation(bridge, workspacePath, sessionId);
          }
        });
      },
      async setSessionArchived(ref, archived) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return false;
        return perform("session-state", async (bridge) => {
          if (!preview)
            await invoke(bridge, archived ? "session.archive" : "session.restore", {
              workspacePath,
              sessionId,
            });
          if (
            !preview &&
            !dataRef.current.sessions.some(
              (session) => session.workspacePath === workspacePath && session.id === sessionId,
            )
          )
            await loadConversation(bridge, workspacePath, sessionId);
          setData((current) => ({
            ...current,
            sessions: current.sessions.map((session) =>
              session.workspacePath === workspacePath && session.id === sessionId
                ? { ...session, status: archived ? "archived" : "active" }
                : session,
            ),
          }));
        });
      },
      async setSessionPinned(ref, pinned) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return;
        await perform("session-state", async (bridge) => {
          if (!preview)
            await invoke(bridge, pinned ? "session.pin" : "session.unpin", {
              workspacePath,
              sessionId,
            });
          if (
            !preview &&
            !dataRef.current.sessions.some(
              (session) => session.workspacePath === workspacePath && session.id === sessionId,
            )
          )
            await loadConversation(bridge, workspacePath, sessionId);
          setData((current) => ({
            ...current,
            sessions: current.sessions
              .map((session) =>
                session.workspacePath === workspacePath && session.id === sessionId
                  ? { ...session, pinned }
                  : session,
              )
              .sort(compareSessions),
          }));
        });
      },
      async deleteSession(ref) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return false;
        const key = workspaceSessionKey(ref);
        return await perform("session-state", async (bridge) => {
          if (!preview) await invoke(bridge, "session.delete", { workspacePath, sessionId });
          setData((current) => {
            const conversations = { ...current.conversations };
            delete conversations[key];
            return {
              ...current,
              sessions: current.sessions.filter(
                (session) => session.workspacePath !== workspacePath || session.id !== sessionId,
              ),
              runs: current.runs.filter(
                (run) => run.workspacePath !== workspacePath || run.sessionId !== sessionId,
              ),
              conversations,
            };
          });
        });
      },
      async pauseRun(runId) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("pause-run", async (bridge) => {
          if (!preview) await invoke(bridge, "run.pause", { workspacePath, runId });
          setData((current) => ({
            ...current,
            runs: current.runs.map((run) =>
              run.workspacePath === workspacePath && run.id === runId
                ? { ...run, status: "pause_requested" }
                : run,
            ),
          }));
        });
      },
      async resumeRun(runId) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("resume-run", async (bridge) => {
          if (!preview) await invoke(bridge, "run.resume", { workspacePath, runId });
          setData((current) => ({
            ...current,
            runs: current.runs.map((run) =>
              run.workspacePath === workspacePath && run.id === runId
                ? { ...run, status: "running" }
                : run,
            ),
          }));
        });
      },
      async stopRun(runId) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("stop-run", async (bridge) => {
          if (!preview) await invoke(bridge, "run.cancel", { workspacePath, runId });
          setData((current) => ({
            ...current,
            runs: current.runs.map((run) =>
              run.workspacePath === workspacePath && run.id === runId
                ? { ...run, status: "cancelling" }
                : run,
            ),
          }));
        });
      },
      async steerRun(runId, messageText) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !messageText.trim()) return;
        await perform("steer-run", async (bridge) => {
          if (!preview)
            await invoke(bridge, "run.steer", {
              workspacePath,
              runId,
              message: messageText.trim(),
            });
          setMessage("新指令已排队，会在安全边界生效。");
        });
      },
      async respondApproval(id, decision) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("approval", async (bridge) => {
          if (!preview)
            await invoke(bridge, "approval.respond", {
              workspacePath,
              approvalId: id,
              decision,
              idempotencyKey: crypto.randomUUID(),
            });
          setData((current) =>
            resolveApprovalState(current, {
              approvalId: id,
              decision,
              workspacePath,
              sessionId: "",
              runId: current.approvals.find((approval) => approval.id === id)?.runId ?? "",
            }),
          );
        });
      },
      async respondPlan(input) {
        const workspacePath = input.workspacePath ?? dataRef.current.workspacePath;
        if (!workspacePath) return false;
        if (input.action === "continue_editing" && !input.feedback?.trim()) {
          throw new Error("继续修改计划时必须填写反馈。");
        }
        return perform("plan-response", async (bridge) => {
          if (!preview) {
            try {
              await invoke(bridge, "plan.respond", {
                workspacePath,
                sessionId: input.sessionId,
                planId: input.planId,
                action: input.action,
                expectedRevision: input.expectedRevision,
                expectedSessionSequence: input.expectedSessionSequence,
                controlEpoch: input.controlEpoch,
                ...(input.feedback?.trim() ? { feedback: input.feedback.trim() } : {}),
              });
            } catch (error) {
              await loadConversation(bridge, workspacePath, input.sessionId);
              throw error;
            }
            await loadConversation(bridge, workspacePath, input.sessionId);
          }
          setData((current) => ({
            ...current,
            approvals: current.approvals.filter(
              (approval) =>
                approval.planId !== input.planId ||
                approval.expectedRevision !== input.expectedRevision,
            ),
          }));
        });
      },
      async respondPrompt(id, answer) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !answer.trim()) return;
        await perform("prompt", async (bridge) => {
          if (!preview)
            await invoke(bridge, "prompt.respond", {
              workspacePath,
              promptId: id,
              answer: answer.trim(),
              idempotencyKey: crypto.randomUUID(),
            });
          setData((current) =>
            resolvePromptState(current, {
              promptId: id,
              workspacePath,
              sessionId: "",
              runId: current.prompts.find((prompt) => prompt.id === id)?.runId ?? "",
            }),
          );
        });
      },
      async queryReview(workspacePath, runId) {
        if (preview)
          return {
            changes: previewData.changes,
            fingerprint: previewData.changeFingerprint ?? "preview",
          };
        const bridge = getBridge();
        if (!bridge) throw new Error("桌面安全桥接不可用。");
        const value = await invoke(bridge, "changes.list", { workspacePath, runId });
        return { ...parseChanges(value), fingerprint: value.fingerprint };
      },
      async queryReviewDiff(workspacePath, runId, path) {
        if (preview)
          return {
            patch: previewData.changes.find((change) => change.path === path)?.patch ?? "",
            fingerprint: previewData.changeFingerprint ?? "preview",
          };
        const bridge = getBridge();
        if (!bridge) throw new Error("桌面安全桥接不可用。");
        return invoke(bridge, "changes.diff", { workspacePath, runId, path });
      },
      async loadChangeDiff(input) {
        const { workspacePath, sessionId, runId, path } = input;
        if (!workspacePath || !runId || !path) return;
        await perform("change-diff", async (bridge) => {
          if (preview) return;
          const value = await invoke(bridge, "changes.diff", { workspacePath, runId, path });
          const patch = stringValue(value.patch) || "Runtime 未返回此文件的 diff 内容。";
          setData((current) => {
            if (!sessionId) {
              return {
                ...current,
                changes: current.changes.map((change) =>
                  change.path === path ? { ...change, patch } : change,
                ),
              };
            }
            const key = workspaceSessionKey({ workspacePath, sessionId });
            const conversation = current.conversations[key];
            if (!conversation) return current;
            return {
              ...current,
              conversations: {
                ...current.conversations,
                [key]: {
                  ...conversation,
                  changes: (conversation.changes ?? []).map((change) =>
                    change.path === path ? { ...change, patch } : change,
                  ),
                },
              },
            };
          });
        });
      },
      supportsReviewIdempotency: () =>
        preview || runtimeCapabilitiesRef.current.has(REVIEW_IDEMPOTENCY_RUNTIME_CAPABILITY),
      async reviewChanges(decision, reviewMessage, target) {
        const workspacePath = target?.workspacePath ?? dataRef.current.workspacePath;
        const runId =
          target?.runId ??
          dataRef.current.runs.find((run) => run.workspacePath === workspacePath)?.id;
        const expectedFingerprint = target?.fingerprint ?? dataRef.current.changeFingerprint;
        if (!workspacePath || !runId || !expectedFingerprint) return false;
        let failure: unknown;
        const succeeded = await perform("review", async (bridge) => {
          try {
            if (!preview) {
              if (
                target?.idempotencyKey &&
                !runtimeCapabilitiesRef.current.has(REVIEW_IDEMPOTENCY_RUNTIME_CAPABILITY)
              )
                throw new RuntimeInvocationError(
                  "METHOD_NOT_FOUND",
                  "电脑尚未支持审阅请求恢复，请更新并重启 Pico",
                  false,
                );
              const result = await invoke(bridge, "changes.review", {
                workspacePath,
                runId,
                decision,
                expectedFingerprint,
                ...(reviewMessage ? { message: reviewMessage } : {}),
                ...(target?.idempotencyKey ? { idempotencyKey: target.idempotencyKey } : {}),
              });
              if (!result.accepted)
                throw new RuntimeInvocationError(
                  "CONFLICT",
                  "电脑未接受本次审阅，请刷新后检查。",
                  false,
                );
            }
            setMessage(
              decision === "approve"
                ? "更改审阅已批准；工作区文件不会再次写入。"
                : "修改意见已记录。",
            );
          } catch (error) {
            failure = error;
            throw error;
          }
        });
        if (failure) throw failure;
        return succeeded;
      },
      async applyChanges(target) {
        const workspacePath = target?.workspacePath ?? dataRef.current.workspacePath;
        const runId =
          target?.runId ??
          dataRef.current.runs.find((run) => run.workspacePath === workspacePath)?.id;
        const expectedFingerprint = target?.fingerprint ?? dataRef.current.changeFingerprint;
        if (!workspacePath || !runId || !expectedFingerprint) return;
        await perform("apply", async (bridge) => {
          if (!preview)
            await invoke(bridge, "changes.apply", { workspacePath, runId, expectedFingerprint });
          setMessage("已核验当前工作区内容并确认更改。");
        });
      },
      async previewRewind(ref) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath) return undefined;
        let previewResult:
          | {
              readonly checkpointId: string;
              readonly fingerprint: string;
              readonly changeCount: number;
            }
          | undefined;
        await perform("rewind-preview", async (bridge) => {
          if (preview) {
            previewResult = {
              checkpointId: "preview-checkpoint",
              fingerprint: "preview-rewind:54b9c2",
              changeCount: dataRef.current.changes.length,
            };
            return;
          }
          const listValue = await invoke(bridge, "rewind.list", { workspacePath, sessionId });
          const list = isRecord(listValue) ? recordArray(listValue.checkpoints) : [];
          const checkpoint = [...list].sort(
            (left, right) => numberValue(right.createdAt) - numberValue(left.createdAt),
          )[0];
          const checkpointId = checkpoint ? stringValue(checkpoint.checkpointId) : "";
          if (!checkpointId) throw new Error("当前会话没有可用检查点。");
          const value = await invoke(bridge, "rewind.preview", {
            workspacePath,
            sessionId,
            checkpointId,
          });
          previewResult = {
            checkpointId,
            fingerprint: stringValue(value.fingerprint),
            changeCount: recordArray(value.changes).length,
          };
        });
        return previewResult;
      },
      async applyRewind(ref, checkpointId, fingerprint) {
        const { workspacePath, sessionId } = ref;
        if (!workspacePath || !fingerprint) return undefined;
        let restored: WorkspaceSessionRef | undefined;
        await perform("rewind-apply", async (bridge) => {
          let targetSessionId = sessionId;
          if (!preview) {
            const result = await invoke(bridge, "rewind.apply", {
              workspacePath,
              sessionId,
              checkpointId,
              expectedFingerprint: fingerprint,
              mode: "both",
              idempotencyKey: globalThis.crypto.randomUUID(),
            });
            if (!result.applied || result.sourceSessionId !== sessionId)
              throw new Error("回退结果与原会话不一致，请核对电脑状态。");
            targetSessionId = result.sessionId;
          }
          restored = { workspacePath, sessionId: targetSessionId };
          setMessage("已回到检查点。Runtime 已使用预览指纹重新验证。");
          if (
            !preview &&
            dataRef.current.workspacePath === workspacePath &&
            workspaceLoadIntentRef.current === workspacePath
          )
            void (async () => {
              await loadWorkspace(bridge, workspacePath);
              if (
                dataRef.current.workspacePath !== workspacePath ||
                workspaceLoadIntentRef.current !== workspacePath
              )
                return;
              await loadConversation(bridge, workspacePath, targetSessionId);
            })().catch(reportFailure);
        });
        return restored;
      },
      async toggleJob(id, enabled) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("toggle-job", async (bridge) => {
          if (!preview)
            await invoke(bridge, "jobs.setEnabled", { workspacePath, jobId: id, enabled });
          setData((current) => ({
            ...current,
            jobs: current.jobs.map((job) => (job.id === id ? { ...job, enabled } : job)),
          }));
        });
      },
      async createJob(input) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !input.name.trim() || !input.prompt.trim() || !input.schedule.trim())
          return false;
        return perform("create-job", async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              jobs: [
                ...current.jobs,
                {
                  id: `preview-job-${Date.now()}`,
                  workspacePath,
                  name: input.name.trim(),
                  prompt: input.prompt.trim(),
                  schedule: input.schedule.trim(),
                  enabled: true,
                  status: "idle",
                  updatedAt: Date.now(),
                },
              ],
            }));
          } else {
            await invoke(bridge, "jobs.create", {
              workspacePath,
              name: input.name.trim(),
              prompt: input.prompt.trim(),
              schedule: input.schedule.trim(),
              ...(input.timeZone ? { timeZone: input.timeZone } : {}),
              enabled: true,
            });
            await loadWorkspace(bridge, workspacePath);
          }
        });
      },
      async loadJobHistory(id) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return [];
        const bridge = preview ? createPreviewBridge() : getBridge();
        if (!bridge) throw new Error("桌面安全桥接不可用。");
        const result = await invoke(bridge, "jobs.history", {
          workspacePath,
          jobId: id,
          limit: 10,
        });
        return result.runs;
      },
      async previewJobSchedule(input) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return undefined;
        const bridge = preview ? createPreviewBridge() : getBridge();
        if (!bridge) throw new Error("桌面安全桥接不可用。");
        const result = await invoke(bridge, "jobs.list", {
          workspacePath,
          schedule: input.schedule,
          timeZone: input.timeZone,
        });
        return result.schedulePreview?.nextRunAt;
      },
      async runJob(id) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("run-job", async (bridge) => {
          if (!preview) await invoke(bridge, "jobs.runNow", { workspacePath, jobId: id });
          setData((current) => ({
            ...current,
            jobs: current.jobs.map((job) =>
              job.id === id ? { ...job, status: "running", updatedAt: Date.now() } : job,
            ),
          }));
        });
      },
      async deleteJob(id) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("delete-job", async (bridge) => {
          if (!preview) await invoke(bridge, "jobs.delete", { workspacePath, jobId: id });
          setData((current) => ({
            ...current,
            jobs: current.jobs.filter((job) => job.id !== id),
          }));
        });
      },
      async loadCapabilityScope(kind, workspacePath) {
        await perform(`capability-${kind}`, async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              ...(kind === "skills"
                ? {
                    skills: current.skillScope.userItems,
                    skillScope: { ...current.skillScope, workspacePath },
                  }
                : {
                    mcpServers: current.mcpScope.userItems,
                    mcpScope: { ...current.mcpScope, workspacePath },
                  }),
            }));
            return;
          }
          await loadScopedCapabilities(bridge, kind, workspacePath);
        });
      },
      async addUserMcp(server) {
        const revision = dataRef.current.mcpScope.userRevision;
        if (!revision) {
          setMessage("MCP 用户级配置尚未加载，请刷新后再试。", "error");
          return false;
        }
        if (dataRef.current.mcpScope.userItems.some((item) => item.name === server.name)) {
          setMessage(
            `MCP 服务 ${server.name} 已存在。Desktop v1 不会覆盖现有配置，以避免丢失密钥。`,
            "error",
          );
          return false;
        }
        return perform("mcp-user-add", async (bridge) => {
          if (preview) {
            const item: CapabilityView = {
              id: `user:mcp:${server.name}`,
              name: server.name,
              description: `${server.transport.toUpperCase()} · ${server.transport === "stdio" ? server.command : server.url}`,
              state: server.enabled === false ? "disabled" : "ready",
              meta: server.transport,
              source: {
                scope: "user",
                sourceId: "user:mcp",
                sourceLabel: "~/.pico/config.json",
                readOnly: false,
                effective: true,
              },
            };
            setData((current) => {
              const userItems = [
                ...current.mcpScope.userItems.filter((candidate) => candidate.name !== server.name),
                item,
              ];
              return {
                ...current,
                mcpServers: [
                  ...current.mcpServers.filter(
                    (candidate) =>
                      candidate.name !== server.name || candidate.source?.scope !== "user",
                  ),
                  item,
                ],
                mcpScope: {
                  ...current.mcpScope,
                  userItems,
                  userRevision: `${current.mcpScope.userRevision}-next`,
                },
              };
            });
          } else {
            await invoke(bridge, "mcp.user.upsert", {
              server,
              expectedRevision: revision,
              idempotencyKey: globalThis.crypto.randomUUID(),
            });
            await loadUserCapabilities(bridge);
            const workspacePath = dataRef.current.mcpScope.workspacePath;
            if (workspacePath) await loadScopedCapabilities(bridge, "mcp", workspacePath);
          }
          setMessage(`MCP 服务 ${server.name} 已添加。`);
        });
      },
      async loadSubagentSettings() {
        if (preview) {
          const snapshot = dataRef.current.subagentSettings ?? {
            presets: [],
            connections: [],
            revision: "preview",
          };
          if (!dataRef.current.subagentSettings)
            setData((current) => ({ ...current, subagentSettings: snapshot }));
          return snapshot;
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        const snapshot = await invoke(bridge, "subagents.get", {});
        setData((current) => ({ ...current, subagentSettings: snapshot }));
        return snapshot;
      },
      async updateSubagentSettings(presets, expectedRevision) {
        if (preview) {
          const previous = dataRef.current.subagentSettings ?? {
            presets: [],
            connections: [],
            revision: "preview",
          };
          const snapshot: RuntimeSubagentSettingsSnapshot = {
            ...previous,
            presets: presets.map((preset) => {
              const availability: RuntimeSubagentAvailability = preset.enabled
                ? { status: "available" }
                : { status: "unavailable", reason: "disabled" };
              return { ...preset, availability };
            }),
            revision: `${previous.revision}-next`,
          };
          setData((current) => ({ ...current, subagentSettings: snapshot }));
          return snapshot;
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        const snapshot = await invoke(bridge, "subagents.update", { presets, expectedRevision });
        setData((current) => ({ ...current, subagentSettings: snapshot }));
        const workspacePath = dataRef.current.workspacePath;
        if (workspacePath) {
          void loadWorkspace(bridge, workspacePath).catch((cause: unknown) =>
            setMessage(friendlyErrorMessage(cause), "error"),
          );
        }
        return snapshot;
      },
      async deleteUserMcp(serverName) {
        const revision = dataRef.current.mcpScope.userRevision;
        if (!revision) {
          setMessage("MCP 用户级配置尚未加载，请刷新后再试。", "error");
          return false;
        }
        return perform("mcp-user-delete", async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              mcpServers: current.mcpServers.filter(
                (candidate) => candidate.name !== serverName || candidate.source?.scope !== "user",
              ),
              mcpScope: {
                ...current.mcpScope,
                userItems: current.mcpScope.userItems.filter(
                  (candidate) => candidate.name !== serverName,
                ),
                userRevision: `${current.mcpScope.userRevision}-next`,
              },
            }));
          } else {
            await invoke(bridge, "mcp.user.delete", {
              serverName,
              expectedRevision: revision,
              idempotencyKey: globalThis.crypto.randomUUID(),
            });
            await loadUserCapabilities(bridge);
            const workspacePath = dataRef.current.mcpScope.workspacePath;
            if (workspacePath) await loadScopedCapabilities(bridge, "mcp", workspacePath);
          }
          setMessage(`MCP 服务 ${serverName} 已删除。`);
        });
      },
      async upsertProvider(provider, newConnectionSecret, createOnly = false) {
        const providerConfig = dataRef.current.providerConfig;
        if (
          (createOnly || newConnectionSecret !== undefined) &&
          ((provider.auth !== "none" && !newConnectionSecret?.trim()) ||
            providerConfig.providers.some((item) => item.id === provider.id))
        ) {
          setMessage("API Key 不能为空，且新连接 ID 不能与已有连接重复。", "error");
          return false;
        }
        if (!providerConfig.writable) {
          setMessage(
            providerConfig.supported
              ? "连接配置尚未完整加载，请重新加载后再试。"
              : "当前 Runtime 不支持统一连接配置。请完全退出并重新启动 Pico。",
            "error",
          );
          return false;
        }
        return perform("provider-save", async (bridge) => {
          if (preview) {
            const previous = dataRef.current.providerConfig.providers.find(
              (item) => item.id === provider.id,
            );
            const next: ProviderView = {
              ...provider,
              origin: "user",
              fingerprint: previous?.fingerprint ?? `preview-${provider.id}-fingerprint`,
              credentialStatus:
                newConnectionSecret || provider.auth === "none"
                  ? "ready"
                  : (previous?.credentialStatus ?? "missing"),
              credentialSource: newConnectionSecret
                ? "config"
                : (previous?.credentialSource ?? "none"),
              storedCredentialPresent:
                Boolean(newConnectionSecret) || (previous?.storedCredentialPresent ?? false),
            };
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                providers: [
                  ...current.providerConfig.providers.filter((item) => item.id !== provider.id),
                  next,
                ],
              },
            }));
            setMessage(`连接 ${provider.id} 已保存。`);
            return;
          }
          if (provider.modelCapabilities && !isJsonValue(provider.modelCapabilities)) {
            throw new Error("连接的模型能力配置必须是 JSON 对象。");
          }
          const runtimeProvider: RuntimeProviderInput = {
            id: provider.id,
            protocol: provider.protocol,
            ...(provider.modelProtocols ? { modelProtocols: provider.modelProtocols } : {}),
            ...(provider.auth ? { auth: provider.auth } : {}),
            baseURL: provider.baseURL,
            apiKeyEnv: provider.apiKeyEnv,
            models: provider.models,
            ...(provider.disabledModels ? { disabledModels: provider.disabledModels } : {}),
            discoverModels: provider.discoverModels,
            ...(provider.modelCapabilities
              ? { modelCapabilities: provider.modelCapabilities }
              : {}),
          };
          try {
            const params = { provider: runtimeProvider, expectedRevision: providerConfig.revision };
            if (createOnly || newConnectionSecret !== undefined) {
              await saveProviderConnection(
                (method, input) => invoke(bridge, method, input),
                params,
                newConnectionSecret,
              );
            } else {
              await invoke(bridge, "provider.upsert", params);
            }
          } finally {
            // Reconcile partial writes and unknown transport outcomes before allowing a retry.
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          }
          setMessage(`连接 ${provider.id} 已保存。`);
        });
      },
      async deleteProvider(providerId) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("provider-delete", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "provider.delete", {
              providerId,
              expectedRevision: providerConfig.revision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                providers: current.providerConfig.providers.filter(
                  (provider) => provider.id !== providerId,
                ),
              },
            }));
          }
          setMessage(`连接 ${providerId} 已删除。`);
        });
      },
      async setDefaultModelRoute(modelRouteId) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        const defaults: RuntimeUserDefaults = {
          ...(modelRouteId ? { modelRouteId } : {}),
          ...(providerConfig.userDefaults.collaborationMode
            ? { collaborationMode: providerConfig.userDefaults.collaborationMode }
            : {}),
          ...(providerConfig.userDefaults.orchestrationMode
            ? { orchestrationMode: providerConfig.userDefaults.orchestrationMode }
            : {}),
          ...(providerConfig.userDefaults.permissionMode
            ? { permissionMode: providerConfig.userDefaults.permissionMode }
            : {}),
          ...(providerConfig.userDefaults.thinkingEffort
            ? { thinkingEffort: providerConfig.userDefaults.thinkingEffort }
            : {}),
          ...(providerConfig.userDefaults.webSearch
            ? { webSearch: providerConfig.userDefaults.webSearch }
            : {}),
        };
        return perform("provider-default", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "config.user.update", {
              defaults,
              expectedRevision: providerConfig.revision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                userDefaults: {
                  ...current.providerConfig.userDefaults,
                  ...(modelRouteId ? { modelRouteId } : { modelRouteId: undefined }),
                },
              },
            }));
          }
          setMessage(modelRouteId ? "默认模型已更新。" : "已清除用户默认模型。");
        });
      },
      async refreshProviders() {
        await perform("provider-refresh", async (bridge) => {
          if (!preview) {
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          }
        });
      },
      async testProviderConnection(providerId, model) {
        if (preview) return { ok: false, durationMs: 0, message: "预览模式无法测试连接" };
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return invoke(bridge, "provider.test", { providerId, model });
      },
      async setWebSearch(webSearch) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("web-search-settings", async (bridge) => {
          if (!preview) {
            try {
              await invoke(bridge, "config.user.update", {
                defaults: {
                  ...Object.fromEntries(
                    Object.entries(providerConfig.userDefaults).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ),
                  webSearch,
                },
                expectedRevision: providerConfig.revision,
              });
            } finally {
              // Recover the current revision after conflicts or unknown write outcomes.
              await loadGlobalProviderConfig(bridge);
            }
          } else {
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                userDefaults: { ...current.providerConfig.userDefaults, webSearch },
              },
            }));
          }
          setMessage("联网搜索设置已保存，下一次运行生效。");
        });
      },
      async queryUsage(input = {}) {
        let usage: UsageView | undefined;
        await perform("usage-query", async (bridge) => {
          if (preview) {
            usage = { ...previewData.usage, refreshedAt: Date.now() };
            return;
          }
          const params = {
            ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
            ...(input.from !== undefined ? { from: input.from } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
          };
          usage = {
            ...parseUsage(await invoke(bridge, "usage.get", params)),
            refreshedAt: Date.now(),
          };
        });
        return usage;
      },
      async setProviderCredential(providerId, secret, expectedRevision) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable || !secret) return false;
        return perform("provider-credential", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "provider.credential.set", {
              providerId,
              secret,
              expectedRevision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                providers: current.providerConfig.providers.map((provider) =>
                  provider.id === providerId
                    ? {
                        ...provider,
                        credentialStatus: "ready",
                        credentialSource: "config",
                        storedCredentialPresent: true,
                      }
                    : provider,
                ),
              },
            }));
          }
          setMessage(`连接 ${providerId} 的 API Key 已保存到 ~/.pico/config.json。`);
        });
      },
      async deleteProviderCredential(providerId, expectedRevision) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("provider-credential-delete", async (bridge) => {
          if (!preview) {
            await invoke(bridge, "provider.credential.delete", {
              providerId,
              expectedRevision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await loadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: {
                ...current.providerConfig,
                revision: `${current.providerConfig.revision}-next`,
                providers: current.providerConfig.providers.map((provider) =>
                  provider.id === providerId
                    ? {
                        ...provider,
                        credentialStatus: "missing",
                        credentialSource: "none",
                        storedCredentialPresent: false,
                      }
                    : provider,
                ),
              },
            }));
          }
          setMessage(`连接 ${providerId} 在 ~/.pico/config.json 中的 API Key 已删除。`);
        });
      },
      async queryMemoryScope(workspacePath, tab, cursor) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          (dataRef.current.workspacePath !== workspacePath || dataRef.current.trusted) &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        if (!allowed()) throw new Error("该工作区不可用或尚未信任，未读取记忆。");
        if (preview) return { memory: { items: previewData.memory.items } };
        const bridge = getBridge();
        if (!bridge) throw new Error("当前连接不可用。");
        let result: MemoryScopePage;
        if (tab === "pending") {
          if (
            !(
              runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            )
          )
            throw new Error("当前 Host 不支持经验审核，请更新后重试。");
          result = {
            suggestions: await invoke(bridge, "memory.learning.query", {
              workspacePath,
              ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? { learningVersion: 3 as const }
                : {}),
            }),
          };
        } else if (tab === "usage") {
          if (!runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY))
            throw new Error("当前 Host 不支持经验使用记录，请更新后重试。");
          result = {
            usage: await invoke(bridge, "memory.experience.query", {
              workspacePath,
              ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? { learningVersion: 3 as const }
                : {}),
              limit: 50,
              ...(cursor ? { cursor } : {}),
            }),
          };
        } else {
          if (!runtimeCapabilitiesRef.current.has("workspace-memory-v1"))
            throw new Error("当前 Host 不支持记忆管理。");
          result = {
            memory: await invoke(bridge, "memory.list", {
              workspacePath,
              lifecycleStates: [tab === "archived" ? "archived" : "active"],
              limit: 50,
              ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? {
                    learningVersion: (runtimeCapabilitiesRef.current.has(
                      MEMORY_LEARNING_V3_CAPABILITY,
                    )
                      ? 3
                      : 2) as 2 | 3,
                  }
                : {}),
              ...(runtimeCapabilitiesRef.current.has(MEMORY_PAGINATION_RUNTIME_CAPABILITY)
                ? { paged: true as const, ...(cursor ? { cursor } : {}) }
                : {}),
            }),
          };
        }
        // A trust revocation or host switch invalidates even an already returned read.
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async queryMemoryConsolidationHistory(workspacePath) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          dataRef.current.workspacePath === workspacePath &&
          dataRef.current.trusted &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        const bridge = getBridge();
        if (preview || !bridge || !allowed())
          throw new Error("需要连接并信任当前工作区后才能读取自动整理记录。");
        const result = await invoke(bridge, "memory.consolidation.history", { workspacePath });
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async undoMemoryConsolidation(workspacePath, batchId) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          dataRef.current.workspacePath === workspacePath &&
          dataRef.current.trusted &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        const bridge = getBridge();
        if (preview || !bridge || !allowed())
          throw new Error("需要连接并信任当前工作区后才能撤销自动整理。");
        const result = await invoke(bridge, "memory.consolidation.undo", {
          workspacePath,
          batchId,
        });
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async refreshMemory() {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return;
        await perform("memory-refresh", async (bridge) => {
          await loadMemory(bridge, workspacePath);
          if (dataRef.current.workspacePath === workspacePath)
            setExecutionLearningRevision((revision) => revision + 1);
        });
      },
      async queryTaskExperiences(workspacePath, options = {}) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        return invoke(bridge, "memory.learning.query", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
          workspacePath,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options.review ? { review: options.review } : {}),
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          options.representation
            ? { representation: options.representation }
            : {}),
        });
      },
      async detailTaskExperience(workspacePath, candidateId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        return invoke(bridge, "memory.learning.detail", {
          workspacePath,
          candidateId,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
        });
      },
      async reviewTaskExperience(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        if (
          !runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          (input.action === "revise" || input.action === "keep_case")
        )
          throw new Error("当前 Host 不支持此操作，请更新后重试。");
        const result = await invoke(bridge, "memory.learning.review", {
          workspacePath,
          ...input,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
        });
        if (dataRef.current.workspacePath === workspacePath) {
          setExecutionLearningRevision((revision) => revision + 1);
          void loadMemory(bridge, workspacePath).catch(() => undefined);
        }
        return result.candidate;
      },
      async feedbackTaskExperience(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        const result = await invoke(bridge, "memory.learning.feedback", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
          workspacePath,
          ...input,
        });
        if (dataRef.current.workspacePath === workspacePath)
          setExecutionLearningRevision((revision) => revision + 1);
        return result.candidate;
      },
      async queryExperienceUses(workspacePath, options = {}) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        return invoke(bridge, "memory.experience.query", {
          workspacePath,
          ...options,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
        });
      },
      async detailExperienceUse(workspacePath, useId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        return invoke(bridge, "memory.experience.detail", {
          workspacePath,
          useId,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
        });
      },
      async feedbackExperienceUse(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        if (
          !runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          (input.action === "helpful" || input.action === "correct")
        )
          throw new Error("当前 Host 不支持此操作，请更新后重试。");
        const result = await invoke(bridge, "memory.experience.feedback", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
          workspacePath,
          ...input,
        });
        if (dataRef.current.workspacePath === workspacePath) {
          setExecutionLearningRevision((revision) => revision + 1);
          void loadMemory(bridge, workspacePath).catch(() => undefined);
        }
        return result;
      },
      async getExperienceMemoryItem(workspacePath, itemId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前工作区无法读取经验管理状态。");
        try {
          return (
            await invoke(bridge, "memory.get", {
              workspacePath,
              itemId,
              ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? {
                    learningVersion: (runtimeCapabilitiesRef.current.has(
                      MEMORY_LEARNING_V3_CAPABILITY,
                    )
                      ? 3
                      : 2) as 2 | 3,
                  }
                : {}),
            })
          ).item;
        } catch (failure) {
          if (failure instanceof RuntimeInvocationError && failure.code === "NOT_FOUND")
            return undefined;
          throw failure;
        }
      },
      async loadMoreMemory() {
        const current = dataRef.current;
        const workspacePath = current.workspacePath;
        const page = current.memory.pageInfo;
        const cursor = page?.nextCursor;
        if (!workspacePath || !current.trusted || current.memory.status !== "ready" || !cursor)
          return;
        const read = ++memoryLoadGenerationRef.current;
        setData((data) => ({
          ...data,
          memory: { ...data.memory, status: "loading", error: undefined },
        }));
        await perform("memory-more", async (bridge) => {
          try {
            const result = await invoke(bridge, "memory.list", {
              workspacePath,
              paged: true,
              limit: 50,
              cursor,
              lifecycleStates: ["active", "archived"],
              ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? {
                    learningVersion: (runtimeCapabilitiesRef.current.has(
                      MEMORY_LEARNING_V3_CAPABILITY,
                    )
                      ? 3
                      : 2) as 2 | 3,
                  }
                : {}),
            });
            if (
              read !== memoryLoadGenerationRef.current ||
              dataRef.current.workspacePath !== workspacePath
            )
              return;
            if (!result.pageInfo || result.pageInfo.revision !== page.revision)
              throw new RuntimeInvocationError("CONFLICT", "记忆列表已变化，请刷新后继续。", false);
            setData((data) => ({
              ...data,
              memory: {
                ...data.memory,
                items: [
                  ...data.memory.items,
                  ...result.items.filter(
                    (item) => !data.memory.items.some((old) => old.itemId === item.itemId),
                  ),
                ],
                pageInfo: result.pageInfo,
                status: "ready",
                error: undefined,
              },
            }));
          } catch (error) {
            if (
              read !== memoryLoadGenerationRef.current ||
              dataRef.current.workspacePath !== workspacePath
            )
              return;
            if (isMemoryConflict(error)) {
              await loadMemory(bridge, workspacePath);
              return;
            }
            setData((data) => ({
              ...data,
              memory: { ...data.memory, status: "ready", error: friendlyErrorMessage(error) },
            }));
            throw error;
          }
        });
      },
      async createMemoryItem(text) {
        const workspacePath = dataRef.current.workspacePath;
        const content = text.trim();
        if (!workspacePath || !dataRef.current.trusted || !content) return undefined;
        let created: RuntimeMemoryItem | undefined;
        setMessage(undefined);
        await perform("memory-create", async (bridge) => {
          if (preview) {
            const now = Date.now();
            const itemId = crypto.randomUUID();
            created = {
              itemId,
              version: 1,
              content,
              kind: "note",
              statementType: "fact",
              temporalType: "undated",
              scopeType: "workspace",
              scopeKey: workspacePath,
              eventStartedAt: null,
              eventEndedAt: null,
              observedAt: now,
              lifecycleState: "active",
              origin: "user_requested",
              contentHash: `preview:${itemId}`,
              createdAt: now,
              updatedAt: now,
              sources: [],
            };
          } else {
            try {
              created = (await invoke(bridge, "memory.create", { workspacePath, text: content }))
                .item;
            } catch (error) {
              if (
                error instanceof RuntimeInvocationError &&
                error.code === "INVALID_PARAMS" &&
                error.message.includes("安全扫描")
              )
                throw new Error(
                  "内容未通过记忆安全检查，尚未保存。请移除疑似密钥等敏感信息后重试。",
                  { cause: error },
                );
              throw error;
            }
          }
          if (dataRef.current.workspacePath !== workspacePath) return;
          const item = created;
          // The write is already durable. Show its result even if the follow-up read fails.
          setData((current) =>
            current.workspacePath !== workspacePath
              ? current
              : {
                  ...current,
                  memory: {
                    ...current.memory,
                    workspacePath,
                    items: [
                      item,
                      ...(current.memory.workspacePath === workspacePath
                        ? current.memory.items
                        : []
                      ).filter((candidate) => candidate.itemId !== item.itemId),
                    ],
                  },
                },
          );
          if (!preview) {
            try {
              await loadMemory(bridge, workspacePath);
            } catch {
              if (dataRef.current.workspacePath === workspacePath)
                setMessage("记忆已保存，但列表刷新失败。请点击刷新重试。", "error");
            }
          }
        });
        return created;
      },
      async queryMemoryContext(query) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted || !query.trim()) return undefined;
        let result: RuntimeResult<"memory.context.preview"> | undefined;
        await perform("memory-preview", async (bridge) => {
          result = preview
            ? {
                items: [],
                budget: {
                  maxItems: 3,
                  maxTokens: 320,
                  usedItems: 0,
                  usedTokens: 0,
                  truncated: false,
                },
                block: "",
                references: [],
                diagnostics: [],
              }
            : await invoke(bridge, "memory.context.preview", {
                workspacePath,
                query: query.trim(),
                ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
                runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                  ? {
                      learningVersion: (runtimeCapabilitiesRef.current.has(
                        MEMORY_LEARNING_V3_CAPABILITY,
                      )
                        ? 3
                        : 2) as 2 | 3,
                    }
                  : {}),
              });
        });
        return dataRef.current.workspacePath === workspacePath ? result : undefined;
      },
      async queryMemoryMetrics(input = {}) {
        let result: RuntimeResult<"memory.metrics.get"> | undefined;
        await perform("memory-metrics", async (bridge) => {
          const to = input.to ?? Date.now();
          result = preview
            ? {
                metrics: {
                  scope: "user",
                  from: input.from ?? Math.max(0, to - 7 * 86_400_000),
                  to,
                  groups: [],
                  unknownReceiptCount: 0,
                },
              }
            : await invoke(bridge, "memory.metrics.get", {
                ...(input.from === undefined ? {} : { from: input.from }),
                ...(input.to === undefined ? {} : { to: input.to }),
                ...(input.includeJobs &&
                runtimeCapabilitiesRef.current.has("memory-extraction-durable-v1")
                  ? { includeJobs: true }
                  : {}),
              });
        });
        return result;
      },
      async updateMemoryItem(itemId, expectedVersion, patch) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return undefined;
        let updated: RuntimeMemoryItem | undefined;
        await perform("memory-update", async (bridge) => {
          if (preview) {
            const item = dataRef.current.memory.items.find(
              (candidate) => candidate.itemId === itemId,
            );
            if (!item || item.version !== expectedVersion) return;
            updated = {
              ...item,
              sources: ("sources" in item ? item.sources : []) as RuntimeMemoryItem["sources"],
              ...patch,
              version: item.version + 1,
              updatedAt: Date.now(),
              ...(Object.keys(patch).some((key) => key !== "lifecycleState")
                ? { origin: "user_requested" as const, sources: [] }
                : {}),
            };
            const nextItem = updated;
            setData((current) => {
              return {
                ...current,
                memory: {
                  ...current.memory,
                  items: current.memory.items.map((candidate) =>
                    candidate.itemId === itemId ? nextItem : candidate,
                  ),
                },
              };
            });
          } else {
            const result = await invoke(bridge, "memory.update", {
              workspacePath,
              itemId,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
              ...patch,
            });
            updated = result.item;
            await loadMemory(bridge, workspacePath);
          }
          setMessage("记忆已更新。");
        });
        return updated;
      },
      async deleteMemoryItem(itemId, expectedVersion) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return false;
        return perform("memory-delete", async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              memory: {
                ...current.memory,
                items: current.memory.items.filter((item) => item.itemId !== itemId),
              },
            }));
          } else {
            await invoke(bridge, "memory.delete", {
              workspacePath,
              itemId,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
            });
            await loadMemory(bridge, workspacePath);
          }
          setMessage("记忆已删除，无法撤销。");
        });
      },
      async updateMemorySettings(expectedVersion, patch) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return undefined;
        let updated: RuntimeMemorySettings | undefined;
        await perform("memory-settings", async (bridge) => {
          if (preview) {
            const settings = dataRef.current.memory.settings;
            if (!settings || settings.version !== expectedVersion) return;
            const nextSettings: RuntimeMemorySettings = {
              ...settings,
              ...patch,
              version: settings.version + 1,
            };
            updated = nextSettings;
            applyUserMemorySettings(nextSettings);
          } else {
            const result = await invoke(bridge, "memory.settings.update", {
              workspacePath,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
              ...patch,
            });
            updated = result.settings;
            applyUserMemorySettings(result.settings);
            await loadMemory(bridge, workspacePath);
          }
          setMessage("记忆设置已更新。");
        });
        return updated;
      },
      async loadUserMemorySettings() {
        if (preview && dataRef.current.memory.settings) return dataRef.current.memory.settings;
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return loadUserMemorySettings(bridge);
      },
      async updateUserMemorySettings(expectedVersion, patch) {
        if (preview) {
          const settings = dataRef.current.memory.settings;
          if (!settings || settings.version !== expectedVersion)
            throw new RuntimeInvocationError("CONFLICT", "记忆设置已变化，请重试。", false);
          const next = { ...settings, ...patch, version: settings.version + 1 };
          applyUserMemorySettings(next);
          return next;
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        try {
          const result = await invoke(bridge, "memory.settings.update", {
            expectedVersion,
            idempotencyKey: crypto.randomUUID(),
            ...patch,
          });
          applyUserMemorySettings(result.settings);
          return result.settings;
        } catch (error) {
          if (isMemoryConflict(error)) await loadUserMemorySettings(bridge);
          throw error;
        }
      },
      async setLaunchAtLogin(enabled) {
        await perform("launch-at-login", async (bridge) => {
          const result = await bridge.platform.setLaunchAtLogin(enabled);
          if (!result.ok) throw new Error(result.error.message);
          setData((current) => ({ ...current, launchAtLogin: enabled }));
          setMessage(enabled ? "已开启登录时启动。" : "已关闭登录时启动。");
        });
      },
      async setBackgroundMode(enabled) {
        await perform("background-mode", async (bridge) => {
          const result = await bridge.lifecycle.setBackgroundMode(enabled);
          if (!result.ok) throw new Error(result.error.message);
          setData((current) => ({ ...current, backgroundMode: enabled }));
          setMessage(enabled ? "关闭窗口后 Pico 会继续运行。" : "关闭窗口时 Pico 将退出。");
        });
      },
      async openWorkspace(requestedWorkspacePath) {
        const workspacePath = requestedWorkspacePath ?? dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("open-workspace", async (bridge) => {
          const result = await bridge.platform.openDirectory(workspacePath);
          if (!result.ok) throw new Error(result.error.message);
        });
      },
      async initializeWorkspace(requestedWorkspacePath) {
        const workspacePath = requestedWorkspacePath ?? dataRef.current.workspacePath;
        if (!workspacePath) return;
        await perform("workspace-init", async (bridge) => {
          if (!preview) await invoke(bridge, "workspace.init", { workspacePath });
          setMessage("Pico 项目入口已初始化；已存在的文件保持不变。");
        });
      },
      async runDiagnostics(kind, requestedWorkspacePath) {
        const workspacePath = requestedWorkspacePath ?? dataRef.current.workspacePath;
        if (!workspacePath) return undefined;
        let report: DesktopDiagnosticReport | undefined;
        await perform("diagnostics", async (bridge) => {
          if (preview) {
            report = {
              kind,
              healthy: true,
              checks: [
                {
                  id: "preview",
                  label: "Preview",
                  status: "unavailable",
                  summary: "预览模式不会读取本机状态",
                },
              ],
              output: "Preview 模式不运行本机诊断。",
            };
            return;
          }
          if (kind === "resources") {
            const value = await invoke(bridge, "diagnostics.resources", { workspacePath });
            const entryChecks: RuntimeDiagnosticCheck[] = value.entries
              .filter((entry) => entry.status !== "missing")
              .map((entry, index) => ({
                id: `resource:${entry.kind}:${index}`,
                label: entry.kind,
                status: entry.status === "unsafe" ? "error" : "ok",
                summary: entry.path,
                ...(entry.reason ? { recommendation: entry.reason } : {}),
              }));
            const findingChecks: RuntimeDiagnosticCheck[] = value.findings.map(
              (finding, index) => ({
                id: `finding:${index}`,
                label: "扫描发现",
                status: "warning",
                summary: finding,
              }),
            );
            const pluginChecks: RuntimeDiagnosticCheck[] = (value.pluginDiagnostics ?? [])
              .filter((diagnostic) => diagnostic.severity !== "info")
              .map((diagnostic, index) => ({
                id: `plugin:${diagnostic.pluginId}:${index}`,
                label: `插件 ${diagnostic.pluginId}`,
                status:
                  diagnostic.severity === "error" || diagnostic.compatibility === "blocked"
                    ? "error"
                    : "warning",
                summary: diagnostic.message,
              }));
            const checks = [...entryChecks, ...findingChecks, ...pluginChecks];
            report = {
              kind,
              healthy: checks.every((check) => check.status !== "error"),
              checks,
              output: value.output,
            };
            return;
          }
          const value = await invoke(bridge, "diagnostics.run", { workspacePath });
          report = {
            kind,
            healthy: value.healthy,
            checks: value.checks,
            output: value.output,
          };
        });
        return report;
      },
    }),
    [
      applyUserMemorySettings,
      bootstrap,
      loadConversation,
      loadGlobalProviderConfig,
      loadMemory,
      loadUserMemorySettings,
      loadScopedCapabilities,
      loadWorkspace,
      loadWorkspaceIndex,
      perform,
      preview,
      refreshQueue,
      getPendingSendRepository,
      syncPendingSends,
    ],
  );

  return {
    preview,
    connection,
    data,
    busy,
    message,
    messageKind: feedback?.kind ?? "notice",
    actions,
    executionLearningRevision,
    taskExperienceSupported:
      runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
      runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY),
    memoryLearningVersion: runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
      ? 3
      : 2,
    experienceFeedbackSupported: runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY),
    memoryExtractionDurableSupported: runtimeCapabilitiesRef.current.has(
      "memory-extraction-durable-v1",
    ),
    pendingSends,
    pendingSendBusy,
    sendRecoverySupported: runtimeCapabilitiesRef.current.has(SESSION_SEND_REPLAY_CAPABILITY),
    queueSteerSupported: runtimeCapabilitiesRef.current.has("session-queue-steer-v1"),
  };
}

function createPreviewBridge(): DesktopBridge {
  const success = <T>(value: T): Promise<DesktopResult<T>> => Promise.resolve({ ok: true, value });
  return {
    remoteManagement: {
      snapshot: remotePreviewUnavailable,
      configure: remotePreviewUnavailable,
      start: remotePreviewUnavailable,
      stop: remotePreviewUnavailable,
      offer: remotePreviewUnavailable,
      approve: remotePreviewUnavailable,
      reject: remotePreviewUnavailable,
      revoke: remotePreviewUnavailable,
    },
    commands: {
      catalog: async () => ({ ok: true, value: [] }),
      complete: async () => ({ ok: true, value: [] }),
      execute: async () => ({
        ok: false,
        error: { code: "PREVIEW_ONLY", message: "请在 Pico 桌面端执行命令。", retryable: false },
      }),
    },
    artifacts: {
      open: () => success(undefined),
      openInDefaultApp: () => success(undefined),
      saveAs: () => success(undefined),
    },
    runtime: new Proxy(
      {},
      {
        get: () => () => success({}),
      },
    ) as DesktopBridge["runtime"],
    events: {
      subscribe: () => ({
        ready: success({ subscribed: true, events: [], hasMore: false }),
        dispose: () => undefined,
      }),
    },
    sessionFrames: {
      subscribe: () => ({ dispose: () => undefined }),
    },
    terminalFrames: {
      setFocused: () => undefined,
      clipboard: () => undefined,
      subscribe: () => ({ dispose: () => undefined }),
    },
    onUnavailable: () => () => undefined,
    onRecovered: () => () => undefined,
    platform: {
      chooseWorkspace: () => success(previewData.workspacePath),
      showNotification: () => success(undefined),
      openDirectory: () => success(undefined),
      getLaunchAtLogin: () => success(false),
      setLaunchAtLogin: () => success(undefined),
    },
    lifecycle: {
      getBackgroundMode: () => success(false),
      setBackgroundMode: () => success(undefined),
      quit: () => success(undefined),
    },
    browser: {
      agentExecute: () => success({}),
      acquireViewport: () => success(1),
      setActiveSession: () => success(undefined),
      setViewport: (input) =>
        success({
          sessionId: input.sessionId,
          url: "",
          title: "",
          canGoBack: false,
          canGoForward: false,
          loading: false,
          secure: false,
          hasPage: false,
          visible: input.rect !== null,
          generation: input.generation,
        }),
      navigate: (sessionId, url) =>
        success({
          sessionId,
          url,
          title: url,
          canGoBack: false,
          canGoForward: false,
          loading: false,
          secure: url.startsWith("https://"),
          hasPage: true,
          visible: true,
          generation: 0,
        }),
      back: (sessionId) => success(emptyPreviewBrowserState(sessionId)),
      forward: (sessionId) => success(emptyPreviewBrowserState(sessionId)),
      reload: (sessionId) => success(emptyPreviewBrowserState(sessionId)),
      stop: (sessionId) => success(emptyPreviewBrowserState(sessionId)),
      getState: () => success(null),
      clearPage: (sessionId) => success({ ...emptyPreviewBrowserState(sessionId), visible: true }),
      close: () => success(undefined),
      clearData: () => success(undefined),
      click: (sessionId, selector) =>
        success({ state: emptyPreviewBrowserState(sessionId), selector, tagName: "button" }),
      type: (sessionId, selector) =>
        success({ state: emptyPreviewBrowserState(sessionId), selector, tagName: "input" }),
      onState: () => () => undefined,
    },
  };
}

function emptyPreviewBrowserState(sessionId: string) {
  return {
    sessionId,
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    secure: false,
    hasPage: false,
    visible: false,
    generation: 0,
  } as const;
}

function remotePreviewUnavailable(): Promise<DesktopResult<never>> {
  return Promise.resolve({
    ok: false,
    error: { code: "PREVIEW_ONLY", message: "请在 Pico 桌面端管理手机连接。", retryable: false },
  });
}
