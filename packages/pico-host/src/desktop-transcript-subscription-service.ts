import type {
  JsonObject,
  JsonValue,
  RuntimeNotification,
  RuntimeQueuedInput,
  RuntimeRun,
  RuntimeSession,
} from "@pico/protocol";
import {
  ingestDesktopRuntimeNotification,
  isDesktopRunBoundaryNotification,
} from "./desktop-transcript-persistence.js";
import { projectTranscriptEvents } from "@pico/transcript-replica/transcript-event-store";
import type { Session } from "./session.js";

export interface DesktopPlanReviewIntentSnapshot {
  readonly runId: string;
  readonly operationId: string;
  readonly controlEpoch: string;
  readonly planId: string;
  readonly revision: number;
  readonly action: "execute" | "continue_editing" | "resume_execution" | "replan_execution";
  readonly runStatus?: RuntimeRun["status"];
}

export interface DesktopSessionContinuityMetadata {
  readonly session: RuntimeSession;
  readonly queuedInputs: readonly RuntimeQueuedInput[];
  readonly activeRun?: RuntimeRun;
  readonly planIntents?: readonly DesktopPlanReviewIntentSnapshot[];
}

/**
 * Narrow dependencies of the transcript subscription domain: durable metadata
 * reads, transcript persistence, and the notification sink.
 */
export interface DesktopTranscriptSubscriptionContext {
  readonly resolveWorkspaceTopLevel: (workspacePath: string) => Promise<string>;
  readonly reconcilePlanControl?: (workspacePath: string, sessionId: string) => Promise<void>;
  readonly requireSession: (workspacePath: string, sessionId: string) => Promise<JsonValue>;
  readonly findActiveSessionRun: (
    workspacePath: string,
    sessionId: string,
  ) => Promise<JsonObject | undefined>;
  readonly listQueued: (
    workspacePath: string,
    sessionId: string,
  ) => Promise<
    readonly {
      readonly queueId: string;
      readonly sessionId: string;
      readonly input: RuntimeQueuedInput["input"];
      readonly createdAt: number;
    }[]
  >;
  readonly listPlanReviewRunIntents: (
    workspacePath: string,
    sessionId: string,
  ) => Promise<
    readonly {
      readonly runId: string;
      readonly input: {
        readonly operationId: string;
        readonly controlEpoch: string;
        readonly planId: string;
        readonly revision: number;
        readonly action: DesktopPlanReviewIntentSnapshot["action"];
      };
    }[]
  >;
  readonly getWorkspaceRun: (
    workspacePath: string,
    runId: string,
  ) => Promise<{ readonly status: RuntimeRun["status"] } | undefined>;
  readonly withPinnedSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly isInternalAgentGraphRun: (
    workspacePath: string,
    rootSessionId: string,
    runId: string,
  ) => Promise<boolean>;
  readonly publishTranscriptUpdate: (workspacePath: string, sessionId: string) => void;
}

/**
 * Session continuity snapshot reads and durable transcript persistence for
 * Runtime notifications. Submission/replay ordering stays with the host.
 */
export class DesktopTranscriptSubscriptionService {
  constructor(private readonly context: DesktopTranscriptSubscriptionContext) {}

  /** Metadata half of the atomic Runtime Host session subscription snapshot. */
  async readSessionContinuityMetadata(
    workspacePath: string,
    sessionId: string,
  ): Promise<DesktopSessionContinuityMetadata> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    await this.context.reconcilePlanControl?.(canonical, sessionId);
    // The subscription reads a fixed durable watermark. Pending desktop entries
    // publish their own advance when committed; waiting for the writer queue here
    // can wait for an entire running Session (and block the live subscription lane).
    const session = (await this.context.requireSession(
      canonical,
      sessionId,
    )) as unknown as RuntimeSession;
    const activeRun = (await this.context.findActiveSessionRun(canonical, sessionId)) as
      | RuntimeRun
      | undefined;
    const queuedInputs = (await this.context.listQueued(canonical, sessionId)).map((input) => ({
      queueId: input.queueId,
      sessionId: input.sessionId,
      input: input.input,
      createdAt: input.createdAt,
    }));
    const planIntents = await Promise.all(
      (await this.context.listPlanReviewRunIntents(canonical, sessionId)).map(
        async (intent): Promise<DesktopPlanReviewIntentSnapshot> => {
          const run = await this.context.getWorkspaceRun(canonical, intent.runId);
          return {
            runId: intent.runId,
            operationId: intent.input.operationId,
            controlEpoch: intent.input.controlEpoch,
            planId: intent.input.planId,
            revision: intent.input.revision,
            action: intent.input.action,
            ...(run ? { runStatus: run.status } : {}),
          };
        },
      ),
    );
    return {
      session,
      queuedInputs,
      ...(activeRun ? { activeRun } : {}),
      ...(planIntents.length ? { planIntents } : {}),
    };
  }

  async persistRuntimeNotification(event: RuntimeNotification): Promise<void> {
    const sessionId = event.scope.sessionId;
    if (!sessionId) return;
    const runId = event.scope.runId;
    if (
      runId &&
      isDesktopRunBoundaryNotification(event.topic) &&
      (await this.context.isInternalAgentGraphRun(event.scope.workspacePath, sessionId, runId))
    ) {
      // Graph messages already live in the Runtime ledger. Hide the internal Run
      // boundary, but publish its final durable watermark so clients can advance.
      if (event.topic === "run.finished") {
        this.context.publishTranscriptUpdate(event.scope.workspacePath, sessionId);
      }
      return;
    }
    // These facts only touch the durable transcript, whose append queue owns
    // sequence allocation, deduplication and fencing. Waiting for engine.run's
    // execution lock would delay external interaction resolutions until Run end.
    const persisted = await this.context.withPinnedSession(
      event.scope.workspacePath,
      sessionId,
      (session) => ingestDesktopRuntimeNotification(session, event, projectTranscriptEvents),
    );
    if (persisted) this.context.publishTranscriptUpdate(event.scope.workspacePath, sessionId);
  }
}
