import { errorMessage } from "@pico/core/errors";
import type {
  PersistedGoalContinuationIntent as GoalContinuationIntent,
  PersistedGoalState as GoalState,
} from "@pico/core";
import { PlanCoordinator } from "@pico/runtime/plan-coordinator";
import type { GoalManager } from "@pico/runtime/goal-manager";
import type { JsonObject, JsonValue } from "@pico/protocol";
import type { DesktopConversationStateStoreLike } from "./desktop-conversation-state.js";
import type { SessionAdmissionScheduler } from "./desktop-session-admission.js";
import type { GoalAdmissionResult, GoalRunCompletion } from "./goal-continuation-coordinator.js";
import { isJsonRecord, requireJsonRecord } from "./index.js";
import { logger } from "./logger.js";
import { RuntimeRun } from "./product-runtime-run.js";
import type { Session } from "./session.js";
import { WorkspaceRunBusyError } from "./workspace-task-runtime.js";
import type { WorkspaceRuntimeService } from "./workspace-runtime-service.js";

type WorkbarResource = "tasks" | "artifacts" | "trace" | "context" | "goal";

export interface DesktopGoalContinuationContext {
  readonly isOpen: () => boolean;
  readonly sessionAdmission: SessionAdmissionScheduler;
  readonly conversationStateStore: DesktopConversationStateStoreLike;
  readonly isTrusted: (workspacePath: string) => Promise<boolean>;
  readonly findActiveWorkspaceRun: (workspacePath: string) => Promise<JsonObject | undefined>;
  readonly withPinnedSession: <T>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<T>,
  ) => Promise<T>;
  readonly observe: (workspacePath: string, sessionId: string, manager: GoalManager) => void;
  readonly getSessionSettings: (
    workspacePath: string,
    session: Session,
  ) => Promise<{ readonly orchestrationMode?: string }>;
  readonly runtimeService: Pick<WorkspaceRuntimeService, "startForegroundRun">;
  readonly publishWorkbarResource: (
    workspacePath: string,
    sessionId: string,
    resource: WorkbarResource,
    value: { readonly revision?: number; readonly watermark?: number },
  ) => void;
  readonly publishTranscriptUpdate: (
    workspacePath: string,
    sessionId: string,
    mode: "reload" | "truncate",
  ) => void;
  /** 与 service 的 transcript 持久化串行队列合流，保证终态条目顺序稳定。 */
  readonly enqueueTranscript: (workspacePath: string, operation: () => Promise<void>) => void;
  readonly listWorkspaces: () => Promise<readonly string[]>;
  readonly listSessions: (workspacePath: string) => Promise<JsonValue>;
  readonly recover: (workspacePath: string, sessionId: string) => Promise<void>;
}

/** Goal 续跑的准入、恢复与终态登记；调度状态由 GoalContinuationCoordinator 持有。 */
export class DesktopGoalContinuationService {
  constructor(private readonly context: DesktopGoalContinuationContext) {}

  async withGoalSession<T>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session, manager: GoalManager) => Promise<T>,
  ): Promise<T> {
    return this.context.withPinnedSession(workspacePath, sessionId, async (session) => {
      const manager = session.getGoalManager();
      this.context.observe(workspacePath, sessionId, manager);
      return operation(session, manager);
    });
  }

  publishChanged(workspacePath: string, sessionId: string, goal: GoalState | null): void {
    this.context.publishWorkbarResource(workspacePath, sessionId, "goal", {
      revision: goal?.revision ?? 0,
    });
    if (!goal || ["active", "waiting", "paused"].includes(goal.status)) return;
    const terminal = structuredClone(goal);
    this.context.enqueueTranscript(workspacePath, async () => {
      await this.context.withPinnedSession(workspacePath, sessionId, async (session) => {
        const eventId = `goal-terminal:${terminal.id}:${terminal.revision}`;
        await session.recordTranscriptEvent(
          {
            eventId,
            entryId: eventId,
            sequence: 1,
            createdAt: terminal.lastEvaluation?.at ?? terminal.achievedAt ?? terminal.createdAt,
            type: "entry.appended",
            entry: {
              kind: "goal",
              title: terminal.condition,
              state: terminal.status,
              ...(terminal.lastReason ? { detail: terminal.lastReason } : {}),
              data: {
                goalId: terminal.id,
                goalRevision: terminal.revision,
                iterations: terminal.iterations,
                maxIterations: terminal.maxIterations,
                tokensUsed: Math.max(0, terminal.tokensNow - terminal.tokensAtStart),
                ...(terminal.tokenBudget === undefined
                  ? {}
                  : { tokenBudget: terminal.tokenBudget }),
              },
            },
          },
          { eventId },
        );
      });
      this.context.publishTranscriptUpdate(workspacePath, sessionId, "reload");
    });
  }

  async reconcile(): Promise<void> {
    for (const workspacePath of await this.context.listWorkspaces()) {
      if (!this.context.isOpen()) return;
      const listed = requireJsonRecord(
        await this.context.listSessions(workspacePath),
        "session.list",
      );
      const sessions = Array.isArray(listed["sessions"])
        ? listed["sessions"].filter(isJsonRecord)
        : [];
      for (const session of sessions) {
        if (typeof session["sessionId"] !== "string") continue;
        try {
          await this.context.recover(workspacePath, session["sessionId"]);
        } catch (error) {
          logger.warn(
            { workspacePath, sessionId: session["sessionId"], error: String(error) },
            "[Goal] 恢复失败",
          );
        }
      }
    }
  }

  async admit(
    workspacePath: string,
    sessionId: string,
    intent: GoalContinuationIntent,
  ): Promise<GoalAdmissionResult> {
    return this.context.sessionAdmission.withWorkspaceAdmission(workspacePath, () =>
      this.admitOnce(workspacePath, sessionId, intent),
    );
  }

  private async admitOnce(
    workspacePath: string,
    sessionId: string,
    intent: GoalContinuationIntent,
  ): Promise<GoalAdmissionResult> {
    return this.context.sessionAdmission.withSessionAdmission(
      workspacePath,
      sessionId,
      async () => {
        if (!this.context.isOpen()) return { kind: "busy" };
        if (!(await this.context.isTrusted(workspacePath)))
          return { kind: "unavailable", reason: "工作区信任已撤销" };
        if (await this.context.findActiveWorkspaceRun(workspacePath)) return { kind: "busy" };
        if (
          this.context.conversationStateStore.listWorkspaceQueued &&
          (await this.context.conversationStateStore.listWorkspaceQueued(workspacePath)).length
        )
          return { kind: "busy" };
        try {
          return await this.withGoalSession(workspacePath, sessionId, async (session, manager) => {
            const stillCurrent = () => {
              const state = manager.snapshot();
              return (
                state.currentGoal?.id === intent.goalId &&
                state.currentGoal.status === "active" &&
                state.controlLease?.generation === intent.generation &&
                (state.coordinator.pendingContinuation?.runId === intent.runId ||
                  state.coordinator.currentExecution?.runId === intent.runId)
              );
            };
            if (!stillCurrent()) return { kind: "busy" };
            const capability = session.runtimeEventCapability;
            if (!capability || !session.runtimeEventStore)
              return { kind: "unavailable", reason: "会话缺少持久化运行能力" };
            const plan = await new PlanCoordinator(session.runtimeEventStore, {
              sessionId,
              invocationId: `goal-gate:${intent.runId}`,
              runId: intent.runId,
              turnId: intent.turnId,
              writeGuard: session,
            }).project();
            if (
              plan.pendingProposal ||
              plan.reviewClaim ||
              plan.execution?.status === "active" ||
              plan.execution?.status === "interrupted"
            )
              return { kind: "busy" };
            const pendingApprovals = new Set<string>();
            for (const event of await session.runtimeEventStore.readSession(sessionId)) {
              if (event.kind === "approval.requested") pendingApprovals.add(event.data.approvalId);
              if (event.kind === "approval.settled") pendingApprovals.delete(event.data.approvalId);
            }
            if (pendingApprovals.size > 0) return { kind: "busy" };
            const settings = await this.context.getSessionSettings(workspacePath, session);
            if (!stillCurrent()) return { kind: "busy" };
            manager.setCoordinator({
              pendingContinuation: null,
              currentExecution: { ...intent, origin: "goal", started: false },
            });
            await session.flushPersistence();
            if (!stillCurrent()) return { kind: "busy" };
            const authorization =
              settings.orchestrationMode === "swarm"
                ? ("session_mode" as const)
                : ("none" as const);
            await RuntimeRun.start({
              capability,
              runId: intent.runId,
              turnId: intent.turnId,
              invocationId: intent.invocationId,
              runStartedEventId: intent.runStartedEventId,
              agentSwarmAuthorization: authorization,
              now: () => new Date(intent.runStartedAt),
            });
            await session.commitMessageOnce(`goal-continuation-input:${intent.runId}`, {
              role: "user",
              content: intent.prompt,
              providerData: {
                picoKind: "goal_continuation",
                picoHiddenFromTranscript: true,
                picoGoalId: intent.goalId,
              },
            });
            await session.flushPersistence();
            if (!stillCurrent()) return { kind: "busy" };
            await this.context.runtimeService.startForegroundRun({
              workspacePath,
              sessionId,
              prompt: intent.prompt,
              execution: {
                resumeExistingSession: true,
                origin: "goal",
                goalTitle: manager.getCurrent()!.condition,
                goalPreparedRun: {
                  runId: intent.runId,
                  turnId: intent.turnId,
                  invocationId: intent.invocationId,
                  runStartedEventId: intent.runStartedEventId,
                  runStartedAt: new Date(intent.runStartedAt).toISOString(),
                  agentSwarmAuthorization: authorization,
                },
              },
              idempotencyKey: `goal:${intent.runId}`,
            });
            return { kind: "started" };
          });
        } catch (error) {
          if (error instanceof WorkspaceRunBusyError) return { kind: "busy" };
          return { kind: "unavailable", reason: errorMessage(error) };
        }
      },
    );
  }
}

export function goalRunCompletion(run: JsonObject): GoalRunCompletion {
  const result = isJsonRecord(run["result"]) ? run["result"] : undefined;
  const outcome = isJsonRecord(result?.["outcome"]) ? result["outcome"] : undefined;
  const usage = isJsonRecord(outcome?.["primaryUsage"]) ? outcome["primaryUsage"] : undefined;
  return {
    runId: String(run["runId"]),
    status: String(run["status"]),
    ...(typeof run["error"] === "string" ? { error: run["error"] } : {}),
    ...(typeof outcome?.["stopReason"] === "string" ? { stopReason: outcome["stopReason"] } : {}),
    ...(typeof usage?.["promptTokens"] === "number" && typeof usage["completionTokens"] === "number"
      ? {
          primaryUsage: {
            promptTokens: usage["promptTokens"],
            completionTokens: usage["completionTokens"],
          },
        }
      : {}),
  };
}
