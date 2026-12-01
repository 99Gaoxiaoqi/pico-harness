import { useCallback, useRef } from "react";
import type { MutableRefObject } from "react";
import { isTerminalRunStatus } from "@pico/protocol";
import type { TranscriptReplicaView } from "@pico/transcript-replica";
import { isRecord } from "@pico/core/json";
import type { DesktopBridge } from "../preload/contract.js";
import { ConversationLoadTracker } from "./conversation-load-tracker.js";
import { mergeHydratedConversationItems } from "./conversation/items.js";
import {
  approvalFromPlanControlSnapshot,
  conversationItemsFromReplica,
  parseConversation,
  parseGoalItem,
  ResolvedInteractionCache,
  overlayRuntimeItem,
} from "./conversation/runtime-projection.js";
import { emptyData, type AppData } from "./model.js";
import { clearProviderRetry, providerRetryKey } from "./provider-retry.js";
import { SHARED_CONFIG_CAPABILITY } from "./runtime-capabilities.js";
import { friendlyErrorMessage } from "./runtime-errors.js";
import { invoke, optionalEntry, optionalInvoke } from "./runtime-request.js";
import type { RuntimePorts } from "./runtime-ports.js";
import {
  parseCatalogAgents,
  parseCatalogSkills,
  parseModelRoutes,
} from "./runtime-projections/configuration.js";
import { TerminalInteractions } from "./runtime-projections/terminal-interactions.js";
import {
  booleanValue,
  numberValue,
  recordArray,
  stringValue,
} from "./runtime-projections/projection-values.js";
import {
  compareSessions,
  mergeRunViews,
  parseChanges,
  parseRuns,
  parseSessionContext,
  parseSessionDetail,
  parseSessionSettings,
  parseSessions,
  parseWorkspaceCapabilities,
  parseWorkspaceList,
  parseWorkspaceMode,
} from "./runtime-projections/workspace.js";
import {
  DesktopSessionContinuity,
  type DesktopSessionContinuityTransport,
} from "./session-continuity.js";
import { parseUsage } from "./usage/runtime-projection.js";
import {
  TEMPORARY_WORKSPACE_LABEL,
  replaceWorkspaceItems,
  workspaceName,
  workspaceSessionKey,
} from "./workspace-session.js";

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

type UsageRefreshEntry = { stamp: string; timer?: ReturnType<typeof setTimeout> };

export interface SessionCatalogPorts extends RuntimePorts {
  readonly getBridge: () => DesktopBridge | undefined;
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly terminalInteractions: MutableRefObject<TerminalInteractions>;
  readonly resolvedInteractions: MutableRefObject<ResolvedInteractionCache>;
  readonly usageRefreshRef: MutableRefObject<Map<string, UsageRefreshEntry>>;
  readonly usageLoadTracker: MutableRefObject<ConversationLoadTracker>;
  readonly workspaceIndexLoadGenerationRef: MutableRefObject<number>;
  readonly workspaceLoadGenerationRef: MutableRefObject<number>;
  readonly workspaceLoadIntentRef: MutableRefObject<string | undefined>;
  readonly conversationLoadTracker: MutableRefObject<ConversationLoadTracker>;
}

export interface SessionCatalog {
  loadWorkspaceIndex(
    bridge: DesktopBridge,
    reset?: boolean,
  ): Promise<readonly AppData["workspaces"][number][]>;
  loadWorkspace(bridge: DesktopBridge, workspacePath: string): Promise<void>;
  loadConversation(bridge: DesktopBridge, workspacePath: string, sessionId: string): Promise<void>;
  /** Ends the replica controller when the workspace subscription tears down. */
  disposeDesktopContinuity(): void;
}

/**
 * Owns workspace/session/run loading and the replica view projection. Every
 * loader drops stale responses through its own generation guard; callers pass
 * only transport and the shared mutable caches.
 */
export function useSessionCatalog(ports: SessionCatalogPorts): SessionCatalog {
  const {
    preview,
    dataRef,
    setData,
    notify,
    getBridge,
    runtimeCapabilitiesRef,
    terminalInteractions,
    resolvedInteractions,
    usageRefreshRef,
    usageLoadTracker,
    workspaceIndexLoadGenerationRef,
    workspaceLoadGenerationRef,
    workspaceLoadIntentRef,
    conversationLoadTracker,
  } = ports;
  const desktopContinuityRef = useRef<DesktopSessionContinuity | undefined>(undefined);
  const desktopContinuityBridgeRef = useRef<DesktopBridge | undefined>(undefined);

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
        clearTimeout(previous?.timer);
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
    [getBridge, resolvedInteractions, setData, usageLoadTracker, usageRefreshRef],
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
        onError: (error) => notify(friendlyErrorMessage(error), "error"),
      });
      desktopContinuityBridgeRef.current = bridge;
      desktopContinuityRef.current = continuity;
      return continuity;
    },
    [applyReplicaView, notify, setData],
  );

  const disposeDesktopContinuity = useCallback(() => {
    desktopContinuityRef.current?.dispose();
    desktopContinuityRef.current = undefined;
    desktopContinuityBridgeRef.current = undefined;
  }, []);

  const loadWorkspaceIndex = useCallback(
    async (bridge: DesktopBridge, reset = false) => {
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
                } satisfies AppData["workspaces"][number],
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
    [runtimeCapabilitiesRef, setData, terminalInteractions, workspaceIndexLoadGenerationRef],
  );

  const loadWorkspace = useCallback(
    async (bridge: DesktopBridge, workspacePath: string) => {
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
        const selectedWorkspace: AppData["workspaces"][number] = {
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
    },
    [
      dataRef,
      terminalInteractions,
      workspaceIndexLoadGenerationRef,
      workspaceLoadGenerationRef,
      workspaceLoadIntentRef,
      setData,
    ],
  );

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
      let conversation = {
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
    [
      conversationLoadTracker,
      dataRef,
      ensureDesktopContinuity,
      preview,
      resolvedInteractions,
      setData,
      usageLoadTracker,
    ],
  );

  return {
    loadWorkspaceIndex,
    loadWorkspace,
    loadConversation,
    disposeDesktopContinuity,
  };
}
