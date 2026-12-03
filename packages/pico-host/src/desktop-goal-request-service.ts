import {
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type JsonValue,
  type RuntimeRequest,
} from "@pico/protocol";
import { errorMessage } from "@pico/core/errors";
import type { LLMProvider } from "@pico/core";
import type { EffectiveModelRuntime } from "./provider/effective-model-runtime.js";
import type { SessionSettings } from "./config/session-settings.js";
import type { Session } from "./session.js";
import type { GoalManager } from "@pico/runtime/goal-manager";
import { buildGoalEvidenceContext, evaluateGoal } from "@pico/runtime/goal-evaluator";
import type {
  PersistedGoalExecutionRef as GoalExecutionRef,
  PersistedGoalState as GoalState,
} from "@pico/core";
import { activatePluginProviderCapabilities } from "./plugins/plugin-provider-activation.js";
import { PluginCapabilityActivationScope } from "./plugins/plugin-capability.js";
import type { PluginRuntimeSnapshotRegistry } from "./plugins/plugin-runtime-snapshot-registry.js";
import { CostTracker } from "./cost-tracker.js";
import { requestContextForProvider } from "./runtime-assembly.js";
import { createProvider } from "./provider/factory.js";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { toJsonValue } from "./desktop-protocol-values.js";

type WorkbarResource = "tasks" | "artifacts" | "trace" | "context" | "goal";

/**
 * goal.get / goal.control 与自动评估只依赖 Session 生命周期回调、当前模型路由与
 * 插件能力激活；续跑准入/恢复由 DesktopGoalContinuationService 负责。
 */
export interface DesktopGoalRequestContext {
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly withGoalSession: <T>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session, manager: GoalManager) => Promise<T>,
  ) => Promise<T>;
  readonly withSessionAdmission: <T>(
    workspacePath: string,
    sessionId: string,
    operation: () => Promise<T>,
  ) => Promise<T>;
  readonly wakeWorkspace: (workspacePath: string) => void;
  readonly getSessionSettings: (
    workspacePath: string,
    session: Session,
  ) => Promise<SessionSettings>;
  readonly loadSessionModelRuntime: (
    workspacePath: string,
    preferredModelRouteId?: string,
  ) => Promise<EffectiveModelRuntime>;
  readonly pluginRuntimeSnapshotRegistry: PluginRuntimeSnapshotRegistry;
  readonly providerFactory: typeof createProvider;
  readonly picoHome: string;
  readonly now: () => number;
  readonly publishWorkbarResource: (
    workspacePath: string,
    sessionId: string,
    resource: WorkbarResource,
    value: { readonly revision?: number; readonly watermark?: number },
  ) => void;
  readonly trackGoalEvaluation: (call: Promise<unknown>) => void;
}

export class DesktopGoalRequestService {
  constructor(private readonly context: DesktopGoalRequestContext) {}

  async getGoal(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(workspacePath, sessionId);
    return this.context.withGoalSession(canonical, sessionId, async (session, manager) => {
      await session.flushPersistence();
      return { goal: toJsonValue(manager.snapshot()) };
    });
  }

  async controlGoal(params: RuntimeRequest<"goal.control">["params"]): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const snapshot = await this.context.withSessionAdmission(canonical, params.sessionId, () =>
      this.context.withGoalSession(canonical, params.sessionId, async (session, manager) => {
        const current = manager.getCurrent();
        if (
          (current?.revision ?? 0) !== params.expectedRevision ||
          (params.action !== "arm" && params.goalId !== current?.id)
        )
          throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "Goal 已变化，请刷新后重试");
        try {
          if (params.action === "arm") {
            manager.create(
              {
                condition: params.condition!,
                awaitingUserTurn: true,
                ...(params.maxIterations === undefined
                  ? {}
                  : { maxIterations: params.maxIterations }),
                ...(params.blockCap === undefined ? {} : { blockCap: params.blockCap }),
                ...(params.tokenBudget === undefined ? {} : { tokenBudget: params.tokenBudget }),
              },
              params.expectedRevision,
            );
          } else {
            const accepted =
              params.action === "pause"
                ? manager.pause(current!.id, "用户暂停了 Goal", params.expectedRevision)
                : params.action === "resume"
                  ? manager.resume(current!.id, params.expectedRevision)
                  : manager.clear(current!.id, params.expectedRevision);
            if (!accepted)
              throw new RuntimeProtocolError(
                RUNTIME_ERROR_CODES.CONFLICT,
                "当前 Goal 状态不支持该操作",
              );
          }
        } catch (error) {
          if (error instanceof RuntimeProtocolError) throw error;
          throw new RuntimeProtocolError(
            current &&
              ![
                "achieved",
                "impossible",
                "stalled",
                "budget_limited",
                "max_iterations",
                "cleared",
              ].includes(current.status)
              ? RUNTIME_ERROR_CODES.CONFLICT
              : RUNTIME_ERROR_CODES.INVALID_PARAMS,
            errorMessage(error),
          );
        }
        await session.flushPersistence();
        return manager.snapshot();
      }),
    );
    if (params.action === "resume") this.context.wakeWorkspace(canonical);
    return { goal: toJsonValue(snapshot) };
  }

  async evaluateGoalForSession(
    workspacePath: string,
    session: Session,
    goal: GoalState,
    execution: GoalExecutionRef,
    signal: AbortSignal,
  ) {
    const slice = await session.runtimeEventStore?.readGoalEvidenceRun(session.id, execution.runId);
    if (!slice)
      return { evaluatorFailed: true, reason: "当前 Run 执行证据不可用，请在最终修改后重新检查" };
    const evidence = buildGoalEvidenceContext(
      {
        goalId: goal.id,
        goalRevision: goal.revision,
        generation: execution.generation,
        sessionId: session.id,
        runId: execution.runId,
        turnId: execution.turnId,
        invocationId: execution.invocationId,
        runStartedEventId: execution.runStartedEventId,
      },
      slice,
    );
    const settings = await this.context.getSessionSettings(workspacePath, session);
    const effective = await this.context.loadSessionModelRuntime(
      workspacePath,
      settings.modelRouteId,
    );
    const active = effective.router.providerConfig(settings.modelRouteId);
    active.config.sessionId = session.id;
    const pluginSnapshot = await this.context.pluginRuntimeSnapshotRegistry.get(workspacePath);
    const activation = new PluginCapabilityActivationScope();
    const ledger = new SqliteRuntimeControlStore({
      storageRoot: resolvePicoPaths(workspacePath, { picoHome: this.context.picoHome }).workspace
        .root,
      now: this.context.now,
    });
    let dispatched = false;
    const cleanup = async () => {
      ledger.close();
      await activation.dispose();
    };
    try {
      signal.throwIfAborted();
      const raw = activatePluginProviderCapabilities(
        pluginSnapshot,
        this.context.pluginRuntimeSnapshotRegistry.capabilityRegistry,
        this.context.providerFactory(active.provider, active.config),
        activation,
      );
      const tracker = new CostTracker(
        raw,
        { provider: active.provider, model: active.config.model, baseUrl: active.config.baseURL },
        undefined,
        {
          ledger,
          recordRuntimeEvents: false,
          contextFacts: requestContextForProvider(active.provider, active.config),
          context: {
            purpose: "goal_evaluation",
            sessionId: session.id,
            conversationId: session.conversationId,
            goalId: goal.id,
            runId: execution.runId,
            turnId: execution.turnId,
            workspacePath,
          },
          onAccountingChanged: (_record, revision) =>
            this.context.publishWorkbarResource(workspacePath, session.id, "trace", { revision }),
        },
      );
      const provider: LLMProvider = {
        generate: (input, tools, options) => {
          dispatched = true;
          const physical = tracker.generate(input, tools, options);
          const tracked = physical.finally(cleanup);
          this.context.trackGoalEvaluation(tracked);
          return tracked;
        },
      };
      return await evaluateGoal(provider, goal.condition, { signal, evidence });
    } finally {
      if (!dispatched) await cleanup();
    }
  }
}
