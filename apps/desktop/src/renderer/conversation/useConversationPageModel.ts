import { useMemo, useState, useCallback } from "react";
import { useLocation, useParams } from "react-router-dom";
import { isRecord } from "@pico/core/json";
import type { RuntimeUserDefaults } from "@pico/protocol";
import type {
  ApprovalView,
  ConversationView,
  ModelRouteView,
  PromptView,
  ProviderView,
  RunView,
  SessionView,
  WorkspaceView,
} from "../model.js";
import type { PendingSendEntry } from "../pending-send.js";
import type { ProviderRetryNotice } from "../provider-retry.js";
import type { RuntimeStore } from "../runtime.js";
import { parseModelRoutes } from "../runtime-projections/configuration.js";
import { providerRetryKey } from "../provider-retry.js";
import { isTerminalRun } from "../view-format.js";
import {
  workspaceDisplayName,
  workspaceName,
  workspacePathFromSearch,
  workspaceSessionKey,
  type WorkspaceSessionRef,
} from "../workspace-session.js";
import { subagentParent } from "./subagent-navigation.js";
import type { ConversationItemView } from "./types.js";
import {
  buildConversationItems,
  pendingToolApprovalView,
  readPersistedToolApproval,
  selectPendingApproval,
} from "./conversation-page-view.js";

export interface ConversationParentRef {
  readonly sessionId: string;
  readonly workspacePath: string;
}

export interface ConversationChildParent extends ConversationParentRef {
  readonly name: string | undefined;
}

export interface ConversationPageModel {
  readonly sessionId: string | undefined;
  readonly graphParentId: string | null;
  readonly workspacePath: string;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly conversationKey: string | undefined;
  readonly draftKey: string;
  readonly researchSourceKey: string;
  readonly childParent: ConversationChildParent | undefined;
  readonly parentRef: ConversationParentRef | undefined;
  readonly parentTitle: string | undefined;
  readonly pendingSend: PendingSendEntry | undefined;
  readonly pendingResearchSend: PendingSendEntry | undefined;
  readonly session: SessionView | undefined;
  readonly workspace: WorkspaceView | undefined;
  readonly projectWorkspaceOptions: readonly WorkspaceView[];
  readonly workspaceLabel: string;
  readonly projectLabel: string;
  readonly conversation: ConversationView | undefined;
  readonly sessionRuns: readonly RunView[];
  readonly activeRun: RunView | undefined;
  readonly retryNotice: ProviderRetryNotice | undefined;
  readonly composerStatus: "idle" | "running" | "paused" | "pause_requested";
  readonly newTaskModelRoutes: readonly ModelRouteView[];
  readonly newTaskSettings: RuntimeUserDefaults;
  readonly updateNewTaskSettings: (patch: RuntimeUserDefaults) => void;
  readonly rememberNewTaskSettings: (key: string) => void;
  readonly researchActive: boolean;
  readonly composerModelRouteId: string | undefined;
  readonly composerProvider: ProviderView | undefined;
  readonly composerModel: string;
  readonly composerCapabilities: unknown;
  readonly newTaskReasoningLevels: readonly string[];
  readonly usingOpenCodeFree: boolean;
  readonly runIds: ReadonlySet<string>;
  readonly persistedPendingApproval:
    | Extract<ConversationItemView, { readonly kind: "approval" }>
    | undefined;
  readonly pendingApproval: ApprovalView | undefined;
  readonly pendingPrompt: PromptView | undefined;
  readonly legacyStorageBlocked: boolean;
  readonly legacyStoragePath: string | undefined;
  readonly workspaceReady: boolean;
  readonly composerReady: boolean;
  readonly items: readonly ConversationItemView[];
  readonly busy: string | undefined;
}

/**
 * Route-scoped conversation projection: session/workspace lookup, the live+persisted
 * transcript merge, approval/prompt recovery, and new-task model defaults. DOM, workbar,
 * draft and submission state stay in their own hooks so this layer remains data-only.
 */
export function useConversationPageModel(runtime: RuntimeStore): ConversationPageModel {
  const { sessionId } = useParams();
  const location = useLocation();
  const { data, busy } = runtime;
  const graphParentId = new URLSearchParams(location.search).get("graphParent");
  const workspacePath = workspacePathFromSearch(location.search) ?? "";
  const sessionRef = useMemo<WorkspaceSessionRef | undefined>(
    () => (sessionId && workspacePath ? { workspacePath, sessionId } : undefined),
    [sessionId, workspacePath],
  );
  const conversationKey = sessionRef ? workspaceSessionKey(sessionRef) : undefined;
  const childParent = sessionRef
    ? subagentParent(location.search, sessionRef, data.conversations)
    : undefined;
  const parentRef =
    childParent ?? (graphParentId ? { workspacePath, sessionId: graphParentId } : undefined);
  const parentTitle = parentRef
    ? (data.sessions.find(
        (candidate) =>
          candidate.id === parentRef.sessionId &&
          candidate.workspacePath === parentRef.workspacePath,
      )?.title ?? "父任务")
    : undefined;
  const draftKey = conversationKey ?? `new:${workspacePath || "unbound"}`;
  const researchSourceKey = `research-implement:${conversationKey ?? workspacePath}`;
  const pendingSend = runtime.pendingSends?.find(
    (entry) => entry.scope.picoHome === data.picoHome && entry.scope.sourceKey === draftKey,
  );
  const pendingResearchSend = runtime.pendingSends?.find(
    (entry) =>
      entry.scope.picoHome === data.picoHome && entry.scope.sourceKey === researchSourceKey,
  );

  const session =
    data.sessions.find((item) => item.workspacePath === workspacePath && item.id === sessionId) ??
    (conversationKey ? data.conversations[conversationKey]?.session : undefined);
  const workspace = data.workspaces.find((candidate) => candidate.path === workspacePath);
  const projectWorkspaceOptions = data.workspaces.filter(
    (candidate) => candidate.temporary !== true,
  );
  const workspaceLabel = workspaceDisplayName(workspacePath, workspace);
  const projectLabel = workspace?.projectName ?? session?.projectName ?? workspaceLabel;
  const conversation = conversationKey ? data.conversations[conversationKey] : undefined;
  const sessionRuns = data.runs.filter(
    (run) => run.workspacePath === workspacePath && run.sessionId === sessionId,
  );
  const activeRun = sessionRuns.find((run) => !isTerminalRun(run.status));
  const retryState = activeRun
    ? data.providerRetries[providerRetryKey(workspacePath, activeRun.id)]
    : undefined;
  const retryNotice = retryState?.notice?.sessionId === sessionId ? retryState?.notice : undefined;
  const composerStatus = activeRun
    ? activeRun.status === "paused" || activeRun.status === "pause_requested"
      ? activeRun.status
      : "running"
    : "idle";

  const [newTaskSettingOverrides, setNewTaskSettingOverrides] = useState<
    Readonly<Record<string, RuntimeUserDefaults>>
  >({});
  const newTaskModelRoutes = useMemo(() => {
    if (workspacePath && data.modelRoutes.length) return data.modelRoutes;
    const globalRoutes = parseModelRoutes({
      providers: data.providerConfig.providers.filter((provider) => provider.origin === "user"),
    });
    return globalRoutes.length ? globalRoutes : data.modelRoutes;
  }, [workspacePath, data.modelRoutes, data.providerConfig.providers]);
  const newTaskSettings = useMemo<RuntimeUserDefaults>(() => {
    const defaults = data.providerConfig.userDefaults;
    const modelRouteId =
      defaults.modelRouteId ?? data.providerConfig.defaultModelRouteId ?? newTaskModelRoutes[0]?.id;
    return {
      ...(modelRouteId ? { modelRouteId } : {}),
      collaborationMode: defaults.collaborationMode ?? "agent",
      orchestrationMode: defaults.orchestrationMode ?? "default",
      permissionMode: defaults.permissionMode ?? "ask",
      // Inherited reasoning preferences are coordinated by the Host against the selected
      // route. Sending them as an explicit override would bypass that reconciliation.
      ...newTaskSettingOverrides[workspacePath || "unbound"],
    };
  }, [
    newTaskModelRoutes,
    data.providerConfig.defaultModelRouteId,
    data.providerConfig.userDefaults,
    newTaskSettingOverrides,
    workspacePath,
  ]);
  const updateNewTaskSettings = useCallback(
    (patch: RuntimeUserDefaults) => {
      setNewTaskSettingOverrides((current) => {
        const key = workspacePath || "unbound";
        const next = { ...current[key], ...patch };
        // A model change returns reasoning to the Host's model-specific default.
        if (patch.modelRouteId !== undefined || patch.thinkingEffort === "") {
          delete next.thinkingEffort;
        }
        return { ...current, [key]: next };
      });
    },
    [workspacePath],
  );
  const rememberNewTaskSettings = useCallback(
    (key: string) => {
      setNewTaskSettingOverrides((current) => ({ ...current, [key]: newTaskSettings }));
    },
    [newTaskSettings],
  );

  const researchActive =
    (sessionId ? conversation?.settings?.collaborationMode : newTaskSettings.collaborationMode) ===
    "research";
  const composerModelRouteId = conversation?.settings?.modelRouteId ?? newTaskSettings.modelRouteId;
  const composerProvider = data.providerConfig.providers.find((provider) =>
    composerModelRouteId?.startsWith(`${provider.id}/`),
  );
  const composerModel =
    composerProvider && composerModelRouteId
      ? composerModelRouteId.slice(composerProvider.id.length + 1)
      : "";
  const composerCapabilities = composerProvider?.resolvedModelCapabilities?.[composerModel];
  const newTaskReasoningLevels =
    isRecord(composerCapabilities) && Array.isArray(composerCapabilities.reasoningLevels)
      ? composerCapabilities.reasoningLevels.filter(
          (level): level is string => typeof level === "string",
        )
      : [];
  const usingOpenCodeFree =
    composerProvider?.auth === "none" &&
    composerProvider.baseURL.replace(/\/+$/u, "") === "https://opencode.ai/zen/v1";

  const runIds = useMemo(() => new Set(sessionRuns.map((run) => run.id)), [sessionRuns]);
  const persistedPendingApproval = readPersistedToolApproval(conversation, activeRun);
  const persistedApprovalView = pendingToolApprovalView(
    persistedPendingApproval,
    activeRun,
    sessionId,
  );
  const pendingApproval = selectPendingApproval({
    approvals: data.approvals,
    runIds,
    persistedApprovalView,
    activeRun,
    sessionId,
  });
  const pendingPrompt = data.prompts.filter((item) => runIds.has(item.runId)).at(-1);
  const legacyStorageBlocked = Boolean(
    workspacePath &&
    runtime.message?.startsWith("Legacy session-centric (JSONL) workspace storage exists:") &&
    runtime.message.includes(`/workspaces/${workspaceName(workspacePath)}-`),
  );
  const legacyStoragePath = legacyStorageBlocked
    ? runtime.message?.match(/exists: (.+?); the SQLite storage era/u)?.[1]
    : undefined;
  const workspaceReady = Boolean(
    workspacePath && data.workspacePath === workspacePath && data.trusted && !legacyStorageBlocked,
  );
  const composerReady = workspaceReady || (!sessionId && !workspacePath);

  const items = useMemo(
    () =>
      buildConversationItems({
        conversation,
        activeRun,
        timeline: data.timeline,
        approvals: data.approvals,
        prompts: data.prompts,
        sessionRuns,
        pendingProviderCallId: pendingApproval?.providerCallId,
      }),
    [
      activeRun,
      data.approvals,
      pendingApproval?.providerCallId,
      conversation,
      data.prompts,
      data.timeline,
      sessionRuns,
    ],
  );

  return {
    sessionId,
    graphParentId,
    workspacePath,
    sessionRef,
    conversationKey,
    draftKey,
    researchSourceKey,
    childParent,
    parentRef,
    parentTitle,
    pendingSend,
    pendingResearchSend,
    session,
    workspace,
    projectWorkspaceOptions,
    workspaceLabel,
    projectLabel,
    conversation,
    sessionRuns,
    activeRun,
    retryNotice,
    composerStatus,
    newTaskModelRoutes,
    newTaskSettings,
    updateNewTaskSettings,
    rememberNewTaskSettings,
    researchActive,
    composerModelRouteId,
    composerProvider,
    composerModel,
    composerCapabilities,
    newTaskReasoningLevels,
    usingOpenCodeFree,
    runIds,
    persistedPendingApproval,
    pendingApproval,
    pendingPrompt,
    legacyStorageBlocked,
    legacyStoragePath,
    workspaceReady,
    composerReady,
    items,
    busy,
  };
}
