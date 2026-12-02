import {
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type JsonValue,
  type RuntimeUserDefaults,
} from "@pico/protocol";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteAgentGraphControlStore } from "@pico/storage/sqlite/agent-graph-control-store";
import { PlanCoordinator } from "@pico/runtime/plan-coordinator";
import type { Session } from "./session.js";
import {
  migrateSessionModelRoute,
  sessionReasoningCandidates,
  setSessionCollaborationMode,
  setSessionOrchestrationMode,
  setSessionPermissionMode,
  setSessionThinkingEffort,
  type SessionSettings,
} from "./config/session-settings.js";
import type { ModelRoute, ModelRouter } from "./provider/model-router.js";

/**
 * Narrow dependencies of the Session settings domain. Settings mutations own
 * their validation and durable writes; trust, session leasing, model runtime
 * discovery and notification publication stay with the host composition.
 */
export interface DesktopSessionSettingsContext {
  readonly picoHome: string;
  readonly now: () => number;
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly requireIdleTrustedSession: (
    workspacePath: string,
    sessionId: string,
    operation: string,
  ) => Promise<string>;
  readonly withSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly withPinnedSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly getSessionSettings: (
    workspacePath: string,
    session: Session,
    options?: { readonly persist?: boolean },
  ) => Promise<SessionSettings>;
  readonly getSessionModelRouter: (
    workspacePath: string,
    preferredModelRouteId?: string,
  ) => Promise<ModelRouter>;
  readonly revokeWindowsTaskNetwork: (sessionId: string) => Promise<void>;
  readonly invalidateCapabilitySession: (sessionId: string, reason: string) => void;
  readonly revokeSessionGrants: (sessionId: string, workspacePath: string) => Promise<void>;
  readonly publishSettingsUpdated: (
    workspacePath: string,
    sessionId: string,
    settings: JsonValue,
  ) => void;
}

export class DesktopSessionSettingsService {
  constructor(private readonly context: DesktopSessionSettingsContext) {}

  async getRuntimeSessionSettings(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(workspacePath, sessionId);
    return this.context.withPinnedSession(canonical, sessionId, async (session) => {
      const settings = await this.context.getSessionSettings(canonical, session, {
        persist: false,
      });
      const router = await this.context.getSessionModelRouter(canonical, settings.modelRouteId);
      return { settings: runtimeSessionSettings(settings, router) };
    });
  }

  async updateRuntimeSessionSettings(params: {
    readonly workspacePath: string;
    readonly sessionId: string;
    readonly modelRouteId?: string;
    readonly collaborationMode?: string;
    readonly orchestrationMode?: string;
    readonly permissionMode?: string;
    readonly thinkingEffort?: string;
  }): Promise<JsonValue> {
    validateRequestedSessionSettings(params);
    const requestedCollaborationMode = params.collaborationMode;
    const requestedPermissionMode = params.permissionMode;
    const requestedOrchestrationMode = params.orchestrationMode;

    const canonical = await this.context.requireIdleTrustedSession(
      params.workspacePath,
      params.sessionId,
      "修改会话设置",
    );
    const settings = await this.context.withSession(
      canonical,
      params.sessionId,
      async (session) => {
        const current = await this.context.getSessionSettings(canonical, session);
        if (
          (requestedCollaborationMode ?? current.collaborationMode) === "research" &&
          (requestedOrchestrationMode ?? current.orchestrationMode) !== "default"
        ) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "研究模式只支持只读线性研究，请先关闭 Graph/Swarm。",
          );
        }
        const permissionModeChanging =
          requestedPermissionMode !== undefined &&
          requestedPermissionMode !== current.permissionMode;
        // A new authority epoch must not inherit process-local approvals from an
        // earlier one. In particular, a network grant from before Full Access
        // must not reappear when the durable boundary becomes managed again.
        const revokeSessionGrants =
          (permissionModeChanging &&
            (current.permissionMode === "full-access" ||
              requestedPermissionMode === "full-access" ||
              (current.permissionMode === "auto" && requestedPermissionMode === "ask"))) ||
          (requestedCollaborationMode !== undefined &&
            requestedCollaborationMode !== current.collaborationMode &&
            requestedCollaborationMode !== "agent");
        const orchestrationModeChanging =
          requestedOrchestrationMode !== undefined &&
          requestedOrchestrationMode !== current.orchestrationMode &&
          current.orchestrationMode !== "default";
        if (permissionModeChanging || orchestrationModeChanging) {
          const graphStore = new SqliteAgentGraphControlStore({
            storageRoot: resolvePicoPaths(canonical, { picoHome: this.context.picoHome }).workspace
              .root,
            now: this.context.now,
          });
          try {
            const openGraph = graphStore.getOpenRootEpoch(params.sessionId);
            if (permissionModeChanging) {
              const hasOperatorAuthority = graphStore
                .listGraphs()
                .some((graph) =>
                  graphStore
                    .listOperatorProvisions(graph.graphId)
                    .some(
                      (provision) =>
                        provision.state !== "stopped" &&
                        (graph.rootSessionId === params.sessionId ||
                          provision.childSessionId === params.sessionId),
                    ),
                );
              if (openGraph || hasOperatorAuthority) {
                throw new RuntimeProtocolError(
                  RUNTIME_ERROR_CODES.CONFLICT,
                  "当前 Graph 周期或 Operator 权限仍未结束，请先结束 Graph 调度后再切换权限模式",
                );
              }
            }
            if (orchestrationModeChanging && openGraph) {
              throw new RuntimeProtocolError(
                RUNTIME_ERROR_CODES.CONFLICT,
                "当前 Graph 周期仍未结束，请先让根 Agent 完成调度后再切换为线性模式",
              );
            }
          } finally {
            graphStore.close();
          }
        }
        if (
          requestedCollaborationMode !== undefined &&
          requestedCollaborationMode !== "plan" &&
          current.collaborationMode === "plan" &&
          session.runtimeEventStore
        ) {
          const projection = await new PlanCoordinator(session.runtimeEventStore, {
            sessionId: params.sessionId,
            invocationId: "desktop:settings",
            runId: "desktop:settings",
            turnId: "desktop:settings",
          }).project();
          if (projection.pendingProposal) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.CONFLICT,
              "当前计划仍待审批，请先确认“拒绝并退出”以记录放弃事实",
            );
          }
        }
        const router = await this.context.getSessionModelRouter(
          canonical,
          params.modelRouteId ?? current.modelRouteId,
        );
        const selectedRoute = resolveRequestedModelRoute(router, params.modelRouteId);
        if (params.thinkingEffort !== undefined) {
          validateRequestedThinkingEffort(
            selectedRoute ?? resolveCurrentModelRoute(router, current),
            params.thinkingEffort,
          );
        }

        if (revokeSessionGrants) await this.context.revokeWindowsTaskNetwork(params.sessionId);

        if (selectedRoute) migrateSessionModelRoute(current, selectedRoute);
        if (requestedCollaborationMode) {
          const result = setSessionCollaborationMode(current, requestedCollaborationMode);
          if (!result.ok) throw invalidSessionSetting(result.message);
        }
        if (requestedOrchestrationMode) {
          const result = setSessionOrchestrationMode(
            current,
            requestedOrchestrationMode as "default" | "graph" | "swarm",
          );
          if (!result.ok) throw invalidSessionSetting(result.message);
        }
        if (requestedPermissionMode) {
          const result = setSessionPermissionMode(current, requestedPermissionMode);
          if (!result.ok) throw invalidSessionSetting(result.message);
        }
        if (params.thinkingEffort !== undefined) {
          const result = setSessionThinkingEffort(current, params.thinkingEffort, router);
          if (!result.ok) throw invalidSessionSetting(result.message);
        }
        await session.flushPersistence();
        if (revokeSessionGrants) {
          await this.context.revokeSessionGrants(params.sessionId, canonical);
        }
        return runtimeSessionSettings(current, router);
      },
    );
    if (requestedPermissionMode || requestedCollaborationMode) {
      this.context.invalidateCapabilitySession(params.sessionId, "任务权限模式已变化");
    }
    this.context.publishSettingsUpdated(canonical, params.sessionId, settings);
    return { settings };
  }
}

export function runtimeSessionSettings(settings: SessionSettings, router: ModelRouter): JsonValue {
  if (!settings.modelRouteId) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.CONFLICT,
      "Durable Session settings are missing modelRouteId",
    );
  }
  return {
    sessionId: settings.sessionId,
    provider: settings.provider,
    model: settings.model,
    modelRouteId: settings.modelRouteId,
    collaborationMode: settings.collaborationMode,
    orchestrationMode: settings.orchestrationMode,
    permissionMode: settings.permissionMode,
    thinkingEffort: settings.thinkingEffort,
    thinkingEffortExplicit: settings.thinkingEffortExplicit,
    reasoningLevels: [...sessionReasoningCandidates(settings, router)],
    ...(settings.additionalDirectories.length > 0
      ? { additionalDirectories: settings.additionalDirectories }
      : {}),
  };
}

export function resolveRequestedModelRoute(
  router: ModelRouter,
  modelRouteId: string | undefined,
): ModelRoute | undefined {
  if (modelRouteId === undefined) return undefined;
  const normalized = modelRouteId.trim();
  const route = router.routes.find((candidate) => candidate.id === normalized);
  if (!route) {
    const available = router.routes.map((candidate) => candidate.id).join(", ") || "none";
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.INVALID_PARAMS,
      `模型路由 ${normalized || "(empty)"} 不可用。可用模型: ${available}。`,
    );
  }
  if (!route.baseURL.trim()) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.INVALID_PARAMS,
      `模型路由 ${route.id} 缺少 baseURL`,
    );
  }
  return route;
}

export function validateRequestedThinkingEffort(route: ModelRoute, thinkingEffort: string): void {
  const normalized = thinkingEffort.trim().toLowerCase();
  if (!route.capabilities.reasoningProfile.levels.includes(normalized)) {
    const levels = route.capabilities.reasoningProfile.levels.join(", ") || "none";
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.INVALID_PARAMS,
      `模型路由 ${route.id} 不支持 thinking=${normalized || "(empty)"}；可选档位: ${levels}`,
    );
  }
}

export function validateRequestedSessionSettings(params: {
  readonly modelRouteId?: string;
  readonly collaborationMode?: string;
  readonly orchestrationMode?: string;
  readonly permissionMode?: string;
  readonly thinkingEffort?: string;
}): asserts params is RuntimeUserDefaults {
  if (
    params.modelRouteId === undefined &&
    params.collaborationMode === undefined &&
    params.orchestrationMode === undefined &&
    params.permissionMode === undefined &&
    params.thinkingEffort === undefined
  ) {
    throw invalidSessionSetting("session.settings.update 至少需要一个设置字段");
  }
  if (
    params.collaborationMode !== undefined &&
    params.collaborationMode !== "agent" &&
    params.collaborationMode !== "plan" &&
    params.collaborationMode !== "research"
  ) {
    throw invalidSessionSetting("collaborationMode 必须是 agent、plan 或 research");
  }
  if (
    params.orchestrationMode !== undefined &&
    params.orchestrationMode !== "default" &&
    params.orchestrationMode !== "graph" &&
    params.orchestrationMode !== "swarm"
  ) {
    throw invalidSessionSetting("orchestrationMode 必须是 default、graph 或 swarm");
  }
  if (
    params.permissionMode !== undefined &&
    params.permissionMode !== "ask" &&
    params.permissionMode !== "auto" &&
    params.permissionMode !== "full-access"
  ) {
    throw invalidSessionSetting("permissionMode 必须是 ask、auto 或 full-access");
  }
}

function resolveCurrentModelRoute(router: ModelRouter, settings: SessionSettings): ModelRoute {
  const route = router.routes.find((candidate) => candidate.id === settings.modelRouteId);
  if (route) return route;
  throw new RuntimeProtocolError(
    RUNTIME_ERROR_CODES.CONFLICT,
    `当前模型路由 ${settings.modelRouteId ?? "(missing)"} 已不可用，请先选择有效模型`,
  );
}

function invalidSessionSetting(message: string): RuntimeProtocolError {
  return new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, message);
}
