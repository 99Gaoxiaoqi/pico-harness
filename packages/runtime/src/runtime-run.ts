import type { MemoryRecallTrace } from "@pico/core";
import { providerFailureSummary } from "@pico/core";
import {
  isValidStoredCompactionSummary,
  SECTIONED_SUMMARY_FORMAT,
} from "./history-compact-summary-validation.js";
import {
  HANDOFF_EVIDENCE_METADATA_KEY,
  attachCompactionEvidenceSources,
  extractCompactionEvidenceReferences,
  isCompactionEvidenceMetadata,
  renderCompactionEvidenceReference,
  resolveCompactionEvidenceReferences,
  unwrapCompactionSummary,
  validateStoredCompactionEvidence,
  type CompactionEvidenceResolveRequest,
  type CompactionEvidenceMetadata,
} from "./compaction-handoff-evidence.js";
import { buildToolResultArchiveRef, rebindToolResultArchive } from "./tool-result-archive.js";
import {
  planToolResultProjections,
  toolResultProjectionSha256,
} from "./tool-result-projections.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAbortError, RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX } from "@pico/core";
import { LeaseConflictError } from "@pico/storage";
import { canonicalizeWorkspacePath } from "@pico/storage/workspace-path";
import type { CommitReceipt } from "@pico/core";
import type { RuntimeProjectionSession } from "./runtime-projection-session.js";
import { SessionForkRuntimeConflictError } from "@pico/core/session-fork-contract";
import {
  assertIssuedEngineRuntimeCapability,
  type EngineRuntimeCapability,
  type EngineRuntimeWriteGuard,
} from "./runtime-capability.js";
import type { RuntimeLastCompactionCheckpoint as LastCompactionCheckpoint } from "./runtime-port-contract.js";
import {
  COMPACTION_SUMMARY_CLOSE_TAG,
  COMPACTION_SUMMARY_OPEN_TAG,
  type ToolResultEnvelopeInput,
} from "@pico/core";
import { computeCheckpointSourceDigest } from "./runtime-compaction-checkpoint.js";
import {
  projectRuntimeModelMessage,
  projectRuntimeToolResultMessage,
  runtimeEventHasModelHistoryEntry,
  type RuntimeModelHistoryEvent,
} from "@pico/core/runtime-model-message";
import {
  createCanonicalTranscriptToolStart,
  createRuntimeTranscriptToolStartEvent,
  type CanonicalTranscriptToolStart,
} from "@pico/core/transcript-tool-start";
import { normalizeSessionRuntimeStatePatch, type SessionRuntimeStateWritePatch } from "@pico/core";
import {
  assertDurableTranscriptEvent,
  type DurableTranscriptEvent,
} from "@pico/core/durable-transcript-contract";
import { inspectDurableTranscriptEvents } from "./durable-transcript-state.js";
import { waitForDelay } from "@pico/core/async";
import type {
  Message,
  RuntimeMemoryExtractionBoundary,
  ToolCall,
  ToolResult,
  ToolDefinition,
  RequestContextFacts,
} from "@pico/core";
import {
  ToolCommitBoundaryError,
  type RuntimeToolRegistry,
  type ToolExecutionContext,
  type ToolRecoveryProbeResult,
} from "./runtime-tool-execution.js";
import { buildToolArgumentAudit } from "@pico/core/tool-argument-audit";
import { buildRuntimeToolResultInput } from "./tool-result-builder.js";
import { getRuntimeRunDiagnostics } from "./runtime-run-diagnostics.js";
import {
  RUNTIME_EVENT_SCHEMA_VERSION,
  assertRuntimeEvent,
  type RuntimeApprovalRequestedEvent,
  type RuntimeApprovalSettledEvent,
  type RuntimeCheckpointRecordedEvent,
  type RuntimeEvent,
  type RuntimeEventBase,
  type RuntimeEventRefs,
  type RuntimeMessageCommittedEvent,
  type RuntimeModelCallSettledEvent,
  type RuntimeRunStartedEvent,
  type RuntimeRunTerminalEvent,
  type RuntimeSessionForkedEvent,
  type RuntimeTerminalStatus,
  type RuntimeToolRecoveryClassification,
  type RuntimeToolStartedEvent,
  type RuntimeToolResultRecordedEvent,
  type RuntimeTranscriptEventRecordedEvent,
} from "@pico/storage/runtime-event";
import {
  readRuntimeModelHistorySnapshot,
  RUNTIME_HISTORY_EVENT_KINDS,
  RUNTIME_MODEL_MESSAGE_EVENT_KINDS,
  materializeRuntimeHistoryEntries,
  type RuntimeHistoryProjectionEntry,
} from "./session-runtime-read-model.js";
import {
  RuntimeEventStoreIntegrityError,
  createRuntimeEventId,
  type RuntimeOwnerFence,
  type RuntimePartialSegment,
  type RuntimePartialSnapshot,
  type RuntimeRunPartials,
  type RuntimeToolOperation,
  type RuntimeEventStoreAppendResult,
  type RuntimeEventStoreEntry,
} from "@pico/storage/runtime-event-store-contracts";
import {
  projectRuntimeSessionMessageEntries,
  projectRuntimeSessionMessages,
  projectRuntimeSessionModelToolResultEntries,
  projectRuntimeSessionState,
  projectRuntimeSessionTranscriptEventEntries,
  type RuntimeSessionForkSeedEntry,
} from "./session-runtime-projection.js";
import {
  appendRuntimeEventBatchWithArbitration,
  appendRuntimeEventWithArbitration,
  SqliteRuntimeEventStore,
} from "@pico/storage/sqlite/sqlite-runtime-event-store";
import { admitEventLogNewWork } from "@pico/storage/sqlite/event-log-retention-store";

type DurableRuntimeTranscriptEventRecordedEvent =
  RuntimeTranscriptEventRecordedEvent<DurableTranscriptEvent>;

interface RuntimeRunContext {
  readonly run: RuntimeRun;
  active: boolean;
}

const runtimeRunContext = new AsyncLocalStorage<RuntimeRunContext>();
const runtimeToolCallContext = new AsyncLocalStorage<string>();
/** @process-local-lock 本进程活跃 RuntimeRun 标识，用于取消与观测；重启后由新 run 重建。 */
const liveRuntimeRuns = new Set<string>();
/** @process-local-lock 外部消息提交的进程内串行化尾队列；不承载业务事实。 */
const externalMessageCommitTails = new Map<string, Promise<void>>();
/** @process-local-lock fork 引导的进程内串行化尾队列；不承载业务事实。 */
const forkBootstrapTails = new Map<string, Promise<void>>();

interface RuntimeRunBaseOptions {
  readonly sessionId: string;
  readonly workDir: string;
  readonly runId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly invocationId?: string | undefined;
  readonly runStartedEventId?: string | undefined;
  readonly terminalEventId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly parentToolCallId?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly presentation?: RuntimeRunStartedEvent["data"]["presentation"] | undefined;
  readonly agentSwarmAuthorization: RuntimeRunStartedEvent["data"]["agentSwarmAuthorization"];
}

export interface RuntimeRunStartOptions extends Omit<
  RuntimeRunBaseOptions,
  "sessionId" | "workDir"
> {
  /** Inseparable live Session scope; identity, workspace, store, and lease cannot be mixed. */
  readonly capability: EngineRuntimeCapability;
}

type DetachedRuntimeRunStartOptions = RuntimeRunBaseOptions & {
  readonly store: SqliteRuntimeEventStore;
  readonly writeGuard: RuntimeEventWriteGuard;
};

type RuntimeRunConstructionOptions = RuntimeRunBaseOptions & {
  readonly store: SqliteRuntimeEventStore;
  readonly writeGuard: RuntimeEventWriteGuard;
  readonly runtimeCapability?: EngineRuntimeCapability | undefined;
};

export interface RuntimeRunContinuationStartOptions {
  readonly capability: EngineRuntimeCapability;
  readonly sourceRunId: string;
  readonly targetRunId?: string;
  readonly invocationId?: string;
  readonly runStartedEventId?: string;
  readonly startedAt?: string;
  readonly presentation?: RuntimeRunStartedEvent["data"]["presentation"];
  /** Omission means inherit the source Run's persisted current authorization. */
  readonly agentSwarmAuthorization?: RuntimeRunStartedEvent["data"]["agentSwarmAuthorization"];
}

export interface RuntimeRunExactAdmissionOptions {
  readonly capability: EngineRuntimeCapability;
  readonly runId: string;
  readonly turnId: string;
  readonly invocationId: string;
  readonly runStartedEventId: string;
  readonly startedAt?: string;
  readonly presentation?: RuntimeRunStartedEvent["data"]["presentation"];
  readonly agentSwarmAuthorization: RuntimeRunStartedEvent["data"]["agentSwarmAuthorization"];
}

export type RuntimeRunExactAdmissionOutcome = Readonly<{
  status: "admitted" | "observed";
  startEvent: RuntimeRunStartedEvent;
}>;

/** Narrow capability that proves a live Session may still append canonical RuntimeEvents. */
export interface RuntimeEventWriteGuard {
  assertRuntimeEventWriteAllowed(): Promise<RuntimeOwnerFence>;
}

export interface ReconcileRuntimeRunsOptions {
  readonly now?: () => Date;
  readonly capability: EngineRuntimeCapability;
  /** A durably pre-admitted run that a cold worker is about to attach and execute. */
  readonly prestartedRunId?: string;
  /** Harmless deterministic facts that may already follow the admission on a crash retry. */
  readonly prestartedAllowedEventIds?: readonly string[];
}

export interface RepairRuntimeSessionProjectionOptions {
  readonly capability: EngineRuntimeCapability;
}

export interface RuntimeForkBootstrapSeed {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  /** Durable fork operation identity used to make a crash retry reuse the same Runtime facts. */
  readonly operationId?: string;
  /** Durable operation timestamp; required for byte-identical cross-process retries. */
  readonly operationCreatedAt?: string;
  /** Frozen source-sequenced model and durable transcript facts. */
  readonly seedEntries: readonly RuntimeSessionForkSeedEntry[];
  /** Effective model prefix replacement frozen at the same source cursor as seedEntries. */
  readonly modelCheckpoint?: RuntimeForkModelCheckpointSeed;
  /** Last source message included in the frozen seed, before target-side rewrites. */
  readonly sourceThroughEventId?: string;
  readonly statePublication?: RuntimeForkStatePublication;
  readonly workDir: string;
  readonly store: SqliteRuntimeEventStore;
}

export interface RuntimeForkStatePublication {
  readonly patch: SessionRuntimeStateWritePatch;
  readonly eventId: string;
  readonly at: string;
}

export interface BootstrapRuntimeForkOptions extends RuntimeForkBootstrapSeed {
  readonly writeGuard: RuntimeEventWriteGuard;
  readonly workflowEvents?: readonly RuntimeEvent[];
}

export interface RuntimeForkModelCheckpointSeed {
  readonly coveredMessageCount: number;
  readonly summary: Message;
}

export interface RuntimeModelCallStartedOptions {
  readonly providerCallId: string;
  readonly logicalCallId?: string;
  readonly retryAttempt?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly purpose: string;
  readonly recallEventIds?: readonly string[];
}

export interface RuntimeModelCallSettledOptions {
  readonly providerCallId: string;
  readonly logicalCallId?: string;
  readonly retryAttempt?: number;
  readonly attempts?: RuntimeModelCallSettledEvent["data"]["attempts"];
  readonly attemptCoverage?: RuntimeModelCallSettledEvent["data"]["attemptCoverage"];
  readonly status: "succeeded" | "failed" | "cancelled";
  readonly latencyMs: number;
  readonly usage?: RuntimeModelCallSettledEvent["data"]["usage"];
  readonly costCNY?: number;
  readonly costStatus?: RuntimeModelCallSettledEvent["data"]["costStatus"];
  readonly error?: string;
}

export interface RuntimeCheckpointOptions {
  readonly eventId?: string;
  readonly checkpointId: string;
  readonly coveredEventCount: number;
  readonly sourceDigest: string;
  readonly throughEventId: string;
  readonly memoryExtractionBoundary?: {
    readonly runtimeEventId: string;
    readonly disposition: "eligible" | "policy_denied";
  };
  readonly summary: Message;
  /** 滚动摘要链:上一个 checkpoint 的 id(若存在)。 */
  readonly previousCheckpointId?: string;
}

interface RuntimeForkBootstrapCompletion {
  readonly sourceDigest: string;
  readonly messageCount: number;
}

interface RuntimeForkBootstrapIdentity {
  readonly runId: string;
  readonly invocationId: string;
  readonly runStartedEventId: string;
  readonly markerEventId: string;
  readonly terminalEventId: string;
  readonly checkpointEventId: string;
  readonly checkpointId: string;
  seedEventId(index: number): string;
}

interface PendingRuntimeToolCall {
  readonly source: RuntimeMessageCommittedEvent;
  readonly toolCall: ToolCall;
  readonly callIndex: number;
  resolved: boolean;
  /** 派发事实（ADR 27 P0）：run 账本内存在配对的 tool.started（先于 execute 落库）。 */
  dispatched: boolean;
}

interface PendingRegisteredToolResult {
  readonly event: RuntimeToolResultRecordedEvent;
  readonly message: Message;
  readonly operationVersion?: number;
}

interface PendingMessageCommitBatch {
  readonly messages: readonly Message[];
  readonly events: readonly RuntimeEvent[];
  readonly consumedByToolCallId: ReadonlyMap<string, number>;
  readonly toolOperationVersionByEventId: ReadonlyMap<string, number>;
}

/** The canonical run bound to the current asynchronous Agent execution. */
export function currentRuntimeRun(): RuntimeRun | undefined {
  const context = runtimeRunContext.getStore();
  return context?.active ? context.run : undefined;
}

/** Process-local guard used only to avoid reconciling a Run that is demonstrably executing now. */
export function isRuntimeRunLive(sessionId: string, runId: string): boolean {
  return liveRuntimeRuns.has(runtimeRunLiveKey(sessionId, runId));
}

/** The tool that caused the current nested Agent work, including a configured child run. */
export function currentRuntimeToolCallId(): string | undefined {
  return runtimeToolCallContext.getStore();
}

/** Pure identity helper used by fork recovery before it trusts target Runtime facts. */
export function deriveRuntimeForkBootstrapRunId(options: RuntimeForkBootstrapSeed): string {
  const seedEntries = normalizeForkSeedEntries(options.seedEntries, options.sourceSessionId);
  const modelEntryCount = countForkModelSeedEntries(seedEntries);
  const canonicalWorkDir = canonicalizeWorkspacePath(options.workDir);
  const operationCreatedAt = normalizeForkOperationCreatedAt(options.operationCreatedAt);
  const sourceThroughEventId = normalizeForkSourceThroughEventId(
    seedEntries,
    options.sourceThroughEventId,
  );
  const statePublication = normalizeForkStatePublication(options.statePublication);
  const completion: RuntimeForkBootstrapCompletion = {
    sourceDigest: forkSeedDigest(seedEntries),
    messageCount: modelEntryCount,
  };
  const checkpoint = normalizeForkModelCheckpoint(options.modelCheckpoint, modelEntryCount);
  return runtimeForkBootstrapIdentity(
    options,
    completion,
    checkpoint,
    sourceThroughEventId,
    statePublication,
    canonicalWorkDir,
    operationCreatedAt,
  ).runId;
}

export function runWithRuntimeToolCall<Result>(toolCallId: string, run: () => Result): Result {
  return runtimeToolCallContext.run(toolCallId, run);
}

/**
 * Coordinates one Agent invocation. Runtime events are authoritative; Session memory
 * and search indexes remain replaceable projections for UI and tooling.
 */
export class RuntimeRun {
  private toolResultArchiveAvailable = false;

  setToolResultArchiveAvailable(available: boolean): void {
    this.toolResultArchiveAvailable = available;
  }

  readonly runId: string;
  readonly invocationId: string;
  readonly store: SqliteRuntimeEventStore;
  readonly runtimeCapability?: EngineRuntimeCapability | undefined;
  readonly agentSwarmAuthorization: RuntimeRunStartedEvent["data"]["agentSwarmAuthorization"];
  private readonly canonicalWorkDir: string;
  private readonly now: () => Date;
  private readonly runStartedEventId?: string | undefined;
  private readonly terminalEventId?: string | undefined;
  private readonly writeGuard: RuntimeEventWriteGuard;
  private readonly parentRefs?:
    | Pick<RuntimeEventRefs, "parentRunId" | "parentToolCallId">
    | undefined;
  private readonly presentation?: RuntimeRunStartedEvent["data"]["presentation"] | undefined;
  private readonly pendingToolResults = new Map<string, PendingRegisteredToolResult[]>();
  private readonly toolOperations = new Map<string, RuntimeToolOperation>();
  private pendingMessageCommitBatch?: PendingMessageCommitBatch | undefined;
  private turnId: string;
  private stepId: string;
  private terminal?: RuntimeRunTerminalEvent;
  private memoryExtractionBoundary?: RuntimeMemoryExtractionBoundary;
  private finishPromise?: Promise<void>;
  private ownerFence?: RuntimeOwnerFence;

  /** Current engine turn identity for host-injected, turn-scoped tool authority. */
  get currentTurnId(): string {
    return this.turnId;
  }

  private constructor(
    readonly sessionId: string,
    readonly workDir: string,
    options: RuntimeRunConstructionOptions,
  ) {
    this.runId = options.runId ?? randomUUID();
    this.invocationId = options.invocationId ?? `invocation:${randomUUID()}`;
    this.store = options.store;
    this.runtimeCapability = options.runtimeCapability;
    this.canonicalWorkDir = canonicalizeWorkspacePath(workDir);
    this.now = options.now ?? (() => new Date());
    this.runStartedEventId = options.runStartedEventId;
    this.terminalEventId = options.terminalEventId;
    this.writeGuard = options.writeGuard;
    this.parentRefs = compactRefs({
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
    });
    this.presentation = options.presentation;
    this.agentSwarmAuthorization = options.agentSwarmAuthorization;
    this.turnId = options.turnId ?? `turn:${this.runId}:input`;
    this.stepId = `step:${this.runId}:input`;
  }

  static async start(options: RuntimeRunStartOptions): Promise<RuntimeRun> {
    if ("continuationOf" in options) {
      throw new RuntimeEventStoreIntegrityError(
        "RuntimeRun.start continuationOf is disabled; use RuntimeRun.startContinuation",
      );
    }
    const { capability, ...metadata } = options;
    const store = runtimeEventStoreFromCapability(capability);
    admitEventLogNewWork({
      storageRoot: store.storageRoot,
      currentSessionId: capability.sessionId,
    });
    return RuntimeRun.startInternal({
      ...metadata,
      sessionId: capability.sessionId,
      workDir: capability.workDir,
      store,
      writeGuard: capability.writeGuard,
      runtimeCapability: capability,
    });
  }

  /**
   * Publishes one caller-preallocated RuntimeRun admission without dispatching any work.
   *
   * The immutable start identity is observed on replay. A concurrent contender whose
   * timestamp differs loses the event-id CAS, then reads and validates the winner instead
   * of converting an already-admitted Run into a second execution.
   */
  static async admitExact(
    options: RuntimeRunExactAdmissionOptions,
  ): Promise<RuntimeRunExactAdmissionOutcome> {
    const { capability } = options;
    const store = runtimeEventStoreFromCapability(capability);
    admitEventLogNewWork({
      storageRoot: store.storageRoot,
      currentSessionId: capability.sessionId,
    });
    const existing = await store.readRun(capability.sessionId, options.runId);
    if (existing.length > 0) {
      return {
        status: "observed",
        startEvent: requireExactRunStartedEvent(existing, capability, options),
      };
    }

    const startedAt = options.startedAt ?? new Date().toISOString();
    const run = new RuntimeRun(capability.sessionId, capability.workDir, {
      sessionId: capability.sessionId,
      workDir: capability.workDir,
      store,
      writeGuard: capability.writeGuard,
      runtimeCapability: capability,
      runId: options.runId,
      turnId: options.turnId,
      invocationId: options.invocationId,
      runStartedEventId: options.runStartedEventId,
      now: () => new Date(startedAt),
      agentSwarmAuthorization: options.agentSwarmAuthorization,
      ...(options.presentation ? { presentation: options.presentation } : {}),
    });
    const guardedFence = await capability.writeGuard.assertRuntimeEventWriteAllowed();
    assertActiveRuntimeOwnerFence(
      `Runtime exact admission ${options.runId}`,
      capability.sessionId,
      guardedFence,
    );
    run.ownerFence = guardedFence;
    try {
      const append = await run.recordRunStarted();
      return {
        status: append.inserted ? "admitted" : "observed",
        startEvent: requireExactRunStartedEvent(
          await store.readRun(capability.sessionId, options.runId),
          capability,
          options,
        ),
      };
    } catch (error) {
      const raced = await store.readRun(capability.sessionId, options.runId);
      if (raced.length === 0) throw error;
      return {
        status: "observed",
        startEvent: requireExactRunStartedEvent(raced, capability, options),
      };
    }
  }

  /** claim + canonical run.started 由 store 在同一事务完成；返回的 run 只 attach 已落库起点。 */
  static async startContinuation(
    options: RuntimeRunContinuationStartOptions,
  ): Promise<RuntimeRun | undefined> {
    const store = runtimeEventStoreFromCapability(options.capability);
    admitEventLogNewWork({
      storageRoot: store.storageRoot,
      currentSessionId: options.capability.sessionId,
    });
    const ownerFence = await options.capability.writeGuard.assertRuntimeEventWriteAllowed();
    if (
      !ownerFence ||
      ownerFence.sessionId !== options.capability.sessionId ||
      ownerFence.epoch <= 0
    ) {
      throw new RuntimeEventStoreIntegrityError(
        `Runtime continuation session ${options.capability.sessionId} has no active owner fence`,
      );
    }
    const targetRunId = options.targetRunId ?? randomUUID();
    const invocationId = options.invocationId ?? `invocation:${randomUUID()}`;
    const runStartedEventId = options.runStartedEventId ?? createRuntimeEventId("run-started");
    const startedAt = options.startedAt ?? new Date().toISOString();
    const outcome = await writeWithRuntimeEventGuard(
      options.capability.writeGuard,
      (guardedFence) =>
        store.startContinuation({
          sessionId: options.capability.sessionId,
          sourceRunId: options.sourceRunId,
          targetRunId,
          invocationId,
          startEventId: runStartedEventId,
          workDir: options.capability.workDir,
          startedAt,
          ...(options.agentSwarmAuthorization !== undefined
            ? { agentSwarmAuthorization: options.agentSwarmAuthorization }
            : {}),
          ...(options.presentation ? { presentation: options.presentation } : {}),
          ownerFence: guardedFence,
        }),
      `Runtime continuation ${options.sourceRunId} -> ${targetRunId}`,
      ownerFence,
    );
    if (outcome.status === "rejected") return undefined;
    const event = outcome.startEvent;
    const run = new RuntimeRun(options.capability.sessionId, options.capability.workDir, {
      sessionId: options.capability.sessionId,
      workDir: options.capability.workDir,
      store,
      writeGuard: options.capability.writeGuard,
      runtimeCapability: options.capability,
      runId: event.runId,
      invocationId: event.invocationId,
      runStartedEventId: event.eventId,
      agentSwarmAuthorization: event.data.agentSwarmAuthorization,
    });
    run.ownerFence = ownerFence;
    return run;
  }

  /** Detached writes are confined to the durable fork publication path. */
  private static async startDetached(options: DetachedRuntimeRunStartOptions): Promise<RuntimeRun> {
    return RuntimeRun.startInternal(options);
  }

  private static async startInternal(options: RuntimeRunConstructionOptions): Promise<RuntimeRun> {
    const store = options.store;
    // An already-admitted Run owns its frozen authorization forever. A later Session mode
    // or host override cannot amend it.
    const existingStart =
      options.runId && options.runStartedEventId
        ? (await store.readRun(options.sessionId, options.runId)).find(
            (event): event is RuntimeRunStartedEvent =>
              event.kind === "run.started" && event.eventId === options.runStartedEventId,
          )
        : undefined;
    const run = new RuntimeRun(options.sessionId, options.workDir, {
      ...options,
      store,
      agentSwarmAuthorization: existingStart
        ? existingStart.data.agentSwarmAuthorization
        : options.agentSwarmAuthorization,
    });
    const guardedFence = await options.writeGuard.assertRuntimeEventWriteAllowed();
    assertActiveRuntimeOwnerFence(`Runtime run ${run.runId}`, options.sessionId, guardedFence);
    run.ownerFence = guardedFence;
    await run.recordRunStarted();
    return run;
  }

  /** Completes old canonical runs that reached neither a terminal event nor a clean stop. */
  static async reconcileIncompleteRuns(options: ReconcileRuntimeRunsOptions): Promise<string[]> {
    const { capability } = options;
    const store = runtimeEventStoreFromCapability(capability);
    const { sessionId } = capability;
    const manifest = await store.readSessionManifest(sessionId);
    if (!manifest) return [];
    const activeMessageEventIds = new Set(
      projectRuntimeSessionMessageEntries(
        (
          await store.readSessionEntriesOfKinds(sessionId, RUNTIME_MODEL_MESSAGE_EVENT_KINDS)
        ).entries.map(({ event }) => event),
      ).map(({ eventId }) => eventId),
    );

    const reconciled: string[] = [];
    if (options.prestartedRunId) {
      const prestartedEvents = await store.readRun(sessionId, options.prestartedRunId);
      const starts = prestartedEvents.filter((event) => event.kind === "run.started");
      const unsafeDispatch = prestartedEvents.find(
        (event) =>
          event.kind === "model.call.started" ||
          event.kind === "tool.started" ||
          event.kind === "run.terminal",
      );
      const allowed = new Set(options.prestartedAllowedEventIds ?? []);
      const unexpected = prestartedEvents.find(
        (event) => event.kind !== "run.started" && !allowed.has(event.eventId),
      );
      if (starts.length !== 1 || unsafeDispatch || unexpected) {
        throw new Error(
          `Prestarted Runtime run ${options.prestartedRunId} is not a safely attachable admission`,
        );
      }
    }
    for (const runId of await store.listRunIds(sessionId)) {
      if (runId === options.prestartedRunId) continue;
      if (isRuntimeRunLive(sessionId, runId)) continue;
      const events = await store.readRun(sessionId, runId);
      if (
        runId.startsWith(RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX) &&
        !isPublishedCompletedForkBootstrap(events)
      ) {
        continue;
      }
      const started = events.find((event) => event.kind === "run.started");
      if (!started) continue;
      const existingTerminal = events.find(
        (event): event is RuntimeRunTerminalEvent => event.kind === "run.terminal",
      );
      const toolOperations = await store.listRunToolOperations(sessionId, runId);
      const preparedOperations = toolOperations.filter(
        (operation) => operation.state === "prepared",
      );
      const last = events.at(-1) ?? started;
      const recoveryAt = existingTerminal?.at ?? last.at;
      const pendingToolCalls = findDanglingRuntimeToolCalls(events, activeMessageEventIds);
      const operationsByToolCallId = new Map(
        toolOperations.map((operation) => [operation.toolCallId, operation]),
      );
      for (const pending of pendingToolCalls) {
        pending.dispatched = operationsByToolCallId.has(pending.toolCall.id);
      }
      const settledButPending = pendingToolCalls.find(
        (pending) => operationsByToolCallId.get(pending.toolCall.id)?.state === "settled",
      );
      if (settledButPending) {
        throw new RuntimeEventStoreIntegrityError(
          `Settled Runtime tool operation ${settledButPending.toolCall.id} has no active model outcome`,
        );
      }
      const pendingIds = new Set(pendingToolCalls.map((pending) => pending.toolCall.id));
      const nestedStarts = new Map(
        events
          .filter(
            (event): event is RuntimeToolStartedEvent =>
              event.kind === "tool.started" && event.data.origin === "code_mode",
          )
          .map((event) => [event.refs?.toolCallId, event]),
      );
      const orphanedPrepared = preparedOperations.find(
        (operation) =>
          !pendingIds.has(operation.toolCallId) && !nestedStarts.has(operation.toolCallId),
      );
      if (orphanedPrepared) {
        throw new RuntimeEventStoreIntegrityError(
          `Prepared Runtime tool operation ${orphanedPrepared.toolCallId} has no active tool call`,
        );
      }
      const syntheticToolResults = pendingToolCalls.map((pending) =>
        buildInterruptedToolResultEvent(events, pending, recoveryAt),
      );
      const syntheticToolStarts = buildInterruptedTranscriptToolStartEvents({
        // kind 切片(票 04):该函数只消费 transcript.event.recorded 与
        // tool.result.recorded(工具起点配对 + 幂等 id 探测)。
        entries: (
          await store.readSessionEntriesOfKinds(sessionId, [
            "transcript.event.recorded",
            "tool.result.recorded",
          ])
        ).entries,
        pendingToolCalls,
        toolResults: syntheticToolResults,
        at: recoveryAt,
      });
      for (const operation of preparedOperations) {
        const source = nestedStarts.get(operation.toolCallId);
        if (!source) continue;
        const call = {
          id: operation.toolCallId,
          name: source.data.toolName,
          arguments: source.data.argumentsJson,
        };
        const content =
          "工具执行状态未知：Code Mode 子调用已派发但结果未持久化；副作用可能已经发生，请先核查，禁止自动重放。";
        const built = buildRuntimeToolResultInput(
          call,
          { toolCallId: call.id, output: content, isError: true },
          content,
          "interrupted",
          getRuntimeRunDiagnostics(),
        );
        syntheticToolResults.push({
          ...source,
          eventId: runtimeInterruptionRecoveryEventId("tool-result", [
            sessionId,
            runId,
            "nested",
            call.id,
          ]),
          at: recoveryAt,
          partial: false,
          visibility: "internal",
          refs: { ...source.refs, toolCallId: call.id },
          kind: "tool.result.recorded",
          data: {
            toolName: call.name,
            origin: "code_mode",
            status: "interrupted",
            body: built.input.body,
            projection: {
              ...built.input.projection,
              mode: "synthetic",
              strategy: "runtime-interruption-recovery",
            },
            recovery: { classification: "indeterminate" },
          },
        });
      }
      if (existingTerminal && syntheticToolResults.length === 0) continue;
      if (existingTerminal) {
        throw new RuntimeEventStoreIntegrityError(
          `Sealed Runtime run ${runId} still has unresolved tool operations`,
        );
      }
      const terminal: RuntimeRunTerminalEvent = {
        schemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
        eventId: runtimeInterruptionRecoveryEventId("terminal", [sessionId, runId]),
        sessionId,
        invocationId: last.invocationId,
        runId,
        turnId: last.turnId,
        at: recoveryAt,
        partial: false,
        visibility: "internal",
        ...(last.refs ? { refs: last.refs } : {}),
        kind: "run.terminal",
        data: {
          status: "interrupted",
          reason: "recovered_without_terminal_fact",
          recovered: true,
        },
      };
      const nonDispatchedResults = syntheticToolResults.filter(
        (event) => !operationsByToolCallId.has(event.refs.toolCallId),
      );
      const results = [
        ...(await writeWithRuntimeEventGuard(
          capability.writeGuard,
          (ownerFence) =>
            store.appendBatch([...syntheticToolStarts, ...nonDispatchedResults], { ownerFence }),
          `Runtime reconciliation for session ${sessionId}`,
        )),
      ];
      for (const event of syntheticToolResults) {
        const operation = operationsByToolCallId.get(event.refs.toolCallId);
        if (!operation || operation.state !== "prepared") continue;
        const settled = await writeWithRuntimeEventGuard(
          capability.writeGuard,
          (ownerFence) =>
            store.settleToolOperation({
              resultEvent: event,
              toolCallId: event.refs.toolCallId,
              expectedVersion: operation.version,
              ownerFence,
            }),
          `Runtime tool recovery ${event.refs.toolCallId}`,
        );
        results.push(settled.event);
      }
      results.push(
        await writeWithRuntimeEventGuard(
          capability.writeGuard,
          (ownerFence) => store.sealRun(terminal, { ownerFence }),
          `Runtime reconciliation seal for session ${sessionId}`,
        ),
      );
      if (results.some((result) => result.inserted)) reconciled.push(runId);
    }
    return reconciled;
  }

  /** Repairs the in-memory Session projection from durable canonical facts. */
  static async repairSessionProjection(
    session: RuntimeProjectionSession,
    options: RepairRuntimeSessionProjectionOptions,
  ): Promise<boolean> {
    return session.withSerializedExecution(async () => {
      const { capability } = options;
      const store = runtimeEventStoreFromCapability(capability);
      if (capability.writeGuard !== session) {
        throw new Error(`Runtime capability does not belong to Session ${session.id}`);
      }
      if (!(await store.readSessionManifest(session.id))) return false;
      const events = await store.readSession(session.id);
      const projected = projectRuntimeSessionMessages(events);
      const usage = projectRuntimeSessionState(events).usage;
      const messagesStale = !isDeepStrictEqual(session.getModelContext(), projected);
      const usageStale = !isDeepStrictEqual(session.getRuntimeStateSnapshot().usage, usage);
      if (!messagesStale && !usageStale) return false;

      const digest = createHash("sha256")
        .update(events.map((event) => event.eventId).join("\n"))
        .digest("hex");
      if (messagesStale) {
        await session.replaceRuntimeProjection(projected, `runtime-projection:${digest}`);
      }
      if (usageStale) {
        await session.replaceRuntimeUsage(usage, `runtime-usage:${digest}`);
      }
      return true;
    });
  }

  /**
   * Creates a fork from one source-sequenced model/transcript seed. The target owns
   * new immutable wrappers while durable transcript identities remain stable for UI hydration.
   */
  static async bootstrapFork(options: BootstrapRuntimeForkOptions): Promise<boolean> {
    if (options.sourceSessionId === options.targetSessionId) {
      throw new Error("Runtime fork source 与 target sessionId 不能相同");
    }
    const store = options.store;
    const seedEntries = normalizeForkSeedEntries(options.seedEntries, options.sourceSessionId);
    const modelEntryCount = countForkModelSeedEntries(seedEntries);
    const canonicalWorkDir = canonicalizeWorkspacePath(options.workDir);
    const operationCreatedAt = normalizeForkOperationCreatedAt(options.operationCreatedAt);
    const sourceThroughEventId = normalizeForkSourceThroughEventId(
      seedEntries,
      options.sourceThroughEventId,
    );
    const statePublication = normalizeForkStatePublication(options.statePublication);
    const modelCheckpoint = normalizeForkModelCheckpoint(options.modelCheckpoint, modelEntryCount);
    const completion: RuntimeForkBootstrapCompletion = {
      sourceDigest: forkSeedDigest(seedEntries),
      messageCount: modelEntryCount,
    };
    const identity = runtimeForkBootstrapIdentity(
      options,
      completion,
      modelCheckpoint,
      sourceThroughEventId,
      statePublication,
      canonicalWorkDir,
      operationCreatedAt,
    );
    const targetSessionKey = runtimeSessionKey(
      store.storageRoot,
      canonicalWorkDir,
      options.targetSessionId,
    );

    return serializeForkBootstrap(targetSessionKey, options.writeGuard, async (writeGuard) => {
      let projectedModelCheckpoint: RuntimeForkModelCheckpointSeed | undefined;
      if (modelCheckpoint) {
        const sourceEntries = await store.readSessionEntries(options.sourceSessionId);
        const sourceMetadata =
          modelCheckpoint.summary.providerData?.[HANDOFF_EVIDENCE_METADATA_KEY];
        if (
          !isValidStoredCompactionSummary(
            modelCheckpoint.summary.content,
            modelCheckpoint.summary.providerData?.picoSummaryFormat,
          ) ||
          !isCompactionEvidenceMetadata(sourceMetadata) ||
          sourceMetadata.sessionId !== options.sourceSessionId ||
          !validateStoredCompactionEvidence(
            modelCheckpoint.summary,
            sourceEntries.map(({ event }) => event),
            {
              sessionId: options.sourceSessionId,
              throughEventId: sourceMetadata.throughEventId,
              ...(sourceMetadata.previousCheckpointId
                ? { previousCheckpointId: sourceMetadata.previousCheckpointId }
                : {}),
            },
            new Map(sourceEntries.map(({ event, sequence }) => [event.eventId, sequence])),
          )
        )
          throw runtimeForkConflict(
            "Runtime fork source checkpoint contains invalid handoff evidence",
          );
      }
      const bindCheckpoint = async () =>
        modelCheckpoint
          ? {
              ...modelCheckpoint,
              summary: rebindForkArchiveSummary(
                modelCheckpoint.summary,
                seedEntries,
                options.targetSessionId,
                identity,
                await store.readSessionEntries(options.targetSessionId),
                modelCheckpoint.coveredMessageCount,
              ),
            }
          : undefined;
      const existingEvents = await store.readSession(options.targetSessionId);
      const forkMarkers = existingEvents.filter(
        (event): event is RuntimeSessionForkedEvent => event.kind === "session.forked",
      );
      const conflictingMarker = forkMarkers.find(
        (event) => event.data.parentSessionId !== options.sourceSessionId,
      );
      if (conflictingMarker) {
        throw runtimeForkConflict(
          `Runtime fork target ${options.targetSessionId} is already bound to parent ${conflictingMarker.data.parentSessionId}`,
        );
      }
      const existingStart = assertForkBootstrapStart(
        existingEvents,
        identity,
        options.targetSessionId,
        canonicalWorkDir,
        operationCreatedAt,
      );
      const importedCount = assertForkSeedPrefix(
        existingEvents,
        seedEntries,
        options.targetSessionId,
        identity,
        existingStart?.at,
      );
      assertRuntimeForkState(existingEvents, statePublication, options.targetSessionId, false);
      const completedMarker = forkMarkers.find((event) => event.data.sourceDigest !== undefined);
      if (completedMarker) {
        if (
          completedMarker.data.sourceDigest !== completion.sourceDigest ||
          completedMarker.data.messageCount !== completion.messageCount ||
          completedMarker.data.throughEventId !== sourceThroughEventId
        ) {
          throw runtimeForkConflict(
            `Runtime fork target ${options.targetSessionId} has a conflicting frozen seed`,
          );
        }
        if (
          completedMarker.runId !== identity.runId ||
          completedMarker.eventId !== identity.markerEventId
        ) {
          throw runtimeForkConflict(
            `Runtime fork target ${options.targetSessionId} has a conflicting canonical seed`,
          );
        }
        if (!existingStart || importedCount !== seedEntries.length) {
          throw runtimeForkConflict(
            `Runtime fork target ${options.targetSessionId} published an incomplete canonical seed`,
          );
        }
        projectedModelCheckpoint = await bindCheckpoint();
        assertRuntimeForkCheckpoint(
          existingEvents,
          identity,
          projectedModelCheckpoint,
          seedEntries,
        );
        assertRuntimeForkState(existingEvents, statePublication, options.targetSessionId, true);
        assertRuntimeForkPublicationOrder(
          existingEvents,
          identity,
          seedEntries,
          projectedModelCheckpoint,
          statePublication,
          completedMarker,
          options.targetSessionId,
        );
        await RuntimeRun.ensureForkTerminal(options, store, existingEvents, identity, writeGuard);
        return false;
      }

      const bootstrapAt = existingStart?.at ?? runtimeForkBootstrapAt(operationCreatedAt);
      const forkRun = await RuntimeRun.startDetached({
        sessionId: options.targetSessionId,
        workDir: canonicalWorkDir,
        runId: identity.runId,
        invocationId: identity.invocationId,
        runStartedEventId: identity.runStartedEventId,
        terminalEventId: identity.terminalEventId,
        agentSwarmAuthorization: existingStart
          ? existingStart.data.agentSwarmAuthorization
          : "none",
        now: () => new Date(bootstrapAt),
        store,
        writeGuard,
      });
      for (let index = importedCount; index < seedEntries.length; index += 1) {
        await forkRun.recordImportedSeedEntry(seedEntries[index]!, identity.seedEventId(index));
      }
      projectedModelCheckpoint = await bindCheckpoint();
      if (projectedModelCheckpoint) {
        const coveredEntries = forkCheckpointEntries(
          await store.readSession(options.targetSessionId),
          seedEntries,
          identity,
          projectedModelCheckpoint.coveredMessageCount,
        );
        await forkRun.recordCheckpoint({
          eventId: identity.checkpointEventId,
          checkpointId: identity.checkpointId,
          coveredEventCount: projectedModelCheckpoint.coveredMessageCount,
          sourceDigest: computeCheckpointSourceDigest(coveredEntries),
          throughEventId: coveredEntries.at(-1)!.eventId,
          summary: projectedModelCheckpoint.summary,
        });
      }
      // State is part of the published fork payload. Persist it before the marker so every
      // consumer that observes session.forked also observes history, checkpoint, and state.
      await RuntimeRun.ensureForkState(
        options.targetSessionId,
        statePublication,
        store,
        writeGuard,
        forkRun.requireOwnerFence(),
      );
      const publicationEvents = await store.readSession(options.targetSessionId);
      assertRuntimeForkCheckpoint(
        publicationEvents,
        identity,
        projectedModelCheckpoint,
        seedEntries,
      );
      assertRuntimeForkState(publicationEvents, statePublication, options.targetSessionId, true);
      assertRuntimeForkPublicationOrder(
        publicationEvents,
        identity,
        seedEntries,
        projectedModelCheckpoint,
        statePublication,
        undefined,
        options.targetSessionId,
      );
      await forkRun.recordSessionForked(
        options.sourceSessionId,
        sourceThroughEventId,
        completion,
        identity.markerEventId,
      );
      await forkRun.appendForkWorkflowEvents(options.workflowEvents ?? []);
      await forkRun.finish("completed");
      return true;
    }).catch((error: unknown) => {
      if (
        error instanceof SessionForkRuntimeConflictError ||
        !(error instanceof RuntimeEventStoreIntegrityError)
      ) {
        throw error;
      }
      throw new SessionForkRuntimeConflictError(error.message, "target_conflict", {
        cause: error,
      });
    });
  }

  private static async ensureForkTerminal(
    options: BootstrapRuntimeForkOptions,
    store: SqliteRuntimeEventStore,
    events: readonly RuntimeEvent[],
    identity: RuntimeForkBootstrapIdentity,
    writeGuard: RuntimeEventWriteGuard,
  ): Promise<void> {
    const terminal = events.find(
      (event): event is RuntimeRunTerminalEvent =>
        event.kind === "run.terminal" && event.runId === identity.runId,
    );
    if (terminal) {
      if (terminal.eventId !== identity.terminalEventId || terminal.data.status !== "completed") {
        throw runtimeForkConflict(
          `Runtime fork run ${identity.runId} has a conflicting terminal fact`,
        );
      }
      assertForkWorkflowEventsPublished(events, options.workflowEvents ?? [], identity.runId);
      return;
    }

    const started = events.find(
      (event): event is RuntimeRunStartedEvent =>
        event.kind === "run.started" && event.runId === identity.runId,
    );
    if (!started || started.eventId !== identity.runStartedEventId) {
      throw runtimeForkConflict(
        `Runtime fork run ${identity.runId} is missing its stable start fact`,
      );
    }
    const run = await RuntimeRun.startDetached({
      sessionId: options.targetSessionId,
      workDir: started.data.workDir,
      runId: identity.runId,
      invocationId: identity.invocationId,
      runStartedEventId: identity.runStartedEventId,
      terminalEventId: identity.terminalEventId,
      agentSwarmAuthorization: started.data.agentSwarmAuthorization,
      now: () => new Date(started.at),
      store,
      writeGuard,
    });
    await run.appendForkWorkflowEvents(options.workflowEvents ?? []);
    await run.finish("completed");
  }

  private async appendForkWorkflowEvents(events: readonly RuntimeEvent[]): Promise<void> {
    if (events.length === 0) return;
    for (const event of events) {
      if (event.sessionId !== this.sessionId || event.runId !== this.runId) {
        throw runtimeForkConflict(
          `Runtime fork workflow event ${event.eventId} is outside bootstrap run ${this.runId}`,
        );
      }
      if (!event.kind.startsWith("plan.")) {
        throw runtimeForkConflict(
          `Runtime fork workflow event ${event.eventId} is not a Plan fact`,
        );
      }
    }
    await this.appendBatch(events);
  }

  private static async ensureForkState(
    targetSessionId: string,
    publication: RuntimeForkStatePublication | undefined,
    store: SqliteRuntimeEventStore,
    writeGuard: RuntimeEventWriteGuard,
    ownerFence: RuntimeOwnerFence,
  ): Promise<void> {
    if (!publication) return;
    const existing = await store.readSessionEvent(targetSessionId, publication.eventId);
    if (existing) {
      if (
        existing.event.kind !== "session.state.committed" ||
        existing.event.at !== publication.at ||
        !isDeepStrictEqual(existing.event.data.patch, publication.patch)
      ) {
        throw new SessionForkRuntimeConflictError(
          `Runtime fork state event ${publication.eventId} is already bound to another payload`,
          "target_conflict",
        );
      }
      return;
    }
    await writeWithRuntimeEventGuard(
      writeGuard,
      () =>
        store.appendSessionState(targetSessionId, publication.patch, {
          eventId: publication.eventId,
          now: () => new Date(publication.at),
          ownerFence,
        }),
      `Runtime fork state publication ${publication.eventId}`,
      ownerFence,
    );
  }

  /**
   * Bridges Session writes that originate while no foreground Agent run is active
   * (for example a delivered subagent completion or an async hook wake-up). RuntimeEvent
   * remains the write-ahead source; Session is updated only through the short-lived run.
   */
  static async commitExternalMessages(
    session: RuntimeProjectionSession,
    messages: readonly Message[],
  ): Promise<boolean> {
    if (messages.length === 0) return true;
    const canonicalMessages = messages.map((message) => {
      const canonical = canonicalizeRuntimeMessage(message);
      assertRuntimeCommittedMessage(canonical);
      return canonical;
    });
    const capability = session.runtimeEventCapability;
    if (!capability) return false;
    const store = runtimeEventStoreFromCapability(capability);
    if (!(await store.readSessionManifest(session.id))) return false;
    const run = await RuntimeRun.start({ capability, agentSwarmAuthorization: "none" });
    await run.run(() => run.commitMessages(session, canonicalMessages));
    return true;
  }

  /**
   * Exactly-once variant for host-owned message IDs. A retry first reuses the canonical
   * message fact, repairing only its in-memory projection instead of appending a duplicate.
   */
  static async commitExternalMessageOnce(
    session: RuntimeProjectionSession,
    eventId: string,
    message: Message,
  ): Promise<CommitReceipt | undefined> {
    const canonicalMessage = canonicalizeRuntimeMessage(message);
    assertRuntimeCommittedMessage(canonicalMessage);
    const capability = session.runtimeEventCapability;
    if (!capability) return undefined;
    const store = runtimeEventStoreFromCapability(capability);
    if (!(await store.readSessionManifest(session.id))) return undefined;
    const sessionKey = runtimeSessionKey(store.storageRoot, session.workDir, session.id);
    return serializeExternalMessageCommit(sessionKey, eventId, async () => {
      const existing = await store.readSessionEvent(session.id, eventId);
      if (existing) {
        if (
          existing.event.kind !== "message.committed" ||
          !isDeepStrictEqual(existing.event.data.message, canonicalMessage)
        ) {
          throw new Error(`Runtime event ID ${eventId} is already bound to another payload`);
        }
        const persisted = await writeWithRuntimeEventGuard(
          session,
          (ownerFence) => store.append(existing.event, { ownerFence }),
          `Runtime external message ${eventId}`,
        );
        await session.commitRuntimeProjectionBatch([persisted]);
        return runtimeCommitReceipt(persisted);
      }
      const run = await RuntimeRun.start({ capability, agentSwarmAuthorization: "none" });
      return run.run(() => run.commitMessageOnce(session, eventId, canonicalMessage));
    });
  }

  async readModelHistory(includeEventIds = false): Promise<Message[]> {
    const snapshot = await readRuntimeModelHistorySnapshot(this.store, this.sessionId, {
      includeEventIds,
    });
    return snapshot.messages;
  }

  /** The only archive mutation gate: the fact and transition commit precedes replay. */
  async prepareToolResultProjections(options: {
    stepNumber: number;
    tools: readonly ToolDefinition[];
  }): Promise<void> {
    if (
      !this.toolResultArchiveAvailable ||
      !options.tools.some((tool) => tool.name === "archive_read" || tool.name === "read_file")
    )
      return;
    this.assertOpen();
    const { entries } = await this.store.readSessionEntriesOfKinds(
      this.sessionId,
      RUNTIME_HISTORY_EVENT_KINDS,
    );
    const events = entries.map((entry) => entry.event);
    const history = materializeRuntimeHistoryEntries(events);
    const plans = planToolResultProjections(events, history, this.runId, options.stepNumber);
    for (const plan of plans) {
      await this.append({
        ...this.base(createRuntimeEventId("tool-result-projection"), false, "internal"),
        kind: "tool.result.projection.recorded",
        refs: { toolCallId: plan.source.refs.toolCallId },
        data: {
          sourceEventId: plan.source.eventId,
          sourceProjectionSha256: toolResultProjectionSha256(plan.source.data.projection),
          projection: plan.projection,
          reason: plan.reason,
          ...(plan.supersededByToolCallId
            ? { supersededByToolCallId: plan.supersededByToolCallId }
            : {}),
        },
      });
    }
  }

  async readContextCompactionBoundary(): Promise<RequestContextFacts["compaction"]> {
    const snapshot = await readRuntimeModelHistorySnapshot(this.store, this.sessionId);
    return snapshot.latestCompaction;
  }

  /** True only when this run owns the Session's canonical workspace and durable store. */
  claimsSession(session: RuntimeProjectionSession): boolean {
    if (!this.runtimeCapability || this.runtimeCapability.writeGuard !== session) return false;
    try {
      assertIssuedEngineRuntimeCapability(this.runtimeCapability);
      return (
        this.runtimeCapability.sessionId === session.id &&
        this.runtimeCapability.runtimeAuthority === this.store &&
        canonicalizeWorkspacePath(session.workDir) === this.canonicalWorkDir
      );
    } catch {
      return false;
    }
  }

  /** Allows a nested live run to inherit the same narrow Session write capability. */
  get runtimeEventWriteGuard(): EngineRuntimeWriteGuard | undefined {
    return this.runtimeCapability?.writeGuard;
  }

  async readModelHistoryEntries(): Promise<RuntimeHistoryProjectionEntry[]> {
    const { materializeRuntimeHistoryEntries } =
      await import("@pico/runtime/session-runtime-read-model");
    const { entries } = await this.store.readSessionEntriesOfKinds(
      this.sessionId,
      RUNTIME_HISTORY_EVENT_KINDS,
    );
    return materializeRuntimeHistoryEntries(
      entries.map(({ event }) => event),
      new Map(entries.map(({ event, sequence }) => [event.eventId, sequence])),
    );
  }

  /** Raw model-message facts for Session/UI projection, intentionally without checkpoint replacement. */
  async readSessionProjectionEntries(): Promise<RuntimeHistoryProjectionEntry[]> {
    const { entries } = await this.store.readSessionEntriesOfKinds(
      this.sessionId,
      RUNTIME_MODEL_MESSAGE_EVENT_KINDS,
    );
    return projectRuntimeSessionMessageEntries(entries.map(({ event }) => event));
  }

  /**
   * 查找最后一个正常的压缩 checkpoint，用于滚动摘要增量更新。
   * Fork bootstrap 是已复制上下文的载体，不作为下一次滚动摘要的增量基线。
   *
   * 票 04:末条 context.checkpoint.recorded 经 by_kind 索引点查,不再全量读——
   * 原反向扫描在遇到首个 checkpoint 事件时必然返回(值或 undefined),因此末条
   * 单点判定与全量口径等价。
   */
  async findLastCompactionCheckpoint(): Promise<LastCompactionCheckpoint | undefined> {
    const lastCheckpoint = await this.store.readLastSessionEntryOfKind(
      this.sessionId,
      "context.checkpoint.recorded",
    );
    if (!lastCheckpoint || lastCheckpoint.event.kind !== "context.checkpoint.recorded") {
      return undefined;
    }
    const data = lastCheckpoint.event.data;
    if (lastCheckpoint.event.runId.startsWith(RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX)) return undefined;
    const content = data.summary.content;
    if (!isValidStoredCompactionSummary(content, data.summary.providerData?.["picoSummaryFormat"]))
      return undefined;
    // 用结构化标签精确定位正文边界。
    const startIdx = content.indexOf(COMPACTION_SUMMARY_OPEN_TAG);
    const endIdx = content.indexOf(COMPACTION_SUMMARY_CLOSE_TAG);
    // 标签缺失时返回 undefined，避免把 REFERENCE-ONLY 包装当 previousSummary 喂模型。
    if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) return undefined;
    const summaryText = content.slice(startIdx + COMPACTION_SUMMARY_OPEN_TAG.length, endIdx).trim();
    const entries = await this.store.readSessionEntries(this.sessionId);
    if (
      !validateStoredCompactionEvidence(
        data.summary,
        entries.map(({ event }) => event),
        {
          sessionId: this.sessionId,
          throughEventId: data.throughEventId,
          ...(data.previousCheckpointId ? { previousCheckpointId: data.previousCheckpointId } : {}),
        },
        new Map(entries.map(({ event, sequence }) => [event.eventId, sequence])),
      )
    )
      return undefined;
    const evidence = data.summary.providerData?.[HANDOFF_EVIDENCE_METADATA_KEY];
    if (!isCompactionEvidenceMetadata(evidence)) return undefined;
    return {
      checkpointId: data.checkpointId,
      summaryText,
      summaryFormat: SECTIONED_SUMMARY_FORMAT,
      evidence,
    };
  }

  async resolveCompactionEvidenceReferences(
    input: CompactionEvidenceResolveRequest,
  ): Promise<CompactionEvidenceMetadata | undefined> {
    if (input.sessionId !== this.sessionId) return undefined;
    return resolveCompactionEvidenceReferences(
      await this.store.readSessionEntries(this.sessionId),
      input,
    );
  }

  run<Result>(execute: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
    const context: RuntimeRunContext = { run: this, active: true };
    liveRuntimeRuns.add(runtimeRunLiveKey(this.sessionId, this.runId));
    return runtimeRunContext.run(context, async () => {
      try {
        const result = await execute();
        await this.finish("completed");
        return result;
      } catch (error) {
        const status: RuntimeTerminalStatus =
          signal?.aborted || isAbortError(error) ? "cancelled" : "failed";
        try {
          await this.finish(status, runtimeFailureReason(error));
        } catch (finishError) {
          // Preserve the run's own failure first: the terminal fact is recoverable, so a vague
          // aggregate message must not erase what actually failed (abort, provider error, or a
          // tool dispatched without its result). The next admission reconciles this run from its
          // durable facts and seals it as interrupted.
          throw new AggregateError(
            [error, finishError],
            `Agent run failed: ${describeRuntimeError(error)}. Its canonical terminal fact could not be persisted (${describeRuntimeError(finishError)}); the next session admission reconciles the run from its durable facts.`,
            { cause: finishError },
          );
        }
        throw error;
      } finally {
        context.active = false;
        liveRuntimeRuns.delete(runtimeRunLiveKey(this.sessionId, this.runId));
      }
    });
  }

  async recordTurnStarted(turn: number): Promise<void> {
    this.assertOpen();
    this.turnId = `turn:${this.runId}:${turn}`;
    this.stepId = `step:${this.runId}:${turn}`;
  }

  async commitMessages(
    session: RuntimeProjectionSession,
    messages: readonly Message[],
  ): Promise<void> {
    if (messages.length === 0) return;
    this.assertSession(session);
    this.assertOpen();
    const canonicalMessages = messages.map((message) => canonicalizeRuntimeMessage(message));
    let batch = this.pendingMessageCommitBatch;
    if (batch) {
      if (!isDeepStrictEqual(batch.messages, canonicalMessages)) {
        throw new Error(
          `Runtime run ${this.runId} must retry its pending message batch before committing different messages`,
        );
      }
    } else {
      const consumedByToolCallId = new Map<string, number>();
      const toolOperationVersionByEventId = new Map<string, number>();
      const events = canonicalMessages.map((canonicalMessage) => {
        const toolCallId = canonicalMessage.toolCallId;
        if (toolCallId) {
          const consumed = consumedByToolCallId.get(toolCallId) ?? 0;
          const registered = this.pendingToolResults.get(toolCallId)?.[consumed];
          if (!registered) {
            throw new Error(
              `Runtime ToolResult ${toolCallId} must be registered as tool.result.recorded before commit`,
            );
          }
          if (!isDeepStrictEqual(canonicalMessage, registered.message)) {
            throw new Error(
              `Registered Runtime tool result ${toolCallId} must be committed with its canonical projection`,
            );
          }
          consumedByToolCallId.set(toolCallId, consumed + 1);
          if (registered.operationVersion !== undefined) {
            toolOperationVersionByEventId.set(
              registered.event.eventId,
              registered.operationVersion,
            );
          }
          return registered.event;
        }
        return this.messageCommittedEvent(createRuntimeEventId("message"), canonicalMessage);
      });
      batch = {
        messages: structuredClone(canonicalMessages),
        events,
        consumedByToolCallId,
        toolOperationVersionByEventId,
      };
      this.pendingMessageCommitBatch = batch;
    }

    const persisted = await this.persistMessageEvents(
      batch.events,
      batch.toolOperationVersionByEventId,
    );
    await session.commitRuntimeProjectionBatch(persisted);
    for (const [toolCallId, consumed] of batch.consumedByToolCallId) {
      const queue = this.pendingToolResults.get(toolCallId);
      if (!queue) continue;
      queue.splice(0, consumed);
      if (queue.length === 0) this.pendingToolResults.delete(toolCallId);
    }
    this.pendingMessageCommitBatch = undefined;
  }

  async commitMessageOnce(
    session: RuntimeProjectionSession,
    eventId: string,
    message: Message,
  ): Promise<CommitReceipt> {
    this.assertSession(session);
    this.assertOpen();
    const canonicalMessage = canonicalizeRuntimeMessage(message);
    assertRuntimeCommittedMessage(canonicalMessage);
    const existing = await this.store.readSessionEvent(session.id, eventId);
    if (existing) {
      if (
        existing.event.kind !== "message.committed" ||
        !isDeepStrictEqual(existing.event.data.message, canonicalMessage)
      ) {
        throw new Error(`Runtime event ID ${eventId} is already bound to another payload`);
      }
      const persisted = await this.append(existing.event);
      await session.commitRuntimeProjectionBatch([persisted]);
      return runtimeCommitReceipt(persisted);
    }
    const event = this.messageCommittedEvent(eventId, canonicalMessage);
    const persisted = await this.append(event);
    await session.commitRuntimeProjectionBatch([persisted]);
    return runtimeCommitReceipt(persisted);
  }

  /** Writes one immutable, usage-free message from a fork's frozen Session seed. */
  private async recordImportedMessage(
    source: Message,
    eventId = createRuntimeEventId("fork-message"),
  ): Promise<void> {
    this.assertOpen();
    const message = canonicalizeRuntimeMessage(stripMessageUsage(source));
    assertRuntimeCommittedMessage(message);
    const refs = this.refs();
    await this.append({
      ...this.base(eventId),
      ...(refs ? { refs } : {}),
      kind: "message.committed",
      data: { message },
    });
  }

  /** Imports one frozen v5 fact without degrading a ToolResult or rebuilding transcript data. */
  private async recordImportedSeedEntry(
    source: RuntimeSessionForkSeedEntry,
    eventId = createRuntimeEventId("fork-history"),
  ): Promise<void> {
    this.assertOpen();
    if (source.kind === "transcript") {
      await this.recordImportedTranscriptEvent(source.event, eventId);
      return;
    }
    if (source.event.kind === "message.committed") {
      await this.recordImportedMessage(source.event.data.message, eventId);
      return;
    }
    const event: RuntimeToolResultRecordedEvent = rebindToolResultArchive({
      ...this.base(eventId),
      refs: {
        ...(this.refs() ?? {}),
        toolCallId: source.event.refs.toolCallId,
        ...(source.event.refs.evidence
          ? { evidence: structuredClone(source.event.refs.evidence) }
          : {}),
      },
      kind: "tool.result.recorded",
      data: structuredClone(source.event.data),
    });
    assertRuntimeEvent(event);
    await this.append(event);
  }

  private async recordImportedTranscriptEvent(
    source: DurableTranscriptEvent,
    eventId: string,
  ): Promise<void> {
    this.assertOpen();
    assertDurableTranscriptEvent(source);
    const event: DurableRuntimeTranscriptEventRecordedEvent = {
      ...this.base(eventId, false, "transcript"),
      kind: "transcript.event.recorded",
      data: { event: structuredClone(source) },
    };
    assertRuntimeEvent(event);
    await this.append(event);
  }

  /** Records an audit-only child-agent message without changing the parent model context. */
  async recordTranscriptMessage(message: Message): Promise<void> {
    this.assertOpen();
    const canonicalMessage = canonicalizeRuntimeMessage(message);
    assertRuntimeCommittedMessage(canonicalMessage);
    const refs = this.refs();
    await this.append({
      ...this.base(createRuntimeEventId("transcript-message"), true, "transcript"),
      ...(refs ? { refs } : {}),
      kind: "message.committed",
      data: { message: canonicalMessage },
    });
  }

  async recordToolGroupLoaded(groupId: string, toolNames: readonly string[]): Promise<void> {
    this.assertOpen();
    await this.append({
      ...this.base(createRuntimeEventId("tool-group"), true, "internal"),
      kind: "tool.group.loaded",
      data: { groupId, toolNames: [...toolNames] },
    });
  }

  async recordToolStarted(
    toolCallId: string,
    toolName: string,
    argumentsJson: string,
    context?: ToolExecutionContext,
  ): Promise<void> {
    this.assertOpen();
    const audit = buildToolArgumentAudit(argumentsJson, context?.argumentRedactionSecrets);
    const event: RuntimeToolStartedEvent = {
      ...this.base(createRuntimeEventId("tool-started"), true, "internal"),
      refs: {
        ...this.refs({ toolCallId }),
        ...(context?.parentToolCallId ? { parentToolCallId: context.parentToolCallId } : {}),
        ...(context?.step ? { stepId: context.step.id } : {}),
      },
      kind: "tool.started",
      data: {
        toolName,
        argumentsHash: createHash("sha256").update(argumentsJson).digest("hex"),
        ...audit,
        recoveryMode: context?.recoveryPolicy?.mode ?? "never_auto_retry",
        ...(context?.recoveryPolicy?.key ? { recoveryKey: context.recoveryPolicy.key } : {}),
        ...(context?.origin ? { origin: context.origin } : {}),
      },
    };
    // Audit refusals above prove no write was attempted. From this point on,
    // even a similarly typed error is a commit failure with uncertain effects.
    const prepared = await this.writeCanonicalEvent((ownerFence) =>
      this.store.prepareToolOperation({
        dispatchEvent: event,
        toolCallId,
        ownerFence,
      }),
    ).catch((error: unknown) => {
      throw error instanceof ToolCommitBoundaryError
        ? error
        : new ToolCommitBoundaryError("T1", error);
    });
    if (!prepared.events.at(-1)?.inserted) {
      throw new RuntimeEventStoreIntegrityError(
        `Runtime tool operation ${toolCallId} was already prepared; refusing uncertain side-effect retry`,
      );
    }
    if (prepared.operation.state !== "prepared") {
      throw new Error(
        `Runtime tool operation ${toolCallId} is already settled; refusing duplicate execution`,
      );
    }
    this.toolOperations.set(toolCallId, prepared.operation);
  }

  async assertNoUnresolvedToolEffects(): Promise<void> {
    const events = await this.store.readSession(this.sessionId);
    const resolved = toolRecoveryResolutions(events);
    const pending = events.filter(
      (event) =>
        event.kind === "tool.result.recorded" &&
        event.data.recovery?.classification === "indeterminate" &&
        !resolved.has(event.eventId),
    );
    if (pending.length > 0)
      throw new Error(
        `Unresolved tool effects require host evidence before model dispatch: ${pending.map((event) => event.refs?.toolCallId).join(", ")}`,
      );
  }

  async resolveToolRecovery(
    input: {
      readonly recoveryEventId: string;
      readonly outcome: "effects_verified" | "not_dispatched_verified";
      readonly evidenceUri: string;
      readonly summary: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.resolveToolRecoveryAtBoundary(input, signal);
  }

  private async resolveToolRecoveryAtBoundary(
    input: Parameters<RuntimeRun["resolveToolRecovery"]>[0],
    signal?: AbortSignal,
    assertBinding?: () => void,
  ): Promise<void> {
    this.assertOpen();
    return serializeExternalMessageCommit(
      `tool-recovery:${this.canonicalWorkDir}:${this.sessionId}`,
      input.recoveryEventId,
      async () => {
        signal?.throwIfAborted();
        if (!input.evidenceUri.trim() || !input.summary.trim())
          throw new Error("Tool recovery requires explicit evidence and a summary");
        const events = await this.store.readSession(this.sessionId);
        const recovery = events.find((event) => event.eventId === input.recoveryEventId);
        if (
          recovery?.kind !== "tool.result.recorded" ||
          recovery.data.recovery?.classification !== "indeterminate"
        )
          throw new Error(
            "Tool recovery resolution must reference an indeterminate fact in this Session",
          );
        const resolved = toolRecoveryResolutions(events).get(input.recoveryEventId);
        if (resolved) {
          if (!isDeepStrictEqual(resolved.data, input))
            throw new RuntimeEventStoreIntegrityError(
              "Tool recovery already has a different verified resolution",
            );
          return;
        }
        signal?.throwIfAborted();
        await this.append(
          {
            ...this.base(
              `tool-recovery-resolution:${createHash("sha256").update(input.recoveryEventId).digest("hex")}`,
              true,
              "internal",
            ),
            kind: "tool.recovery.resolved",
            data: { ...input },
          },
          signal,
          assertBinding,
        );
      },
    );
  }

  /** Reconcile by a current host binding's evidence probe, never by tool replay. */
  async reconcileToolRecovery(input: {
    readonly recoveryEventId: string;
    readonly registry: RuntimeToolRegistry;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ToolRecoveryProbeResult> {
    this.assertOpen();
    const park = (reason: string): ToolRecoveryProbeResult => ({ outcome: "park", reason });
    if (input.signal?.aborted) return park("Recovery probe was cancelled");
    const events = await this.store.readSession(this.sessionId);
    const recovery = events.find((event) => event.eventId === input.recoveryEventId);
    if (
      recovery?.kind !== "tool.result.recorded" ||
      recovery.data.recovery?.classification !== "indeterminate"
    )
      throw new RuntimeEventStoreIntegrityError("Recovery probe requires an indeterminate fact");
    const priorResolution = toolRecoveryResolutions(events).get(recovery.eventId);
    if (priorResolution) return { ...priorResolution.data };
    const starts = events.filter(
      (event): event is RuntimeToolStartedEvent =>
        event.kind === "tool.started" &&
        event.runId === recovery.runId &&
        event.refs?.toolCallId === recovery.refs.toolCallId,
    );
    if (starts.length !== 1 || starts[0]!.data.toolName !== recovery.data.toolName)
      throw new RuntimeEventStoreIntegrityError("Recovery probe has no unique matching T1");
    const started = starts[0]!;
    assertRuntimeEvent(started);
    const operation = await this.store.readToolOperation(
      this.sessionId,
      recovery.runId,
      recovery.refs.toolCallId,
    );
    if (
      !operation ||
      operation.preparedEventId !== started.eventId ||
      operation.toolName !== started.data.toolName ||
      operation.argumentsHash !== started.data.argumentsHash
    )
      throw new RuntimeEventStoreIntegrityError(
        "Recovery probe T1 journal identity does not match",
      );
    const { argumentsJson, argumentsRedacted, recoveryMode, recoveryKey } = started.data;
    if (recoveryMode !== "reconcile" && recoveryMode !== "reattach")
      return park("Tool recovery contract does not permit evidence probes");
    if (!recoveryKey) return park("Committed evidence-probe contract has no recovery key");
    const { registry } = input;
    const step = registry.captureStep?.(randomUUID(), [started.data.toolName]);
    const policy = registry.getRecoveryPolicy?.(started.data.toolName, step);
    if (policy?.mode !== recoveryMode || policy.key !== recoveryKey || !policy.reconcile)
      return park("Current tool recovery binding differs from the committed contract");
    let result: ToolRecoveryProbeResult;
    try {
      input.signal?.throwIfAborted();
      result = await policy.reconcile(
        Object.freeze({
          sessionId: this.sessionId,
          runId: started.runId,
          toolCallId: recovery.refs.toolCallId,
          toolName: started.data.toolName,
          argumentsJson,
          argumentsRedacted,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      );
    } catch {
      // Do not persist a probe's exception message, which may contain credentials.
      return park("Recovery probe failed or was cancelled; effects remain unresolved");
    }
    if (input.signal?.aborted) return park("Recovery probe was cancelled");
    const bindingChanged = new Error("Tool recovery binding changed while probing");
    const assertBinding = () => {
      const currentPolicy = registry.getRecoveryPolicy?.(started.data.toolName);
      const currentBinding = registry.getRecoveryPolicy?.(started.data.toolName, step);
      if (
        currentPolicy?.mode !== policy.mode ||
        currentPolicy.key !== policy.key ||
        currentPolicy.reconcile !== policy.reconcile ||
        currentBinding?.key !== policy.key
      )
        throw bindingChanged;
    };
    try {
      assertBinding();
    } catch {
      return park(bindingChanged.message);
    }
    if (result?.outcome === "park") return park(result.reason || "Recovery probe has no evidence");
    if (
      (result?.outcome !== "effects_verified" && result?.outcome !== "not_dispatched_verified") ||
      typeof result.evidenceUri !== "string" ||
      !result.evidenceUri.trim() ||
      typeof result.summary !== "string" ||
      !result.summary.trim()
    )
      return park("Recovery probe returned no verifiable evidence");
    try {
      await this.resolveToolRecoveryAtBoundary(
        {
          recoveryEventId: recovery.eventId,
          outcome: result.outcome,
          evidenceUri: result.evidenceUri,
          summary: result.summary,
        },
        input.signal,
        assertBinding,
      );
    } catch (error) {
      if (input.signal?.aborted) return park("Recovery probe was cancelled");
      if (error === bindingChanged) return park(bindingChanged.message);
      throw error;
    }
    return result;
  }

  /** Child observations settle durably before crossing back into the code sandbox. */
  async executeNestedTool(
    call: ToolCall,
    registry: RuntimeToolRegistry,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    this.assertOpen();
    if (!context.parentToolCallId) throw new Error("Nested tool requires a parentToolCallId");
    let dispatched = false;
    let committedCall = call;
    const recoveryPolicy =
      context.recoveryPolicy ?? registry.getRecoveryPolicy?.(call.name, context.step);
    const nestedContext: ToolExecutionContext = {
      ...context,
      origin: "code_mode",
      ...(recoveryPolicy ? { recoveryPolicy } : {}),
      beforeDispatch: async (finalCall) => {
        await this.recordToolStarted(
          finalCall.id,
          finalCall.name,
          finalCall.arguments,
          nestedContext,
        );
        dispatched = true;
        committedCall = finalCall;
      },
    };
    let rawResult: ToolResult;
    try {
      rawResult = await runWithRuntimeToolCall(call.id, () =>
        registry.execute(call, nestedContext),
      );
    } catch (error) {
      // A cell-local cancellation may leave the parent Turn signal live. Once T1
      // exists, an absent outcome must stop inference, not become a catchable cell
      // diagnostic. Keep the prepared operation for conservative recovery.
      if (dispatched && !(error instanceof ToolCommitBoundaryError)) {
        throw new ToolCommitBoundaryError("T2", error);
      }
      throw error;
    }
    let result: ToolResult;
    try {
      result = context.sanitizeResult?.(rawResult) ?? rawResult;
    } catch (error) {
      throw new ToolCommitBoundaryError("T2", error);
    }
    const built = buildRuntimeToolResultInput(
      call,
      result,
      result.output,
      dispatched ? (result.isError ? "failed" : "succeeded") : "rejected",
      getRuntimeRunDiagnostics(),
    );
    const event: RuntimeToolResultRecordedEvent = {
      ...this.base(createRuntimeEventId("nested-tool-result"), false, "internal"),
      refs: {
        ...this.refs({ toolCallId: call.id }),
        toolCallId: call.id,
        parentToolCallId: context.parentToolCallId,
        ...(context.step ? { stepId: context.step.id } : {}),
      },
      kind: "tool.result.recorded",
      data: {
        toolName: call.name,
        origin: "code_mode",
        status: built.input.status,
        body: built.input.body,
        projection: built.input.projection,
        ...(built.input.executionFacts ? { executionFacts: built.input.executionFacts } : {}),
      },
    };
    try {
      const operation = this.toolOperations.get(call.id);
      if (dispatched && operation) {
        const settled = await this.settleToolResult(event, operation.version);
        this.toolOperations.set(call.id, settled.operation);
      } else {
        await this.append(event);
      }
      // T2's delivery boundary includes host notification. A notification failure
      // cannot undo the settled fact or look like an ordinary retryable tool error.
      await context.onCommittedResult?.(committedCall, built.envelope);
    } catch (error) {
      throw new ToolCommitBoundaryError("T2", error);
    }
    return built.input.body.storage === "inline"
      ? { ...result, output: built.input.body.content, isError: built.input.status !== "succeeded" }
      : result;
  }

  async recordTranscriptToolStarts(
    session: RuntimeProjectionSession,
    toolCalls: readonly ToolCall[],
  ): Promise<readonly CanonicalTranscriptToolStart[]> {
    if (toolCalls.length === 0) return [];
    this.assertSession(session);
    this.assertOpen();
    const refs = this.refs();
    return session.recordRuntimeTranscriptToolStarts({
      invocationId: this.invocationId,
      runId: this.runId,
      turnId: this.turnId,
      createdAt: this.now().getTime(),
      toolCalls,
      ...(refs ? { refs } : {}),
    });
  }

  /**
   * Persists one complete child-agent ToolResult batch in Provider order
   * without changing the parent Session model projection.
   */
  async recordTranscriptToolResults(
    inputs: readonly ToolResultEnvelopeInput[],
  ): Promise<readonly Message[]> {
    this.assertOpen();
    if (inputs.length === 0) return [];
    const events = inputs.map((input): RuntimeToolResultRecordedEvent => {
      const canonical = canonicalizeRuntimeToolResultInput(input);
      const event: RuntimeToolResultRecordedEvent = {
        ...this.base(createRuntimeEventId("transcript-tool-result"), true, "transcript"),
        refs: {
          ...(this.refs() ?? {}),
          toolCallId: canonical.toolCallId,
          ...(canonical.evidence ? { evidence: canonical.evidence } : {}),
        },
        kind: "tool.result.recorded",
        data: {
          toolName: canonical.toolName,
          status: canonical.status,
          body: canonical.body,
          projection: canonical.projection,
          ...(canonical.executionFacts ? { executionFacts: canonical.executionFacts } : {}),
        },
      };
      assertRuntimeEvent(event);
      return event;
    });
    const messages = events.map(projectRuntimeToolResultMessage);
    for (const event of events) {
      const operation = this.toolOperations.get(event.refs.toolCallId);
      if (!operation && event.data.status === "rejected") {
        await this.append(event);
        continue;
      }
      if (!operation || operation.state !== "prepared") {
        throw new Error(
          `Runtime transcript ToolResult ${event.refs.toolCallId} has no prepared operation`,
        );
      }
      const settled = await this.settleToolResult(event, operation.version);
      this.toolOperations.set(event.refs.toolCallId, settled.operation);
    }
    return structuredClone(messages);
  }

  registerToolResult(input: ToolResultEnvelopeInput): Message {
    return this.registerToolResultInternal(input, false);
  }

  registerUndispatchedToolResult(input: ToolResultEnvelopeInput): Message {
    return this.registerToolResultInternal(input, true);
  }

  registerProtocolClosureToolResult(input: ToolResultEnvelopeInput): Message {
    const operation = this.toolOperations.get(input.toolCallId);
    if (operation?.state === "settled") {
      throw new RuntimeEventStoreIntegrityError(
        `Runtime ToolResult ${input.toolCallId} is already settled`,
      );
    }
    return this.registerToolResultInternal(input, operation === undefined);
  }

  private registerToolResultInternal(
    input: ToolResultEnvelopeInput,
    allowUndispatched: boolean,
  ): Message {
    this.assertOpen();
    const canonical = canonicalizeRuntimeToolResultInput(input);
    const operation = this.toolOperations.get(canonical.toolCallId);
    if (!allowUndispatched && operation?.state !== "prepared") {
      throw new RuntimeEventStoreIntegrityError(
        `Runtime ToolResult ${canonical.toolCallId} has no prepared tool operation`,
      );
    }
    if (allowUndispatched && operation) {
      throw new RuntimeEventStoreIntegrityError(
        `Runtime ToolResult ${canonical.toolCallId} is dispatched and cannot use the undispatched path`,
      );
    }
    const original: RuntimeToolResultRecordedEvent = {
      ...this.base(createRuntimeEventId("tool-result")),
      refs: {
        ...(this.refs() ?? {}),
        toolCallId: canonical.toolCallId,
        ...(canonical.evidence ? { evidence: canonical.evidence } : {}),
      },
      kind: "tool.result.recorded",
      data: {
        toolName: canonical.toolName,
        status: canonical.status,
        body: canonical.body,
        projection: canonical.projection,
        ...(canonical.executionFacts ? { executionFacts: canonical.executionFacts } : {}),
      },
    };
    const event = original;
    assertRuntimeEvent(event);
    const message = projectRuntimeModelMessage(event);
    if (!message) {
      throw new Error(`Runtime tool result ${canonical.toolCallId} has no model projection`);
    }
    const queue = this.pendingToolResults.get(canonical.toolCallId) ?? [];
    queue.push({
      event,
      message,
      ...(operation?.state === "prepared" ? { operationVersion: operation.version } : {}),
    });
    this.pendingToolResults.set(canonical.toolCallId, queue);
    return structuredClone(message);
  }

  async recordApprovalRequested(
    approvalId: string,
    toolCallId: string,
    toolName: string,
  ): Promise<void> {
    this.assertOpen();
    const refs = this.refs({ toolCallId });
    const event: RuntimeApprovalRequestedEvent = {
      ...this.base(createRuntimeEventId("approval-requested"), true, "internal"),
      ...(refs ? { refs } : {}),
      kind: "approval.requested",
      data: { approvalId, toolName },
    };
    await this.append(event);
  }

  async recordApprovalSettled(
    approvalId: string,
    decision: "approved" | "rejected",
  ): Promise<void> {
    this.assertOpen();
    const event: RuntimeApprovalSettledEvent = {
      ...this.base(createRuntimeEventId("approval-settled"), true, "internal"),
      kind: "approval.settled",
      data: { approvalId, decision },
    };
    await this.append(event);
  }

  async recordRecall(trace: MemoryRecallTrace): Promise<string> {
    this.assertOpen();
    const eventId = createRuntimeEventId("memory-recall");
    await this.append({
      ...this.base(eventId, false, "internal"),
      kind: "memory.recall.recorded",
      visibility: "internal",
      data: structuredClone(trace),
    });
    return eventId;
  }

  async recordModelCallStarted(options: RuntimeModelCallStartedOptions): Promise<void> {
    this.assertOpen();
    const refs = this.refs({ providerCallId: options.providerCallId });
    await this.append({
      ...this.base(createRuntimeEventId("model-call-started"), true, "internal"),
      ...(refs ? { refs } : {}),
      kind: "model.call.started",
      data: options,
    });
  }

  async recordModelCallSettled(options: RuntimeModelCallSettledOptions): Promise<void> {
    this.assertOpen();
    const refs = this.refs({ providerCallId: options.providerCallId });
    await this.append({
      ...this.base(createRuntimeEventId("model-call-settled"), true, "internal"),
      ...(refs ? { refs } : {}),
      kind: "model.call.settled",
      data: {
        providerCallId: options.providerCallId,
        ...(options.logicalCallId !== undefined ? { logicalCallId: options.logicalCallId } : {}),
        ...(options.retryAttempt !== undefined ? { retryAttempt: options.retryAttempt } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        ...(options.attemptCoverage !== undefined
          ? { attemptCoverage: options.attemptCoverage }
          : {}),
        status: options.status,
        latencyMs: options.latencyMs,
        ...(options.usage !== undefined ? { usage: options.usage } : {}),
        ...(options.costCNY !== undefined ? { costCNY: options.costCNY } : {}),
        ...(options.costStatus !== undefined ? { costStatus: options.costStatus } : {}),
        ...(options.error !== undefined ? { error: options.error } : {}),
      },
    });
  }

  async recordCheckpoint(options: RuntimeCheckpointOptions): Promise<void> {
    this.assertOpen();
    const event: RuntimeCheckpointRecordedEvent = {
      ...this.base(options.eventId ?? createRuntimeEventId("context-checkpoint"), true, "internal"),
      kind: "context.checkpoint.recorded",
      data: {
        checkpointId: options.checkpointId,
        coveredEventCount: options.coveredEventCount,
        sourceDigest: options.sourceDigest,
        throughEventId: options.throughEventId,
        ...(options.memoryExtractionBoundary
          ? { memoryExtractionBoundary: structuredClone(options.memoryExtractionBoundary) }
          : {}),
        summary: structuredClone(options.summary),
        ...(options.previousCheckpointId
          ? { previousCheckpointId: options.previousCheckpointId }
          : {}),
      },
    };
    const entries = await this.store.readSessionEntries(this.sessionId);
    const existingIndex = entries.findIndex(
      ({ event: persisted }) => persisted.eventId === event.eventId,
    );
    const sourceEntries = existingIndex < 0 ? entries : entries.slice(0, existingIndex);
    const events = sourceEntries.map(({ event: source }) => source);
    const sequences = new Map(
      sourceEntries.map(({ event: source, sequence }) => [source.eventId, sequence]),
    );
    const forkBootstrap = this.runId.startsWith(RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX);
    if (
      !isValidStoredCompactionSummary(
        options.summary.content,
        options.summary.providerData?.picoSummaryFormat,
      )
    )
      throw new RuntimeEventStoreIntegrityError(
        "Runtime checkpoint contains an invalid sectioned summary",
      );
    const covered = materializeRuntimeHistoryEntries(events, sequences).slice(
      0,
      options.coveredEventCount,
    );
    if (
      !Number.isSafeInteger(options.coveredEventCount) ||
      options.coveredEventCount <= 0 ||
      covered.length !== options.coveredEventCount ||
      covered.at(-1)?.eventId !== options.throughEventId ||
      covered.at(-1)?.compactionBoundarySafe === false ||
      computeCheckpointSourceDigest(covered) !== options.sourceDigest
    )
      throw new RuntimeEventStoreIntegrityError(
        "Runtime checkpoint has an invalid source boundary or digest",
      );
    const last = events.findLast((source) => source.kind === "context.checkpoint.recorded");
    const expectedPrevious =
      !forkBootstrap &&
      last?.kind === "context.checkpoint.recorded" &&
      !last.runId.startsWith(RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX)
        ? last.data.checkpointId
        : undefined;
    if (
      options.previousCheckpointId !== expectedPrevious ||
      !validateStoredCompactionEvidence(
        options.summary,
        events,
        {
          sessionId: this.sessionId,
          throughEventId: options.throughEventId,
          ...(options.previousCheckpointId
            ? { previousCheckpointId: options.previousCheckpointId }
            : {}),
        },
        sequences,
      )
    )
      throw new RuntimeEventStoreIntegrityError(
        "Runtime checkpoint contains invalid handoff evidence",
      );
    await this.append(event);
  }

  async recordSessionForked(
    parentSessionId: string,
    throughEventId?: string,
    completion?: RuntimeForkBootstrapCompletion,
    eventId = createRuntimeEventId("session-forked"),
  ): Promise<void> {
    this.assertOpen();
    const event: RuntimeSessionForkedEvent = {
      ...this.base(eventId, false, "internal"),
      kind: "session.forked",
      data: {
        parentSessionId,
        ...(throughEventId ? { throughEventId } : {}),
        ...(completion ?? {}),
      },
    };
    await this.append(event);
  }

  setMemoryExtractionBoundary(boundary: RuntimeMemoryExtractionBoundary): void {
    this.assertOpen();
    this.memoryExtractionBoundary = structuredClone(boundary);
  }

  async finish(status: RuntimeTerminalStatus, reason?: string): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    this.finishPromise = (async () => {
      const terminal = this.terminal ?? {
        ...this.base(
          this.terminalEventId ?? createRuntimeEventId("run-terminal"),
          false,
          "internal",
        ),
        kind: "run.terminal" as const,
        data: {
          status,
          ...(reason ? { reason } : {}),
          ...(this.memoryExtractionBoundary
            ? {
                memoryExtractionBoundary: {
                  ...this.memoryExtractionBoundary,
                  disposition:
                    status === "completed"
                      ? this.memoryExtractionBoundary.disposition
                      : ("policy_denied" as const),
                },
              }
            : {}),
        },
      };
      if (!this.terminal) {
        const pendingOperations = (
          await this.store.listRunToolOperations(this.sessionId, this.runId)
        ).filter((operation) => operation.state === "prepared");
        if (pendingOperations.length > 0) {
          throw new Error(
            `Runtime run ${this.runId} has ${pendingOperations.length} prepared tool operation(s) without outcome`,
          );
        }
        await this.writeCanonicalEvent((ownerFence) =>
          this.store.sealRun(terminal, { ownerFence }),
        );
        this.terminal = terminal;
      }
      liveRuntimeRuns.delete(runtimeRunLiveKey(this.sessionId, this.runId));
    })();
    return this.finishPromise;
  }

  private async recordRunStarted(): Promise<RuntimeEventStoreAppendResult> {
    const event: RuntimeRunStartedEvent = {
      ...this.base(
        this.runStartedEventId ?? createRuntimeEventId("run-started"),
        false,
        "internal",
      ),
      kind: "run.started",
      data: {
        workDir: this.canonicalWorkDir,
        agentSwarmAuthorization: this.agentSwarmAuthorization,
        ...(this.presentation ? { presentation: this.presentation } : {}),
      },
    };
    return this.append(event);
  }

  private base(
    eventId: string,
    includeStep = true,
    visibility: RuntimeEventBase["visibility"] = "model",
  ): RuntimeEventBase {
    const refs = this.refs(undefined, includeStep);
    return {
      schemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
      eventId,
      sessionId: this.sessionId,
      invocationId: this.invocationId,
      runId: this.runId,
      turnId: this.turnId,
      at: this.now().toISOString(),
      partial: false,
      visibility,
      ...(refs ? { refs } : {}),
    };
  }

  private refs(extra?: RuntimeEventRefs, includeStep = true): RuntimeEventRefs | undefined {
    return compactRefs({
      ...(this.parentRefs ?? {}),
      ...(includeStep ? { stepId: this.stepId } : {}),
      ...(extra ?? {}),
    });
  }

  private messageCommittedEvent(eventId: string, message: Message): RuntimeMessageCommittedEvent {
    const canonicalMessage = canonicalizeRuntimeMessage(message);
    assertRuntimeCommittedMessage(canonicalMessage);
    const refs = this.refs();
    return {
      ...this.base(eventId),
      ...(refs ? { refs } : {}),
      kind: "message.committed",
      data: { message: canonicalMessage },
    };
  }

  private append(
    event: RuntimeEvent,
    signal?: AbortSignal,
    assertBeforeCommit?: () => void,
  ): Promise<RuntimeEventStoreAppendResult> {
    return this.writeCanonicalEvent((ownerFence) => {
      signal?.throwIfAborted();
      assertBeforeCommit?.();
      return appendRuntimeEventWithArbitration(this.store, event, { ownerFence });
    });
  }

  private appendBatch(
    events: readonly RuntimeEvent[],
  ): Promise<readonly RuntimeEventStoreAppendResult[]> {
    return this.writeCanonicalEvent((ownerFence) =>
      appendRuntimeEventBatchWithArbitration(this.store, events, { ownerFence }),
    );
  }

  async upsertPartialSnapshot(
    partialId: string,
    kind: string,
    expectedVersion: number,
    payload: unknown,
  ): Promise<RuntimePartialSnapshot> {
    this.assertOpen();
    return this.writeCanonicalEvent((ownerFence) =>
      this.store.upsertPartialSnapshot({
        sessionId: this.sessionId,
        runId: this.runId,
        partialId,
        kind,
        expectedVersion,
        payload,
        ownerFence,
      }),
    );
  }

  async appendPartialSegment(
    partialId: string,
    segmentIndex: number,
    payload: unknown,
  ): Promise<{ readonly inserted: boolean; readonly segment: RuntimePartialSegment }> {
    this.assertOpen();
    return this.writeCanonicalEvent((ownerFence) =>
      this.store.appendPartialSegment({
        sessionId: this.sessionId,
        runId: this.runId,
        partialId,
        segmentIndex,
        payload,
        ownerFence,
      }),
    );
  }

  readPartials(): Promise<RuntimeRunPartials> {
    return this.store.readRunPartials(this.sessionId, this.runId);
  }

  async clearPartials(): Promise<number> {
    return this.writeCanonicalEvent((ownerFence) =>
      this.store.clearRunPartials({
        sessionId: this.sessionId,
        runId: this.runId,
        ownerFence,
      }),
    );
  }

  private async persistMessageEvents(
    events: readonly RuntimeEvent[],
    operationVersions: ReadonlyMap<string, number>,
  ): Promise<readonly RuntimeEventStoreAppendResult[]> {
    if (operationVersions.size === 0) return this.appendBatch(events);
    const persisted: RuntimeEventStoreAppendResult[] = [];
    for (const event of events) {
      const operationVersion = operationVersions.get(event.eventId);
      if (event.kind === "tool.result.recorded" && operationVersion !== undefined) {
        const settled = await this.settleToolResult(event, operationVersion);
        this.toolOperations.set(event.refs.toolCallId, settled.operation);
        persisted.push(settled.event);
      } else {
        persisted.push(await this.append(event));
      }
    }
    return persisted;
  }

  private async settleToolResult(event: RuntimeToolResultRecordedEvent, expectedVersion: number) {
    try {
      return await this.writeCanonicalEvent((ownerFence) =>
        this.store.settleToolOperation({
          resultEvent: event,
          toolCallId: event.refs.toolCallId,
          expectedVersion,
          ownerFence,
        }),
      );
    } catch (error) {
      throw error instanceof ToolCommitBoundaryError
        ? error
        : new ToolCommitBoundaryError("T2", error);
    }
  }

  /** Checks the live Session lease on both sides of every canonical write attempt. */
  private writeCanonicalEvent<Result>(
    write: (ownerFence: RuntimeOwnerFence) => Promise<Result>,
  ): Promise<Result> {
    const ownerFence = this.requireOwnerFence();
    return writeWithRuntimeEventGuard(
      this.writeGuard,
      async () => {
        const result = await write(ownerFence);
        const actual = await this.store.readOwnerFence(this.sessionId);
        if (actual.epoch !== ownerFence.epoch) {
          throw new LeaseConflictError(
            `Runtime run ${this.runId} owner fence changed from ${ownerFence.epoch} to ${actual.epoch}`,
          );
        }
        return result;
      },
      `Runtime run ${this.runId}`,
      ownerFence,
    );
  }

  private requireOwnerFence(): RuntimeOwnerFence {
    const ownerFence = this.ownerFence;
    if (!ownerFence || ownerFence.sessionId !== this.sessionId || ownerFence.epoch <= 0) {
      throw new Error(`Runtime run ${this.runId} has no active owner fence`);
    }
    return ownerFence;
  }

  private assertSession(session: RuntimeProjectionSession): void {
    if (!this.claimsSession(session)) {
      throw new Error(
        `Runtime run ${this.runId} cannot project a Session outside its workspace/store capability`,
      );
    }
  }

  private assertOpen(): void {
    if (this.terminal || this.finishPromise) {
      throw new Error(`Runtime run ${this.runId} is already terminal`);
    }
  }
}

function runtimeRunLiveKey(sessionId: string, runId: string): string {
  return `${sessionId}\u0000${runId}`;
}

async function writeWithRuntimeEventGuard<Result>(
  guard: RuntimeEventWriteGuard,
  write: (ownerFence: RuntimeOwnerFence) => Promise<Result>,
  operation: string,
  expectedFence?: RuntimeOwnerFence,
): Promise<Result> {
  // Windows NTFS 上 lease 校验和原子写偶发瞬时文件系统错误（EPERM/ENOENT/EBUSY）。
  // 只有 LeaseConflictError（leaseId 不匹配 = 真正丢锁）才不可重试；其余重试。
  const GUARD_RETRY_LIMIT = 3;
  for (let attempt = 0; attempt < GUARD_RETRY_LIMIT; attempt += 1) {
    let guardedFence: RuntimeOwnerFence;
    try {
      guardedFence = await guard.assertRuntimeEventWriteAllowed();
      assertActiveRuntimeOwnerFence(operation, guardedFence.sessionId, guardedFence);
      if (expectedFence) assertMatchingRuntimeFence(operation, expectedFence, guardedFence);
    } catch (error) {
      if (error instanceof LeaseConflictError || attempt === GUARD_RETRY_LIMIT - 1) throw error;
      await waitForDelay(50 * (attempt + 1));
      continue;
    }
    let result: Result;
    try {
      result = await write(expectedFence ?? guardedFence);
    } catch (writeError) {
      try {
        const currentFence = await guard.assertRuntimeEventWriteAllowed();
        assertMatchingRuntimeFence(operation, expectedFence ?? guardedFence, currentFence);
      } catch (guardError) {
        if (
          !(guardError instanceof LeaseConflictError) &&
          !(writeError instanceof LeaseConflictError) &&
          attempt < GUARD_RETRY_LIMIT - 1
        ) {
          await waitForDelay(50 * (attempt + 1));
          continue;
        }
        throw new AggregateError(
          [writeError, guardError],
          `${operation} write failed after its Session lease became invalid`,
          { cause: guardError },
        );
      }
      throw writeError;
    }
    try {
      const currentFence = await guard.assertRuntimeEventWriteAllowed();
      assertMatchingRuntimeFence(operation, expectedFence ?? guardedFence, currentFence);
    } catch (error) {
      if (error instanceof LeaseConflictError || attempt === GUARD_RETRY_LIMIT - 1) throw error;
      await waitForDelay(50 * (attempt + 1));
      continue;
    }
    return result;
  }
  throw new Error(`${operation} write exhausted transient-error retries`);
}

function assertMatchingRuntimeFence(
  operation: string,
  expected: RuntimeOwnerFence,
  actual: RuntimeOwnerFence,
): void {
  if (expected.sessionId !== actual.sessionId || expected.epoch !== actual.epoch) {
    throw new LeaseConflictError(
      `${operation} owner fence changed from ${expected.sessionId}:${expected.epoch} to ${actual.sessionId}:${actual.epoch}`,
    );
  }
}

function assertActiveRuntimeOwnerFence(
  operation: string,
  sessionId: string,
  fence: RuntimeOwnerFence,
): void {
  if (
    fence.sessionId !== sessionId ||
    !fence.sessionId.trim() ||
    !Number.isSafeInteger(fence.epoch) ||
    fence.epoch <= 0
  ) {
    throw new RuntimeEventStoreIntegrityError(`${operation} has no active owner fence`);
  }
}

function findDanglingRuntimeToolCalls(
  events: readonly RuntimeEvent[],
  activeMessageEventIds: ReadonlySet<string>,
): PendingRuntimeToolCall[] {
  const pending: PendingRuntimeToolCall[] = [];
  const unresolvedByToolCallId = new Map<string, PendingRuntimeToolCall[]>();

  for (const event of events) {
    // ADR 27 P0（F1/F2 判定边界）：tool.started 保留旧账本的派发语义；新调用
    // 在 Registry 最终参数/权限/资源准入之后、物理执行之前提交该 durable 事实。
    // 按 toolCallId 与 pending 队列保持与 result
    // 相同的 FIFO 配对口径（多 result/多 start 的重试场景逐个配对）。
    if (event.kind === "tool.started") {
      const startedCallId = event.refs?.toolCallId;
      const unresolved = startedCallId ? unresolvedByToolCallId.get(startedCallId) : undefined;
      const dispatchedEntry = unresolved?.find((entry) => !entry.dispatched);
      if (dispatchedEntry) dispatchedEntry.dispatched = true;
      continue;
    }
    if (!runtimeEventHasModelHistoryEntry(event)) continue;
    // Rewind keeps canonical facts but removes them from the active Session projection.
    // Both a call and its result must be matched inside that same active projection.
    if (!activeMessageEventIds.has(event.eventId)) continue;
    if (event.kind === "message.committed") {
      const message = projectRuntimeModelMessage(event);
      if (!message || message.role !== "assistant") continue;
      for (const [callIndex, toolCall] of (message.toolCalls ?? []).entries()) {
        const entry: PendingRuntimeToolCall = {
          source: event,
          toolCall,
          callIndex,
          resolved: false,
          dispatched: false,
        };
        pending.push(entry);
        const unresolved = unresolvedByToolCallId.get(toolCall.id) ?? [];
        unresolved.push(entry);
        unresolvedByToolCallId.set(toolCall.id, unresolved);
      }
      continue;
    }
    const toolCallId = event.refs.toolCallId;
    const unresolved = unresolvedByToolCallId.get(toolCallId);
    const matched = unresolved?.shift();
    if (matched) matched.resolved = true;
    if (unresolved?.length === 0) unresolvedByToolCallId.delete(toolCallId);
  }

  return pending.filter((entry) => !entry.resolved);
}

function isPublishedCompletedForkBootstrap(events: readonly RuntimeEvent[]): boolean {
  const published = events.some((event) => event.kind === "session.forked");
  const completed = events.some(
    (event) => event.kind === "run.terminal" && event.data.status === "completed",
  );
  return published && completed;
}

function buildInterruptedTranscriptToolStartEvents(options: {
  readonly entries: readonly RuntimeEventStoreEntry[];
  readonly pendingToolCalls: readonly PendingRuntimeToolCall[];
  readonly toolResults: readonly RuntimeToolResultRecordedEvent[];
  readonly at: string;
}): DurableRuntimeTranscriptEventRecordedEvent[] {
  if (options.pendingToolCalls.length === 0) return [];
  if (options.pendingToolCalls.length !== options.toolResults.length) {
    throw new Error("Runtime recovery tool starts and results must have the same length");
  }
  const transcriptEntries = projectRuntimeSessionTranscriptEventEntries(options.entries);
  const activeToolCallIds = new Set(
    inspectDurableTranscriptEvents(transcriptEntries.map(({ event }) => event)).activeToolCallIds,
  );
  const unmatchedActiveStarts = countUnmatchedActiveTranscriptToolStarts(
    options.entries,
    transcriptEntries,
    activeToolCallIds,
  );
  let nextSequence =
    transcriptEntries.reduce((maximum, { event }) => Math.max(maximum, event.sequence), 0) + 1;
  const starts: DurableRuntimeTranscriptEventRecordedEvent[] = [];
  const durableRuntimeEventIds = new Set(options.entries.map(({ event }) => event.eventId));

  for (const [pendingIndex, pending] of options.pendingToolCalls.entries()) {
    // A retry of this same branch reuses the existing deterministic result.
    // It must not append a fresh running start after that result has closed.
    if (durableRuntimeEventIds.has(options.toolResults[pendingIndex]!.eventId)) continue;
    const source = pending.source;
    const identityInput = {
      sessionId: source.sessionId,
      runId: source.runId,
      turnId: source.turnId,
      callIndex: pending.callIndex,
    };
    const unmatchedCount = unmatchedActiveStarts.get(pending.toolCall.id) ?? 0;
    if (unmatchedCount > 0) {
      unmatchedActiveStarts.set(pending.toolCall.id, unmatchedCount - 1);
      continue;
    }

    const createdAt = Date.parse(source.at);
    if (!Number.isFinite(createdAt)) {
      throw new Error(`Runtime tool-call source ${source.eventId} has an invalid timestamp`);
    }
    const start = createCanonicalTranscriptToolStart({
      ...identityInput,
      scope: "runtime-recovery",
      toolCall: pending.toolCall,
      sequence: nextSequence++,
      createdAt,
    });
    starts.push({
      ...createRuntimeTranscriptToolStartEvent({
        sessionId: source.sessionId,
        invocationId: source.invocationId,
        runId: source.runId,
        turnId: source.turnId,
        start,
        ...(source.refs ? { refs: source.refs } : {}),
      }),
      at: options.at,
    });
  }

  return starts;
}

/**
 * Mirrors hydration's providerCallId FIFO join over the active projections.
 * Wrapper Runtime event IDs and recovery scopes may change across fork/rewind,
 * so neither can be used as the semantic "already started" identity.
 */
function countUnmatchedActiveTranscriptToolStarts(
  entries: readonly RuntimeEventStoreEntry[],
  transcriptEntries: ReturnType<typeof projectRuntimeSessionTranscriptEventEntries>,
  activeToolCallIds: ReadonlySet<string>,
): Map<string, number> {
  const startCounts = new Map<string, number>();
  for (const { event } of transcriptEntries) {
    if (event.type !== "tool.started" || !activeToolCallIds.has(event.toolCallId)) continue;
    startCounts.set(event.providerCallId, (startCounts.get(event.providerCallId) ?? 0) + 1);
  }
  const resultCounts = new Map<string, number>();
  for (const { envelope } of projectRuntimeSessionModelToolResultEntries(entries)) {
    resultCounts.set(envelope.toolCallId, (resultCounts.get(envelope.toolCallId) ?? 0) + 1);
  }
  const unmatched = new Map<string, number>();
  for (const [providerCallId, startCount] of startCounts) {
    const count = Math.max(0, startCount - (resultCounts.get(providerCallId) ?? 0));
    if (count > 0) unmatched.set(providerCallId, count);
  }
  return unmatched;
}

function buildInterruptedToolResultEvent(
  events: readonly RuntimeEvent[],
  pending: PendingRuntimeToolCall,
  at: string,
): RuntimeToolResultRecordedEvent {
  const source = pending.source;
  const toolContext = events.findLast(
    (event) => event.turnId === source.turnId && event.refs?.toolCallId === pending.toolCall.id,
  );
  const refs = compactRefs({
    ...(source.refs ?? {}),
    ...(toolContext?.refs ?? {}),
    toolCallId: pending.toolCall.id,
  });
  // ADR 27 P0 恢复决策表：tool.started 已落库（dispatched）→ indeterminate
  // （副作用可能已发生，结果未知）；否则 → not_dispatched（从未交给执行器）。
  // 模型可见文案（projection.text）必须与分类如实一致。
  const classification: RuntimeToolRecoveryClassification = pending.dispatched
    ? "indeterminate"
    : "not_dispatched";
  const content = pending.dispatched
    ? "工具执行状态未知：该工具调用已被派发，但运行进程在结果持久化前终止。该工具可能已实际执行，其副作用（例如文件写入、外部请求）可能已经发生，实际执行结果未知。请勿假定该调用未执行；如需确认实际效果，请先用只读工具核查。"
    : "工具未执行：运行进程在该工具派发前终止，该调用从未交给执行器执行，未发生任何副作用。";
  const { evidence: _evidence, ...inlineRefs } = refs ?? {};
  return {
    schemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
    eventId: runtimeInterruptionRecoveryEventId("tool-result", [
      source.sessionId,
      source.runId,
      source.eventId,
      pending.callIndex,
      pending.toolCall.id,
    ]),
    sessionId: source.sessionId,
    invocationId: source.invocationId,
    runId: source.runId,
    turnId: source.turnId,
    at,
    partial: false,
    visibility: "model",
    refs: {
      ...inlineRefs,
      toolCallId: pending.toolCall.id,
    },
    kind: "tool.result.recorded",
    data: {
      toolName: pending.toolCall.name,
      status: "interrupted",
      body: {
        storage: "inline",
        content,
        sha256: createHash("sha256").update(content, "utf8").digest("hex"),
        sizeBytes: Buffer.byteLength(content, "utf8"),
      },
      projection: {
        version: 1,
        mode: "synthetic",
        text: content,
        strategy: "runtime-interruption-recovery",
        truncated: false,
      },
      recovery: { classification },
    },
  };
}

function runtimeInterruptionRecoveryEventId(
  kind: "terminal" | "tool-result",
  identity: readonly (number | string)[],
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["runtime-interruption-recovery-v1", kind, ...identity]))
    .digest("hex");
  return `runtime-recovery:${kind}:${digest}`;
}

function compactRefs(value: RuntimeEventRefs): RuntimeEventRefs | undefined {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as RuntimeEventRefs) : undefined;
}

function toolRecoveryResolutions(events: readonly RuntimeEvent[]) {
  const resolved = new Map<string, Extract<RuntimeEvent, { kind: "tool.recovery.resolved" }>>();
  for (const event of events) {
    if (event.kind !== "tool.recovery.resolved") continue;
    const previous = resolved.get(event.data.recoveryEventId);
    if (previous && !isDeepStrictEqual(previous.data, event.data))
      throw new RuntimeEventStoreIntegrityError("Conflicting tool recovery resolutions");
    resolved.set(event.data.recoveryEventId, event);
  }
  return resolved;
}

function serializeExternalMessageCommit<Result>(
  sessionKey: string,
  eventId: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const key = `${sessionKey}\0${eventId}`;
  const previous = externalMessageCommitTails.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  externalMessageCommitTails.set(key, tail);
  return result.finally(() => {
    if (externalMessageCommitTails.get(key) === tail) {
      externalMessageCommitTails.delete(key);
    }
  });
}

function serializeForkBootstrap<Result>(
  sessionKey: string,
  writeGuard: RuntimeEventWriteGuard,
  operation: (writeGuard: RuntimeEventWriteGuard) => Promise<Result>,
): Promise<Result> {
  const previous = forkBootstrapTails.get(sessionKey) ?? Promise.resolve();
  const result = previous.then(async () => {
    await writeGuard.assertRuntimeEventWriteAllowed();
    const value = await operation(writeGuard);
    await writeGuard.assertRuntimeEventWriteAllowed();
    return value;
  });
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  forkBootstrapTails.set(sessionKey, tail);
  return result.finally(() => {
    if (forkBootstrapTails.get(sessionKey) === tail) forkBootstrapTails.delete(sessionKey);
  });
}

function runtimeEventStoreFromCapability(
  capability: EngineRuntimeCapability,
): SqliteRuntimeEventStore {
  assertIssuedEngineRuntimeCapability(capability);
  if (!(capability.runtimeAuthority instanceof SqliteRuntimeEventStore)) {
    throw new Error(`Runtime capability for Session ${capability.sessionId} has no event store`);
  }
  return capability.runtimeAuthority;
}

function runtimeSessionKey(storageRoot: string, workDir: string, sessionId: string): string {
  return `${resolve(storageRoot)}\0${canonicalizeWorkspacePath(workDir)}\0${sessionId}`;
}

function runtimeForkBootstrapIdentity(
  options: RuntimeForkBootstrapSeed,
  completion: RuntimeForkBootstrapCompletion,
  modelCheckpoint: RuntimeForkModelCheckpointSeed | undefined,
  sourceThroughEventId: string | undefined,
  statePublication: RuntimeForkStatePublication | undefined,
  canonicalWorkDir: string,
  operationCreatedAt: string | undefined,
): RuntimeForkBootstrapIdentity {
  const checkpointSeed = modelCheckpoint
    ? [modelCheckpoint.coveredMessageCount, modelCheckpoint.summary]
    : undefined;
  const stateSeed = statePublication
    ? [statePublication.eventId, statePublication.at, statePublication.patch]
    : undefined;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        options.operationId ?? "seed-derived",
        options.sourceSessionId,
        options.targetSessionId,
        completion.sourceDigest,
        completion.messageCount,
        sourceThroughEventId ?? null,
        canonicalWorkDir,
        operationCreatedAt ?? null,
        ...(checkpointSeed ? [checkpointSeed] : []),
        ...(stateSeed ? [stateSeed] : []),
      ]),
    )
    .digest("hex");
  const eventNamespace = `fork:${digest}`;
  return {
    runId: `${RUNTIME_FORK_BOOTSTRAP_RUN_PREFIX}${digest}`,
    invocationId: `${eventNamespace}:invocation`,
    runStartedEventId: `${eventNamespace}:started`,
    markerEventId: `${eventNamespace}:published`,
    terminalEventId: `${eventNamespace}:terminal`,
    checkpointEventId: `${eventNamespace}:checkpoint`,
    checkpointId: `${eventNamespace}:checkpoint`,
    seedEventId: (index) => `${eventNamespace}:seed:${index}`,
  };
}

function normalizeForkModelCheckpoint(
  checkpoint: RuntimeForkModelCheckpointSeed | undefined,
  messageCount: number,
): RuntimeForkModelCheckpointSeed | undefined {
  if (!checkpoint) return undefined;
  if (
    !Number.isSafeInteger(checkpoint.coveredMessageCount) ||
    checkpoint.coveredMessageCount <= 0 ||
    checkpoint.coveredMessageCount > messageCount
  ) {
    throw new Error("Runtime fork checkpoint must cover a non-empty transcript prefix");
  }
  return {
    coveredMessageCount: checkpoint.coveredMessageCount,
    summary: stripMessageUsage(checkpoint.summary),
  };
}

function normalizeForkSourceThroughEventId(
  seedEntries: readonly RuntimeSessionForkSeedEntry[],
  explicit: string | undefined,
): string | undefined {
  const derived = seedEntries.findLast((entry) => entry.kind === "model")?.event.eventId;
  if (explicit !== undefined && explicit !== derived) {
    throw new Error(`Runtime fork source boundary ${explicit} does not match its canonical seed`);
  }
  return derived;
}

function normalizeForkStatePublication(
  publication: RuntimeForkStatePublication | undefined,
): RuntimeForkStatePublication | undefined {
  if (!publication) return undefined;
  if (!publication.eventId) throw new Error("Runtime fork state eventId must be non-empty");
  const timestamp = Date.parse(publication.at);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`Runtime fork state has an invalid timestamp: ${publication.at}`);
  }
  const patch = normalizeSessionRuntimeStatePatch(publication.patch);
  if (!patch) throw new Error("Runtime fork state patch is invalid");
  return {
    eventId: publication.eventId,
    at: new Date(timestamp).toISOString(),
    patch,
  };
}

function normalizeForkOperationCreatedAt(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`Fork operation has an invalid createdAt timestamp: ${value}`);
  }
  return new Date(timestamp).toISOString();
}

/** Rebind only copied sources inside the target checkpoint's real coverage. */
function rebindForkArchiveSummary(
  summary: Message,
  seed: readonly RuntimeSessionForkSeedEntry[],
  targetSessionId: string,
  identity: RuntimeForkBootstrapIdentity,
  targetEntries: readonly RuntimeEventStoreEntry[],
  coveredCount: number,
): Message {
  const targetEvents = targetEntries.map(({ event }) => event);
  const covered = forkCheckpointEntries(targetEvents, seed, identity, coveredCount);
  const coveredIds = new Set(covered.map(({ eventId }) => eventId));
  const idMap = new Map(
    seed.flatMap((entry, index) =>
      entry.kind === "model" && coveredIds.has(identity.seedEventId(index))
        ? [[entry.event.eventId, identity.seedEventId(index)] as const]
        : [],
    ),
  );
  let content = summary.content;
  const archiveMap = new Map<string, string>();
  for (const [index, entry] of seed.entries()) {
    if (
      entry.kind !== "model" ||
      entry.event.kind !== "tool.result.recorded" ||
      entry.event.data.body.storage !== "inline" ||
      entry.event.data.body.sizeBytes === 0 ||
      !coveredIds.has(identity.seedEventId(index))
    )
      continue;
    const event = entry.event;
    const body = event.data.body;
    archiveMap.set(
      buildToolResultArchiveRef({
        sessionId: event.sessionId,
        eventId: event.eventId,
        sha256: body.sha256,
        sizeBytes: body.sizeBytes,
      }),
      buildToolResultArchiveRef({
        sessionId: targetSessionId,
        eventId: identity.seedEventId(index),
        sha256: body.sha256,
        sizeBytes: body.sizeBytes,
      }),
    );
  }
  content = content.replace(
    /pico:\/\/archive\/[^"\s<>]+/gu,
    (ref) => archiveMap.get(ref) ?? "来源不可用（原结果未复制到当前会话）",
  );
  const originalBody = unwrapCompactionSummary(summary.content);
  const originalRefs = originalBody && extractCompactionEvidenceReferences(originalBody);
  if (!originalBody || !originalRefs)
    throw runtimeForkConflict("Runtime fork source has malformed Evidence");
  let unavailable = 0;
  for (const eventId of originalRefs) {
    const targetId = idMap.get(eventId);
    if (!targetId) unavailable++;
    content = content.replaceAll(
      renderCompactionEvidenceReference(eventId),
      targetId ? renderCompactionEvidenceReference(targetId) : "来源不可用（未复制）",
    );
  }
  let body = unwrapCompactionSummary(content)!;
  if (unavailable) {
    const evidenceStart = body.indexOf("## Evidence");
    body = `${body.slice(0, evidenceStart).trimEnd()}\n- ${unavailable} 条原始来源未复制到当前会话，引用与跳转已移除，相关结论需重新核验。\n\n${originalRefs.length === unavailable ? "## Evidence\n(none)" : body.slice(evidenceStart)}`;
    const begin = content.indexOf(COMPACTION_SUMMARY_OPEN_TAG) + COMPACTION_SUMMARY_OPEN_TAG.length;
    const end = content.indexOf(COMPACTION_SUMMARY_CLOSE_TAG);
    content = `${content.slice(0, begin)}\n${body}\n${content.slice(end)}`;
  }
  const references = extractCompactionEvidenceReferences(body);
  const throughEventId = covered.at(-1)!.eventId;
  const metadata =
    references &&
    resolveCompactionEvidenceReferences(targetEntries, {
      sessionId: targetSessionId,
      throughEventId,
      summaryText: body,
      references,
    });
  if (!metadata)
    throw runtimeForkConflict("Runtime fork target handoff references are unavailable");
  return {
    ...summary,
    content: attachCompactionEvidenceSources(content, metadata),
    providerData: {
      ...summary.providerData,
      picoCheckpointId: identity.checkpointId,
      [HANDOFF_EVIDENCE_METADATA_KEY]: metadata,
    },
  };
}

function assertRuntimeForkCheckpoint(
  events: readonly RuntimeEvent[],
  identity: RuntimeForkBootstrapIdentity,
  checkpoint: RuntimeForkModelCheckpointSeed | undefined,
  seedEntries: readonly RuntimeSessionForkSeedEntry[],
): void {
  const existing = events.find((event) => event.eventId === identity.checkpointEventId);
  if (!checkpoint) {
    // Import flattens run/turn identities. Reject an ambiguous imported batch
    // before publishing even when the fork has no summary checkpoint.
    forkCheckpointEventIds(events, seedEntries, identity);
    if (existing) {
      throw runtimeForkConflict(
        `Runtime fork run ${identity.runId} has an unexpected checkpoint fact`,
      );
    }
    return;
  }
  const coveredEntries = forkCheckpointEntries(
    events,
    seedEntries,
    identity,
    checkpoint.coveredMessageCount,
  );
  if (
    !existing ||
    existing.kind !== "context.checkpoint.recorded" ||
    existing.runId !== identity.runId ||
    existing.data.checkpointId !== identity.checkpointId ||
    existing.data.coveredEventCount !== checkpoint.coveredMessageCount ||
    existing.data.sourceDigest !== computeCheckpointSourceDigest(coveredEntries) ||
    existing.data.throughEventId !== coveredEntries.at(-1)?.eventId ||
    !isDeepStrictEqual(existing.data.summary, checkpoint.summary)
  ) {
    throw runtimeForkConflict(
      `Runtime fork run ${identity.runId} has a conflicting checkpoint fact`,
    );
  }
}

function assertRuntimeForkState(
  events: readonly RuntimeEvent[],
  publication: RuntimeForkStatePublication | undefined,
  targetSessionId: string,
  required: boolean,
): void {
  const stateEvents = events.filter((event) => event.kind === "session.state.committed");
  if (!publication) {
    if (stateEvents.length > 0) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} has an unexpected state publication`,
      );
    }
    return;
  }
  const unexpected = stateEvents.find((event) => event.eventId !== publication.eventId);
  if (unexpected) {
    throw runtimeForkConflict(
      `Runtime fork target ${targetSessionId} has unexpected state fact ${unexpected.eventId}`,
    );
  }
  const existing = stateEvents.find((event) => event.eventId === publication.eventId);
  if (!existing) {
    if (required) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} published before its state fact`,
      );
    }
    return;
  }
  if (
    existing.at !== publication.at ||
    !isDeepStrictEqual(existing.data.patch, publication.patch)
  ) {
    throw runtimeForkConflict(
      `Runtime fork state event ${publication.eventId} has a conflicting payload`,
    );
  }
}

function assertRuntimeForkPublicationOrder(
  events: readonly RuntimeEvent[],
  identity: RuntimeForkBootstrapIdentity,
  seedEntries: readonly RuntimeSessionForkSeedEntry[],
  checkpoint: RuntimeForkModelCheckpointSeed | undefined,
  statePublication: RuntimeForkStatePublication | undefined,
  marker: RuntimeSessionForkedEvent | undefined,
  targetSessionId: string,
): void {
  const startIndex = requiredForkEventIndex(
    events,
    identity.runStartedEventId,
    targetSessionId,
    "start",
  );
  let payloadTailIndex = startIndex;
  for (const [index] of seedEntries.entries()) {
    const seedIndex = requiredForkEventIndex(
      events,
      identity.seedEventId(index),
      targetSessionId,
      `seed ${index}`,
    );
    if (seedIndex <= payloadTailIndex) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} has canonical facts outside publication order`,
      );
    }
    payloadTailIndex = seedIndex;
  }
  if (checkpoint) {
    const checkpointIndex = requiredForkEventIndex(
      events,
      identity.checkpointEventId,
      targetSessionId,
      "checkpoint",
    );
    if (checkpointIndex <= payloadTailIndex) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} has a checkpoint outside publication order`,
      );
    }
    payloadTailIndex = checkpointIndex;
  }
  if (statePublication) {
    const stateIndex = requiredForkEventIndex(
      events,
      statePublication.eventId,
      targetSessionId,
      "state",
    );
    if (stateIndex <= payloadTailIndex) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} has state outside publication order`,
      );
    }
    payloadTailIndex = stateIndex;
  }
  if (!marker) {
    const prematureTerminal = events.find(
      (event) => event.kind === "run.terminal" && event.runId === identity.runId,
    );
    if (prematureTerminal) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} reached terminal before publication`,
      );
    }
    return;
  }
  const markerIndex = requiredForkEventIndex(
    events,
    marker.eventId,
    targetSessionId,
    "publication marker",
  );
  if (markerIndex <= payloadTailIndex) {
    throw runtimeForkConflict(
      `Runtime fork target ${targetSessionId} published before its canonical payload`,
    );
  }
  const terminal = events.find(
    (event) => event.kind === "run.terminal" && event.runId === identity.runId,
  );
  if (terminal) {
    const terminalIndex = requiredForkEventIndex(
      events,
      terminal.eventId,
      targetSessionId,
      "terminal",
    );
    if (terminalIndex <= markerIndex) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} reached terminal before publication`,
      );
    }
  }
}

function assertForkWorkflowEventsPublished(
  events: readonly RuntimeEvent[],
  expected: readonly RuntimeEvent[],
  runId: string,
): void {
  const byId = new Map(events.map((event) => [event.eventId, event]));
  for (const event of expected) {
    const actual = byId.get(event.eventId);
    if (!actual || !isDeepStrictEqual(actual, event)) {
      throw runtimeForkConflict(
        `Runtime fork run ${runId} has an incomplete or conflicting workflow payload`,
      );
    }
  }
}

function requiredForkEventIndex(
  events: readonly RuntimeEvent[],
  eventId: string,
  targetSessionId: string,
  fact: string,
): number {
  const index = events.findIndex((event) => event.eventId === eventId);
  if (index >= 0) return index;
  throw runtimeForkConflict(`Runtime fork target ${targetSessionId} is missing its ${fact} fact`);
}

function runtimeForkConflict(message: string): SessionForkRuntimeConflictError {
  return new SessionForkRuntimeConflictError(message, "target_conflict");
}

function runtimeForkBootstrapAt(operationCreatedAt: string | undefined): string {
  return operationCreatedAt ?? new Date().toISOString();
}

function stripMessageUsage(message: Message): Message {
  const { usage: _usage, ...copy } = structuredClone(message);
  return copy;
}

function canonicalizeRuntimeMessage(message: Message): Message {
  try {
    const encoded = JSON.stringify(message);
    if (encoded === undefined) throw new Error("message encoded to undefined");
    return JSON.parse(encoded) as Message;
  } catch (error) {
    throw new Error("Runtime message must be JSON-serializable", { cause: error });
  }
}

function assertRuntimeCommittedMessage(message: Message): void {
  if (message.toolCallId !== undefined || message.toolResultEvidenceUri !== undefined) {
    throw new Error(
      `Runtime ToolResult projection ${message.toolCallId ?? "without call ID"} cannot be persisted as message.committed`,
    );
  }
}

function canonicalizeRuntimeToolResultInput(
  input: ToolResultEnvelopeInput,
): ToolResultEnvelopeInput {
  try {
    const encoded = JSON.stringify(input);
    if (encoded === undefined) throw new Error("tool result encoded to undefined");
    return JSON.parse(encoded) as ToolResultEnvelopeInput;
  } catch (error) {
    throw new Error("Runtime tool result must be JSON-serializable", { cause: error });
  }
}

function forkSeedDigest(entries: readonly RuntimeSessionForkSeedEntry[]): string {
  return createHash("sha256")
    .update(JSON.stringify(entries.map(forkSeedPayload)))
    .digest("hex");
}

function normalizeForkSeedEntries(
  entries: readonly RuntimeSessionForkSeedEntry[],
  sourceSessionId: string,
): RuntimeSessionForkSeedEntry[] {
  let previousSourceSequence = 0;
  const transcriptEvents: DurableTranscriptEvent[] = [];
  const normalized = entries.map((source, index): RuntimeSessionForkSeedEntry => {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new Error(`Runtime fork seed ${index} must be an object`);
    }
    if (
      !Number.isSafeInteger(source.sourceSequence) ||
      source.sourceSequence <= previousSourceSequence
    ) {
      throw new Error("Runtime fork seed source sequences must be strictly increasing");
    }
    previousSourceSequence = source.sourceSequence;
    if (source.kind === "model") {
      const event = structuredClone(source.event);
      const eventId = event.eventId;
      assertRuntimeEvent(event);
      if (!runtimeEventHasModelHistoryEntry(event)) {
        throw new Error(`Runtime fork seed event ${eventId} is not model-visible`);
      }
      if (event.sessionId !== sourceSessionId) {
        throw new Error(`Runtime fork seed event ${eventId} belongs to another Session`);
      }
      return {
        kind: "model",
        sourceSequence: source.sourceSequence,
        event:
          event.kind === "message.committed"
            ? {
                ...event,
                data: { message: stripMessageUsage(event.data.message) },
              }
            : event,
      };
    }
    if (source.kind === "transcript") {
      const event = structuredClone(source.event);
      assertDurableTranscriptEvent(event);
      transcriptEvents.push(event);
      return {
        kind: "transcript",
        sourceSequence: source.sourceSequence,
        event,
      };
    }
    throw new Error(`Runtime fork seed ${index} has an invalid kind`);
  });
  inspectDurableTranscriptEvents(transcriptEvents);
  return normalized;
}

function assertForkBootstrapStart(
  existingEvents: readonly RuntimeEvent[],
  identity: RuntimeForkBootstrapIdentity,
  targetSessionId: string,
  canonicalWorkDir: string,
  operationCreatedAt: string | undefined,
): RuntimeRunStartedEvent | undefined {
  const starts = existingEvents.filter(
    (event): event is RuntimeRunStartedEvent =>
      event.kind === "run.started" &&
      (event.runId === identity.runId || event.eventId === identity.runStartedEventId),
  );
  if (starts.length > 1) {
    throw runtimeForkConflict(
      `Runtime fork target ${targetSessionId} has conflicting bootstrap start facts`,
    );
  }
  const started = starts[0];
  if (
    started &&
    (started.eventId !== identity.runStartedEventId ||
      started.runId !== identity.runId ||
      started.invocationId !== identity.invocationId ||
      started.sessionId !== targetSessionId ||
      started.turnId !== `turn:${identity.runId}:input` ||
      started.data.workDir !== canonicalWorkDir ||
      (operationCreatedAt !== undefined && started.at !== operationCreatedAt) ||
      started.partial ||
      started.visibility !== "internal")
  ) {
    throw runtimeForkConflict(
      `Runtime fork target ${targetSessionId} has a conflicting bootstrap start fact`,
    );
  }
  return started;
}

function assertForkSeedPrefix(
  existingEvents: readonly RuntimeEvent[],
  expected: readonly RuntimeSessionForkSeedEntry[],
  targetSessionId: string,
  identity: RuntimeForkBootstrapIdentity,
  bootstrapAt: string | undefined,
): number {
  const expectedIds = new Set(expected.map((_, index) => identity.seedEventId(index)));
  const unexpected = existingEvents.find(
    (event) =>
      (runtimeEventHasModelHistoryEntry(event) || event.kind === "transcript.event.recorded") &&
      !expectedIds.has(event.eventId),
  );
  if (unexpected) {
    throw runtimeForkConflict(
      `Runtime fork target ${targetSessionId} contains unexpected canonical fact ${unexpected.eventId}`,
    );
  }

  let importedCount = 0;
  let missing = false;
  let previousLedgerIndex = -1;
  for (const [index, seed] of expected.entries()) {
    const eventId = identity.seedEventId(index);
    const ledgerIndex = existingEvents.findIndex((event) => event.eventId === eventId);
    if (ledgerIndex < 0) {
      missing = true;
      continue;
    }
    if (
      missing ||
      bootstrapAt === undefined ||
      ledgerIndex <= previousLedgerIndex ||
      !matchesImportedForkSeedEvent(
        existingEvents[ledgerIndex]!,
        seed,
        targetSessionId,
        identity,
        bootstrapAt,
      )
    ) {
      throw runtimeForkConflict(
        `Runtime fork target ${targetSessionId} diverges from its frozen v5 canonical seed`,
      );
    }
    previousLedgerIndex = ledgerIndex;
    importedCount += 1;
  }
  return importedCount;
}

function matchesImportedForkSeedEvent(
  actual: RuntimeEvent,
  expected: RuntimeSessionForkSeedEntry,
  targetSessionId: string,
  identity: RuntimeForkBootstrapIdentity,
  bootstrapAt: string,
): boolean {
  if (
    actual.sessionId !== targetSessionId ||
    actual.invocationId !== identity.invocationId ||
    actual.runId !== identity.runId ||
    actual.turnId !== `turn:${identity.runId}:input` ||
    actual.at !== bootstrapAt ||
    actual.partial
  ) {
    return false;
  }
  if (expected.kind === "transcript") {
    return (
      actual.kind === "transcript.event.recorded" &&
      actual.visibility === "transcript" &&
      actual.refs === undefined &&
      isDeepStrictEqual(actual.data.event, expected.event)
    );
  }
  if (!runtimeEventHasModelHistoryEntry(actual) || actual.visibility !== "model") return false;
  const stepId = `step:${identity.runId}:input`;
  const expectedRefs =
    expected.event.kind === "message.committed"
      ? { stepId }
      : {
          stepId,
          toolCallId: expected.event.refs.toolCallId,
          ...(expected.event.refs.evidence
            ? { evidence: structuredClone(expected.event.refs.evidence) }
            : {}),
        };
  return (
    isDeepStrictEqual(actual.refs, expectedRefs) &&
    isDeepStrictEqual(
      forkHistoryPayload(actual),
      forkHistoryPayload(
        expected.event.kind === "tool.result.recorded"
          ? rebindToolResultArchive({
              ...expected.event,
              sessionId: actual.sessionId,
              eventId: actual.eventId,
            })
          : expected.event,
      ),
    )
  );
}

function countForkModelSeedEntries(entries: readonly RuntimeSessionForkSeedEntry[]): number {
  return entries.reduce((count, entry) => count + (entry.kind === "model" ? 1 : 0), 0);
}

function forkCheckpointEventIds(
  events: readonly RuntimeEvent[],
  entries: readonly RuntimeSessionForkSeedEntry[],
  identity: RuntimeForkBootstrapIdentity,
  coveredCount?: number,
): string[] {
  return forkCheckpointEntries(events, entries, identity, coveredCount).map(
    (entry) => entry.eventId,
  );
}

function forkCheckpointEntries(
  events: readonly RuntimeEvent[],
  entries: readonly RuntimeSessionForkSeedEntry[],
  identity: RuntimeForkBootstrapIdentity,
  coveredCount?: number,
): RuntimeHistoryProjectionEntry[] {
  const ids = new Set(
    entries.flatMap((entry, index) =>
      entry.kind === "model" ? [identity.seedEventId(index)] : [],
    ),
  );
  // Imported facts keep their physical order; checkpoint digests must use the
  // same recovered model order as normal reads and checkpoint replay.
  const covered = materializeRuntimeHistoryEntries(
    events.filter((event) => ids.has(event.eventId)),
  ).slice(0, coveredCount);
  if (
    coveredCount !== undefined &&
    (covered.length !== coveredCount || covered.at(-1)?.compactionBoundarySafe === false)
  ) {
    throw runtimeForkConflict("Runtime fork checkpoint splits interrupted recovery history");
  }
  return covered;
}

function forkSeedPayload(entry: RuntimeSessionForkSeedEntry): unknown {
  return {
    kind: entry.kind,
    sourceSequence: entry.sourceSequence,
    event: entry.kind === "model" ? forkHistoryPayload(entry.event) : entry.event,
  };
}

function forkHistoryPayload(event: RuntimeModelHistoryEvent): unknown {
  if (event.kind === "message.committed") {
    return {
      kind: event.kind,
      data: { message: stripMessageUsage(event.data.message) },
    };
  }
  return {
    kind: event.kind,
    refs: {
      toolCallId: event.refs.toolCallId,
      ...(event.refs.evidence ? { evidence: event.refs.evidence } : {}),
    },
    data: event.data,
  };
}

function requireExactRunStartedEvent(
  events: readonly RuntimeEvent[],
  capability: EngineRuntimeCapability,
  identity: Omit<RuntimeRunExactAdmissionOptions, "capability" | "startedAt">,
): RuntimeRunStartedEvent {
  for (const event of events) {
    if (
      event.sessionId !== capability.sessionId ||
      event.runId !== identity.runId ||
      event.invocationId !== identity.invocationId
    ) {
      throw new RuntimeEventStoreIntegrityError(
        `RuntimeRun ${identity.runId} contains an event outside its exact admission identity`,
      );
    }
  }
  const starts = events.filter(
    (event): event is RuntimeRunStartedEvent => event.kind === "run.started",
  );
  if (starts.length !== 1) {
    throw new RuntimeEventStoreIntegrityError(
      `RuntimeRun ${identity.runId} must contain exactly one run.started event`,
    );
  }
  const start = starts[0]!;
  if (
    start.eventId !== identity.runStartedEventId ||
    start.turnId !== identity.turnId ||
    canonicalizeWorkspacePath(start.data.workDir) !== canonicalizeWorkspacePath(capability.workDir)
  ) {
    throw new RuntimeEventStoreIntegrityError(
      `RuntimeRun ${identity.runId} does not match its exact admission`,
    );
  }
  return start;
}

function runtimeFailureReason(error: unknown): string {
  if (isAbortError(error)) return "aborted";
  const providerFailure = providerFailureSummary(error);
  if (providerFailure !== undefined) return providerFailure;
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return detail.slice(0, 1_000);
}

/** One-line bounded summary for user-visible aggregate messages. */
function describeRuntimeError(error: unknown): string {
  const detail = (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    .replaceAll(/\s+/gu, " ")
    .trim();
  return detail.slice(0, 500) || "unknown error";
}

function runtimeCommitReceipt(result: RuntimeEventStoreAppendResult): CommitReceipt {
  return {
    eventId: result.cursor.eventId,
    cursor: result.cursor,
    committedAt: result.committedAt,
    durable: true,
    inserted: result.inserted,
  };
}
