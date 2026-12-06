import { AtomicMemoryLifecycle } from "@pico/runtime";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withProviderCallContext } from "@pico/runtime";
import type { Message, ToolDefinition, RuntimeMemoryExtractionBoundary } from "@pico/core";
import { RUNTIME_MESSAGE_EVENT_ID, isMessageHiddenFromTranscript } from "@pico/core";
import type { LLMProvider } from "@pico/core";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import type { RuntimeEventStoreEntry } from "@pico/storage/runtime-event-store-contracts";
import { materializeRuntimeHistory } from "@pico/runtime/session-runtime-read-model";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { AtomicMemoryExtractionEngine } from "@pico/runtime/atomic-memory/extraction-engine";
import { buildMemoryRequestMessages } from "@pico/runtime/atomic-memory/extraction-budget";
import { sessionMemoryLane } from "@pico/runtime/atomic-memory/session-lane";
import {
  memorySessionKey,
  type AtomicMemoryResult,
  type AtomicMemoryEngineOptions,
  type MemoryExtractionModel,
  type MemoryExtractionSnapshot,
  type MemoryGateResult,
} from "@pico/core/atomic-memory-runtime-contracts";
import { logger } from "@pico/pico-host/logger";
import { MemoryItemStoreConflictError } from "@pico/core/atomic-memory-contracts";
import type {
  MemoryExtractionJob,
  MemoryExtractionJobClaim,
} from "@pico/core/atomic-memory-contracts";
import { resolveRequestedReferenceNote } from "./atomic-memory-reference-note.js";
import { consolidateAutomaticMemory } from "./atomic-memory-consolidation.js";

const AUTOMATIC_EXTRACTION_IDLE_MS = 30_000;
const GLOBAL_MEMORY_BACKGROUND_LANE = "atomic-memory-global";
type AutomaticExtractionTrigger = "extract" | "compaction";
type AutomaticExtractionPrepare = () => Promise<MemoryExtractionSnapshot | undefined>;
type AutomaticExtractionDispatch = (
  trigger: AutomaticExtractionTrigger,
  prepare: AutomaticExtractionPrepare,
) => void;

interface PendingAutomaticExtraction {
  lifecycle: AtomicMemoryLifecycle;
  dispatch: AutomaticExtractionDispatch;
  idleMs: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly prepares: Map<AutomaticExtractionTrigger, Map<string, AutomaticExtractionPrepare>>;
}

/** @process-local-cache 调度中的自动提取（timer/准备态）；持久 job 在 memory.sqlite，重启后由 lifecycle 重建。 */
const pendingAutomaticExtractions = new Map<string, PendingAutomaticExtraction>();
/** @process-local-cache 已注册关闭钩子的 lifecycle；lifecycle 仅进程内存在，重启自然清空。 */
const registeredAutomaticExtractionLifecycles = new WeakSet<AtomicMemoryLifecycle>();
/** @process-local-cache 显式提取去重集合；durable 请求在 DB，重启后由 DB 状态重建。 */
const pendingExplicitExtractions = new Set<string>();

function registerAutomaticExtractionCleanup(lifecycle: AtomicMemoryLifecycle): void {
  if (registeredAutomaticExtractionLifecycles.has(lifecycle)) return;
  registeredAutomaticExtractionLifecycles.add(lifecycle);
  lifecycle.onClose(() => {
    for (const [laneKey, pending] of pendingAutomaticExtractions) {
      if (pending.lifecycle !== lifecycle) continue;
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pendingAutomaticExtractions.delete(laneKey);
    }
  });
}

function resetAutomaticExtractionTimer(laneKey: string, pending: PendingAutomaticExtraction): void {
  if (pending.timer !== undefined) clearTimeout(pending.timer);
  pending.timer = setTimeout(() => {
    if (pendingAutomaticExtractions.get(laneKey) !== pending) return;
    pendingAutomaticExtractions.delete(laneKey);
    for (const [trigger, byRun] of pending.prepares) {
      for (const prepare of byRun.values()) pending.dispatch(trigger, prepare);
    }
  }, pending.idleMs);
  // A short-lived CLI may exit; its durable boundaries recover on the next run.
  pending.timer.unref();
}

function notifyAutomaticExtractionActivity(
  laneKey: string,
  lifecycle: AtomicMemoryLifecycle,
  dispatch: AutomaticExtractionDispatch,
  idleMs: number,
): void {
  const pending = pendingAutomaticExtractions.get(laneKey);
  if (!pending) return;
  registerAutomaticExtractionCleanup(lifecycle);
  pending.lifecycle = lifecycle;
  pending.dispatch = dispatch;
  pending.idleMs = idleMs;
  resetAutomaticExtractionTimer(laneKey, pending);
}

function scheduleAutomaticExtraction(
  laneKey: string,
  lifecycle: AtomicMemoryLifecycle,
  dispatch: AutomaticExtractionDispatch,
  idleMs: number,
  trigger: AutomaticExtractionTrigger,
  runId: string | undefined,
  prepare: AutomaticExtractionPrepare,
): void {
  registerAutomaticExtractionCleanup(lifecycle);
  let pending = pendingAutomaticExtractions.get(laneKey);
  if (!pending) {
    pending = { lifecycle, dispatch, idleMs, prepares: new Map() };
    pendingAutomaticExtractions.set(laneKey, pending);
  }
  pending.lifecycle = lifecycle;
  pending.dispatch = dispatch;
  pending.idleMs = idleMs;
  // The latest boundary for each trigger includes earlier durable boundaries.
  let byRun = pending.prepares.get(trigger);
  if (!byRun) {
    byRun = new Map();
    pending.prepares.set(trigger, byRun);
  }
  byRun.set(runId ?? "__unknown_run__", prepare);
  resetAutomaticExtractionTimer(laneKey, pending);
}

export function atomicMemoryDatabasePath(picoHome: string): string {
  return join(picoHome, "memory.sqlite");
}

/** Admission reads fail closed without turning an ordinary conversation into a memory error. */
export async function captureAtomicMemoryAdmission(options: {
  workDir: string;
  picoHome: string;
  supported: boolean;
  gate: () => Promise<MemoryGateResult>;
}): Promise<RuntimeMemoryExtractionBoundary> {
  if (!options.supported) return { disposition: "policy_denied" };
  let store: SqliteMemoryItemStore | undefined;
  try {
    store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(options.picoHome));
    const workspaceKey = resolvePicoPaths(options.workDir, { picoHome: options.picoHome }).workspace
      .id;
    const settings = await store.readSettings(workspaceKey);
    return {
      disposition:
        settings.enabled && settings.autoExtract && (await options.gate()).allowed
          ? "eligible"
          : "policy_denied",
      deletionRevision: await store.readDeletionRevision(),
      settingsVersion: settings.version,
    };
  } catch (error) {
    logger.debug({ error: String(error) }, "[Memory] automatic admission unavailable");
    return { disposition: "policy_denied" };
  } finally {
    try {
      store?.close();
    } catch (error) {
      logger.debug({ error: String(error) }, "[Memory] admission cleanup unavailable");
    }
  }
}

/** No retries outside the engine's per-range call budget. */
export class ProviderAtomicMemoryModel implements MemoryExtractionModel {
  constructor(private readonly provider: LLMProvider) {}
  async call(request: Parameters<MemoryExtractionModel["call"]>[0]): Promise<string> {
    const tools =
      request.stage !== "canonicalize" && this.provider.requestCapabilities?.toolChoiceNoneWithTools
        ? [...(request.sourceTools ?? [])]
        : [];
    const messages = buildMemoryRequestMessages(request, request.prompt, request.stage);
    const response = await withProviderCallContext({ purpose: "memory_review" }, () =>
      this.provider.generate(messages, tools, {
        ...(request.signal ? { signal: request.signal } : {}),
        timeoutMs: 60_000,
        ...(request.maxOutputTokens !== undefined
          ? { maxOutputTokens: request.maxOutputTokens }
          : {}),
        ...(request.trigger && request.operationId
          ? {
              contextFacts: {
                version: 1 as const,
                memory: {
                  trigger: request.trigger,
                  stage: request.stage,
                  operationId: request.operationId,
                },
              },
            }
          : {}),
        ...(tools.length ? { toolChoice: "none" as const } : {}),
      }),
    );
    if (response.toolCalls?.length) throw new Error("memory_model_returned_tools");
    return response.content;
  }
}

export interface AtomicMemoryModelLease {
  readonly model: MemoryExtractionModel;
  dispose?(): void | Promise<void>;
}
export interface AtomicMemoryRuntimeOptions {
  readonly workDir: string;
  readonly picoHome: string;
  readonly sessionId: string;
  readonly gate: (trigger?: MemoryExtractionSnapshot["trigger"]) => Promise<MemoryGateResult>;
  readonly modelFactory: () => Promise<AtomicMemoryModelLease>;
  readonly supported: boolean;
  readonly preserveSourceTools?: boolean;
  readonly contextWindowTokens?: number;
  readonly reservedOutputTokens?: number;
  readonly lifecycle?: AtomicMemoryLifecycle;
  readonly automaticExtractionIdleMs?: number;
  readonly onChanged?: () => void;
  readonly onContentRejected?: AtomicMemoryEngineOptions["onContentRejected"];
}

/** One foreground run owns snapshots; background tasks own their own connections/model leases. */
export class AtomicMemoryRuntime {
  private source: MemoryExtractionSnapshot | undefined;
  private extractRequestedRevision: number | undefined;
  private explicitExtractionSnapshot: MemoryExtractionSnapshot | undefined;
  private readonly completedRuns = new Set<string>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly workspaceKey: string;
  private readonly laneKey: string;
  private readonly lifecycle: AtomicMemoryLifecycle;
  private readonly automaticExtractionIdleMs: number;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryWakeAt: number | undefined;

  constructor(private readonly options: AtomicMemoryRuntimeOptions) {
    this.lifecycle = options.lifecycle ?? new AtomicMemoryLifecycle();
    this.automaticExtractionIdleMs =
      options.automaticExtractionIdleMs ?? AUTOMATIC_EXTRACTION_IDLE_MS;
    registerAutomaticExtractionCleanup(this.lifecycle);
    this.workspaceKey = resolvePicoPaths(options.workDir, {
      picoHome: options.picoHome,
    }).workspace.id;
    this.laneKey = `${options.picoHome}:${memorySessionKey(this.workspaceKey, options.sessionId)}`;
    this.lifecycle.onClose(() => {
      if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      this.recoveryWakeAt = undefined;
    });
  }

  async capture(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<void> {
    if (!this.options.supported) return;
    if (messages.some((message) => message.role === "user"))
      notifyAutomaticExtractionActivity(
        this.laneKey,
        this.lifecycle,
        (trigger, prepare) => this.enqueue(trigger, prepare),
        this.automaticExtractionIdleMs,
      );
    try {
      this.source = await this.snapshot("remember", await this.readDeletionRevision(), undefined, {
        messages: structuredClone(messages),
        tools: this.options.preserveSourceTools === false ? [] : structuredClone(tools),
        positions: messageEventPositions(messages),
      });
    } catch (error) {
      this.source = undefined;
      logger.debug({ error: String(error) }, "[Memory] source snapshot unavailable");
    }
  }

  async remember(signal?: AbortSignal): Promise<AtomicMemoryResult> {
    if (!this.options.supported) return unavailable("provider_unsupported");
    if (!this.source) return unavailable("source_unavailable");
    const snapshot = { ...this.source, ...(signal ? { signal } : {}) };
    return this.lifecycle.run(
      "remember",
      () =>
        sessionMemoryLane.run(GLOBAL_MEMORY_BACKGROUND_LANE, "foreground", () =>
          sessionMemoryLane.run(this.laneKey, "foreground", () => this.rememberFrozen(snapshot)),
        ),
      () => unavailable("draining"),
    );
  }

  private async rememberFrozen(
    snapshot: MemoryExtractionSnapshot,
    jobClaim?: MemoryExtractionJobClaim,
  ): Promise<AtomicMemoryResult> {
    let store: SqliteMemoryItemStore | undefined;
    let activeClaim = jobClaim;
    try {
      const entries = await this.readEntries();
      const completedRunIds = new Set(
        entries.flatMap(({ event }) =>
          event.kind === "run.terminal" &&
          event.data.status === "completed" &&
          !event.data.recovered
            ? [event.runId]
            : [],
        ),
      );
      const lastUser = snapshot.events.findLast((event) => event.role === "user");
      const started = entries.find(
        ({ event }) => event.kind === "run.started" && event.runId === snapshot.runId,
      );
      const prior =
        started &&
        entries.findLast(
          ({ event, sequence }) => event.kind === "run.terminal" && sequence < started.sequence,
        );
      const wrapperInput =
        lastUser &&
        prior?.event.runId === lastUser.runId &&
        prior.event.kind === "run.terminal" &&
        prior.event.data.status === "completed" &&
        !prior.event.data.recovered &&
        isDesktopInputWrapper(entries.filter(({ event }) => event.runId === lastUser.runId));
      const reference = resolveRequestedReferenceNote(snapshot, {
        completedRunIds,
        // Tool discovery/retries can start another Turn within the same Run.
        // The latest real User input still owns that Run's explicit request.
        ...(lastUser && (lastUser.runId === snapshot.runId || wrapperInput)
          ? { authorizationEventId: lastUser.eventId }
          : {}),
      });
      if (reference.status === "unresolved") return unavailable(reference.reason);
      if (snapshot.signal?.aborted) return unavailable("aborted");
      const gate = await this.options.gate("remember");
      if (!gate.allowed) return unavailable(gate.reason);
      if (this.lifecycle.isDraining) return unavailable("draining");
      if (!(await this.sessionAvailable())) return unavailable("session_unavailable");
      store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
      const settings = await store.readSettings(this.workspaceKey);
      if (!settings.enabled) return unavailable("memory_disabled");
      if (snapshot.signal?.aborted) return unavailable("aborted");
      if (!lastUser) return unavailable("source_unavailable");
      if (snapshot.deletionRevision !== (await store.readDeletionRevision()))
        return unavailable("memory_deleted");
      const referenceOperationId =
        reference.status === "resolved"
          ? `memory_reference_${createHash("sha256")
              .update(
                JSON.stringify([
                  snapshot.sessionId,
                  reference.authorizationEventId,
                  reference.targetEventId,
                ]),
              )
              .digest("hex")}`
          : undefined;
      let replayedReference: Awaited<ReturnType<SqliteMemoryItemStore["readOperation"]>>;
      if (!activeClaim) {
        const jobId = extractionJobId({
          workspaceKey: this.workspaceKey,
          sessionId: snapshot.sessionId,
          sourceEventId: lastUser.eventId,
          trigger: "remember",
        });
        const existingJob = await store.readExtractionJob(jobId);
        if (existingJob?.state === "settled" && referenceOperationId) {
          // A repeated tool call can add transcript context while retaining the same
          // human authorization and target. Replay only an actually committed note;
          // never reopen a settled job or recreate a corrected/deleted Item.
          replayedReference = await store.readOperation(referenceOperationId);
          if (!replayedReference) return unavailable("unavailable");
        } else {
          await store.enqueueExtractionJob({
            jobId,
            sessionId: snapshot.sessionId,
            workspaceKey: this.workspaceKey,
            workDir: this.options.workDir,
            sourceEventId: lastUser.eventId,
            sourceHash: extractionSourceHash(snapshot),
            sourceKind: "explicit",
            sourceOrdinal: lastUser.ordinal,
            throughOrdinal: lastUser.ordinal,
            trigger: "remember",
            deletionRevision: snapshot.deletionRevision,
            settingsVersion: settings.version,
            modelCallBudget: extractionModelCallBudget(snapshot),
            notBefore: Date.now(),
          });
          activeClaim = await store.claimExtractionJob({
            jobId,
            ownerId: extractionWorkerId(),
            now: Date.now(),
            leaseDurationMs: 10 * 60_000,
          });
          if (!activeClaim) {
            const existing = await store.readExtractionJob(jobId);
            if (existing?.state === "pending") this.scheduleRecoveryWake(existing.notBefore);
            if (existing?.state === "working" && existing.leaseUntil !== undefined)
              this.scheduleRecoveryWake(existing.leaseUntil);
            if (existing?.state !== "settled") return unavailable("remember_in_progress");
          }
        }
      }
      if (reference.status === "not_requested") {
        const result = await this.execute(snapshot, activeClaim);
        if (!jobClaim && activeClaim) await this.finishDirectRememberJob(store, activeClaim);
        return result;
      }
      const operationId = referenceOperationId!;
      const result =
        replayedReference ??
        (await store.applyMutations({
          operationId,
          expectedDeletionRevision: snapshot.deletionRevision,
          mutations: reference.items.map((item) => ({ type: "create", item })),
        }));
      if (activeClaim)
        await store.transitionExtractionJob({ claim: activeClaim, state: "settled" });
      const records = await Promise.all(
        result.results.map(({ itemId }) => store!.readItem(itemId)),
      );
      const requestedItems = records.flatMap((record) =>
        record?.item.lifecycleState === "active" &&
        (record.item.scopeType === "global" || record.item.scopeKey === this.workspaceKey)
          ? [{ itemId: record.item.itemId, content: record.item.content }]
          : [],
      );
      if (requestedItems.length) this.options.onChanged?.();
      return {
        operationId,
        sessionId: snapshot.sessionId,
        status: requestedItems.length ? "remembered" : "not_applicable",
        requestedItems,
        committedAt: result.committedAt,
      };
    } catch (error) {
      if (error instanceof MemoryItemStoreConflictError && error.reason === "deletion_conflict") {
        if (!jobClaim && activeClaim && store)
          await this.finishDirectRememberJob(store, activeClaim).catch((settlementError) =>
            logger.debug(
              { error: String(settlementError) },
              "[Memory] remember recovery unavailable",
            ),
          );
        return unavailable("memory_deleted");
      }
      logger.debug({ error: String(error) }, "[Memory] reference note unavailable");
      if (!jobClaim && activeClaim && store)
        await this.finishDirectRememberJob(store, activeClaim).catch((settlementError) =>
          logger.debug(
            { error: String(settlementError) },
            "[Memory] remember recovery unavailable",
          ),
        );
      return unavailable("unavailable");
    } finally {
      store?.close();
    }
  }

  async requestExtract(): Promise<{ status: "accepted" | "unavailable"; reason?: string }> {
    if (!this.options.supported) return { status: "unavailable", reason: "provider_unsupported" };
    const deletionRevision = await this.readDeletionRevision();
    const gate = await this.options.gate("extract");
    if (!gate.allowed) return { status: "unavailable", reason: gate.reason };
    if (this.lifecycle.isDraining) return { status: "unavailable", reason: "draining" };
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      const settings = await store.readSettings(this.workspaceKey);
      if (!settings.enabled || !settings.autoExtract)
        return { status: "unavailable", reason: "memory_disabled" };
      const sourceEvent = [...(this.source?.events ?? [])]
        .reverse()
        .find((event) => event.role === "user");
      if (!this.source || !sourceEvent)
        return { status: "unavailable", reason: "source_unavailable" };
      const snapshot: MemoryExtractionSnapshot = {
        ...this.source,
        trigger: "extract",
        sourceKind: "explicit",
        deletionRevision,
        settingsVersion: settings.version,
        runId: sourceEvent.runId,
        turnId: sourceEvent.turnId,
        boundaryOrdinal: sourceEvent.ordinal,
        boundaryEventId: sourceEvent.eventId,
        events: this.source.events.filter((event) => event.ordinal <= sourceEvent.ordinal),
      };
      const jobId = extractionJobId({
        workspaceKey: this.workspaceKey,
        sessionId: snapshot.sessionId,
        sourceEventId: sourceEvent.eventId,
        trigger: "extract",
      });
      await store.enqueueExtractionJob({
        jobId,
        sessionId: snapshot.sessionId,
        workspaceKey: this.workspaceKey,
        workDir: this.options.workDir,
        sourceEventId: sourceEvent.eventId,
        sourceHash: extractionSourceHash(snapshot),
        sourceKind: "explicit",
        sourceOrdinal: sourceEvent.ordinal,
        throughOrdinal: sourceEvent.ordinal,
        trigger: "extract",
        deletionRevision,
        settingsVersion: settings.version,
        modelCallBudget: extractionModelCallBudget(snapshot),
        notBefore: Date.now() + this.automaticExtractionIdleMs,
      });
      this.explicitExtractionSnapshot = snapshot;
      this.extractRequestedRevision = deletionRevision;
      pendingExplicitExtractions.add(this.laneKey);
      return { status: "accepted" };
    } catch (error) {
      logger.debug({ error: String(error) }, "[Memory] explicit extraction admission unavailable");
      return { status: "unavailable", reason: "unavailable" };
    } finally {
      store.close();
    }
  }

  async completed(runId: string): Promise<void> {
    if (!this.options.supported || this.completedRuns.has(runId)) return;
    this.completedRuns.add(runId);
    const requestedRevision = this.extractRequestedRevision;
    this.extractRequestedRevision = undefined;
    const hasExplicitExtraction =
      requestedRevision !== undefined || pendingExplicitExtractions.has(this.laneKey);
    if (hasExplicitExtraction) {
      const explicitSnapshot = this.explicitExtractionSnapshot;
      this.explicitExtractionSnapshot = undefined;
      if (explicitSnapshot)
        scheduleAutomaticExtraction(
          this.laneKey,
          this.lifecycle,
          (trigger, prepare) => this.enqueue(trigger, prepare),
          this.automaticExtractionIdleMs,
          "extract",
          explicitSnapshot.boundaryEventId,
          async () => explicitSnapshot,
        );
    }
    const entries = await this.readEntries();
    const terminal = entries.find(
      ({ event }) =>
        event.kind === "run.terminal" &&
        event.runId === runId &&
        event.data.status === "completed" &&
        !event.data.recovered,
    );
    if (!terminal || terminal.event.kind !== "run.terminal") return;
    if (hasExplicitExtraction) return;
    const admission = terminal.event.data.memoryExtractionBoundary;
    if (
      !admission ||
      admission.disposition !== "eligible" ||
      admission.deletionRevision === undefined ||
      admission.settingsVersion === undefined ||
      (requestedRevision !== undefined && requestedRevision !== admission.deletionRevision)
    )
      return;
    const snapshot = await this.snapshot("extract", admission.deletionRevision, terminal.sequence);
    if (!snapshot) return;
    const frozen = {
      ...snapshot,
      sourceKind: "terminal" as const,
      settingsVersion: admission.settingsVersion,
    };
    const jobId = extractionJobId({
      workspaceKey: this.workspaceKey,
      sessionId: frozen.sessionId,
      sourceEventId: terminal.event.eventId,
      trigger: "extract",
    });
    await this.persistJob({
      jobId,
      snapshot: frozen,
      sourceEventId: terminal.event.eventId,
      sourceKind: "terminal",
      sourceOrdinal: terminal.sequence,
      throughOrdinal: terminal.sequence,
    });
    scheduleAutomaticExtraction(
      this.laneKey,
      this.lifecycle,
      (trigger, prepare) => this.enqueue(trigger, prepare),
      this.automaticExtractionIdleMs,
      "extract",
      runId,
      async () => frozen,
    );
  }

  async compactionAdmission(): Promise<RuntimeMemoryExtractionBoundary | undefined> {
    if (!this.options.supported) return undefined;
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      const settings = await store.readSettings(this.workspaceKey);
      const generations = {
        deletionRevision: await store.readDeletionRevision(),
        settingsVersion: settings.version,
      };
      if (!settings.enabled || !settings.autoExtract)
        return { disposition: "policy_denied", ...generations };
      const gate = await this.options.gate("compaction");
      if (
        !gate.allowed &&
        !["unavailable", "draining", "configuration", "aborted"].includes(gate.reason)
      )
        return { disposition: "policy_denied", ...generations };
      return { disposition: "eligible", ...generations };
    } finally {
      store.close();
    }
  }

  /** @deprecated Use compactionAdmission to preserve the admitting generations. */
  async compactionDisposition(): Promise<"eligible" | "policy_denied" | undefined> {
    return (await this.compactionAdmission())?.disposition;
  }

  async checkpoint(checkpointId: string): Promise<void> {
    if (!this.options.supported) return;
    const entries = await this.readEntries();
    const checkpointRunId = entries.find(
      ({ event }) =>
        event.kind === "context.checkpoint.recorded" && event.data.checkpointId === checkpointId,
    )?.event.runId;
    const checkpoint = entries.find(
      ({ event }) =>
        event.kind === "context.checkpoint.recorded" && event.data.checkpointId === checkpointId,
    );
    if (!checkpoint || checkpoint.event.kind !== "context.checkpoint.recorded") return;
    const checkpointEvent = checkpoint.event;
    const admission = checkpointEvent.data.memoryExtractionBoundary;
    if (
      admission?.disposition !== "eligible" ||
      admission.deletionRevision === undefined ||
      admission.settingsVersion === undefined
    )
      return;
    const through = entries.find(
      (entry) => entry.event.eventId === checkpointEvent.data.throughEventId,
    );
    if (!through) return;
    const base = await this.snapshot("compaction", admission.deletionRevision, checkpoint.sequence);
    if (!base) return;
    const frozen = {
      ...base,
      sourceKind: "checkpoint" as const,
      settingsVersion: admission.settingsVersion,
      boundaryOrdinal: through.sequence,
      boundaryEventId: through.event.eventId,
      compactionCheckpointId: checkpointId,
    };
    const jobId = extractionJobId({
      workspaceKey: this.workspaceKey,
      sessionId: frozen.sessionId,
      sourceEventId: checkpointId,
      trigger: "compaction",
    });
    await this.persistJob({
      jobId,
      snapshot: frozen,
      sourceEventId: checkpointId,
      sourceKind: "checkpoint",
      sourceOrdinal: through.sequence,
      throughOrdinal: through.sequence,
    });
    scheduleAutomaticExtraction(
      this.laneKey,
      this.lifecycle,
      (trigger, prepare) => this.enqueue(trigger, prepare),
      this.automaticExtractionIdleMs,
      "compaction",
      checkpointRunId,
      async () => frozen,
    );
  }

  async drain(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  private async persistJob(input: {
    jobId: string;
    snapshot: MemoryExtractionSnapshot;
    sourceEventId: string;
    sourceKind: "terminal" | "checkpoint" | "explicit";
    sourceOrdinal: number;
    throughOrdinal: number;
  }): Promise<void> {
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      await store.enqueueExtractionJob({
        jobId: input.jobId,
        sessionId: input.snapshot.sessionId,
        workspaceKey: this.workspaceKey,
        workDir: this.options.workDir,
        sourceEventId: input.sourceEventId,
        sourceHash: extractionSourceHash(input.snapshot),
        sourceKind: input.sourceKind,
        sourceOrdinal: input.sourceOrdinal,
        throughOrdinal: input.throughOrdinal,
        trigger: input.snapshot.trigger,
        ...(input.snapshot.compactionCheckpointId
          ? { compactionCheckpointId: input.snapshot.compactionCheckpointId }
          : {}),
        deletionRevision: input.snapshot.deletionRevision,
        settingsVersion: input.snapshot.settingsVersion ?? 1,
        modelCallBudget: extractionModelCallBudget(input.snapshot),
        notBefore: Date.now() + this.automaticExtractionIdleMs,
      });
    } finally {
      store.close();
    }
  }

  async recoverPendingJobs(): Promise<number> {
    if (!this.options.supported) return 0;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryWakeAt = undefined;
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      const now = Date.now();
      const sessionId = memorySessionKey(this.workspaceKey, this.options.sessionId);
      const currentWorkspaceRoot = resolvePicoPaths(this.options.workDir, {
        picoHome: this.options.picoHome,
      }).workspace.root;
      let afterJobId: string | undefined;
      let nextWakeAt: number | undefined;
      let recovered = 0;
      for (;;) {
        const jobs = await store.listExtractionJobs({
          workspaceKey: this.workspaceKey,
          sessionId,
          ...(afterJobId ? { afterJobId } : {}),
          limit: 100,
        });
        if (jobs.length === 0) break;
        for (const job of jobs) {
          afterJobId = job.jobId;
          const jobWorkspaceRoot = resolvePicoPaths(job.workDir, {
            picoHome: this.options.picoHome,
          }).workspace.root;
          if (jobWorkspaceRoot !== currentWorkspaceRoot) continue;
          const dueAt = job.state === "working" ? (job.leaseUntil ?? now) : job.notBefore;
          if (dueAt > now) {
            nextWakeAt = nextWakeAt === undefined ? dueAt : Math.min(nextWakeAt, dueAt);
            continue;
          }
          const snapshot = await this.snapshotForJob(job);
          if (!snapshot) {
            const claim = await store.claimExtractionJob({
              jobId: job.jobId,
              ownerId: extractionWorkerId(),
              now: Date.now(),
              leaseDurationMs: 10 * 60_000,
            });
            if (claim)
              await store.transitionExtractionJob({
                claim,
                state: "blocked",
                reason: "source_unavailable",
              });
            continue;
          }
          if (job.sourceKind === "explicit") pendingExplicitExtractions.add(this.laneKey);
          this.enqueue(job.trigger === "remember" ? "extract" : job.trigger, async () => snapshot);
          recovered += 1;
        }
        if (jobs.length < 100) break;
      }
      if (nextWakeAt !== undefined) this.scheduleRecoveryWake(nextWakeAt);
      return recovered;
    } finally {
      store.close();
    }
  }

  private scheduleRecoveryWake(at: number): void {
    if (this.lifecycle.isDraining) return;
    if (this.recoveryWakeAt !== undefined && this.recoveryWakeAt <= at) return;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryWakeAt = at;
    this.recoveryTimer = setTimeout(
      () => {
        this.recoveryTimer = undefined;
        this.recoveryWakeAt = undefined;
        void this.recoverPendingJobs().catch((error) =>
          logger.warn({ error: String(error) }, "[Memory] scheduled recovery unavailable"),
        );
      },
      Math.max(1, Math.min(2_147_483_647, at - Date.now())),
    );
    this.recoveryTimer.unref();
  }

  private async finishDirectRememberJob(
    store: SqliteMemoryItemStore,
    claim: MemoryExtractionJobClaim,
  ): Promise<void> {
    const current = await store.readExtractionJob(claim.jobId);
    if (!current) return;
    if (current.state === "pending") {
      this.scheduleRecoveryWake(current.notBefore);
      return;
    }
    if (current.state === "working" && current.leaseUntil !== undefined)
      this.scheduleRecoveryWake(current.leaseUntil);
  }

  async reconcileAdmittedBoundaries(): Promise<number> {
    if (!this.options.supported) return 0;
    const entries = await this.readEntries();
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    let reconciled = 0;
    try {
      for (const entry of entries) {
        const { event } = entry;
        if (event.kind === "run.terminal") {
          const admission = event.data.memoryExtractionBoundary;
          if (
            event.data.status !== "completed" ||
            event.data.recovered ||
            admission?.disposition !== "eligible" ||
            admission.deletionRevision === undefined ||
            admission.settingsVersion === undefined
          )
            continue;
          const jobId = extractionJobId({
            workspaceKey: this.workspaceKey,
            sessionId: memorySessionKey(this.workspaceKey, this.options.sessionId),
            sourceEventId: event.eventId,
            trigger: "extract",
          });
          if (await store.readExtractionJob(jobId)) continue;
          const snapshot = await this.snapshot(
            "extract",
            admission.deletionRevision,
            entry.sequence,
          );
          if (!snapshot) continue;
          const frozen = {
            ...snapshot,
            sourceKind: "terminal" as const,
            settingsVersion: admission.settingsVersion,
          };
          await this.persistJob({
            jobId,
            snapshot: frozen,
            sourceEventId: event.eventId,
            sourceKind: "terminal",
            sourceOrdinal: entry.sequence,
            throughOrdinal: entry.sequence,
          });
          scheduleAutomaticExtraction(
            this.laneKey,
            this.lifecycle,
            (trigger, prepare) => this.enqueue(trigger, prepare),
            this.automaticExtractionIdleMs,
            "extract",
            event.runId,
            async () => frozen,
          );
          reconciled++;
          continue;
        }
        if (event.kind !== "context.checkpoint.recorded") continue;
        const admission = event.data.memoryExtractionBoundary;
        if (
          admission?.disposition !== "eligible" ||
          admission.deletionRevision === undefined ||
          admission.settingsVersion === undefined
        )
          continue;
        const jobId = extractionJobId({
          workspaceKey: this.workspaceKey,
          sessionId: memorySessionKey(this.workspaceKey, this.options.sessionId),
          sourceEventId: event.data.checkpointId,
          trigger: "compaction",
        });
        if (await store.readExtractionJob(jobId)) continue;
        const through = entries.find(
          (candidate) => candidate.event.eventId === event.data.throughEventId,
        );
        if (!through) continue;
        const snapshot = await this.snapshot(
          "compaction",
          admission.deletionRevision,
          entry.sequence,
        );
        if (!snapshot) continue;
        const frozen = {
          ...snapshot,
          sourceKind: "checkpoint" as const,
          settingsVersion: admission.settingsVersion,
          boundaryOrdinal: through.sequence,
          boundaryEventId: through.event.eventId,
          compactionCheckpointId: event.data.checkpointId,
        };
        await this.persistJob({
          jobId,
          snapshot: frozen,
          sourceEventId: event.data.checkpointId,
          sourceKind: "checkpoint",
          sourceOrdinal: through.sequence,
          throughOrdinal: through.sequence,
        });
        scheduleAutomaticExtraction(
          this.laneKey,
          this.lifecycle,
          (trigger, prepare) => this.enqueue(trigger, prepare),
          this.automaticExtractionIdleMs,
          "compaction",
          event.runId,
          async () => frozen,
        );
        reconciled++;
      }
      return reconciled;
    } finally {
      store.close();
    }
  }

  private async snapshotForJob(
    job: MemoryExtractionJob,
  ): Promise<MemoryExtractionSnapshot | undefined> {
    const entries = await this.readEntries();
    if (job.sourceKind === "terminal") {
      const source = entries.find((entry) => entry.event.eventId === job.sourceEventId);
      if (
        !source ||
        source.event.kind !== "run.terminal" ||
        source.event.data.status !== "completed" ||
        source.event.data.recovered ||
        source.event.data.memoryExtractionBoundary?.disposition !== "eligible" ||
        source.event.data.memoryExtractionBoundary.deletionRevision !== job.deletionRevision ||
        source.event.data.memoryExtractionBoundary.settingsVersion !== job.settingsVersion
      )
        return undefined;
      const snapshot = await this.snapshot("extract", job.deletionRevision, job.throughOrdinal);
      return snapshot && extractionSourceHash(snapshot) === job.sourceHash
        ? { ...snapshot, sourceKind: "terminal", settingsVersion: job.settingsVersion }
        : undefined;
    }
    if (job.sourceKind === "checkpoint") {
      const checkpoint = entries.find(
        (entry) =>
          entry.event.kind === "context.checkpoint.recorded" &&
          entry.event.data.checkpointId === job.sourceEventId,
      );
      if (
        !checkpoint ||
        checkpoint.event.kind !== "context.checkpoint.recorded" ||
        checkpoint.event.data.memoryExtractionBoundary?.disposition !== "eligible" ||
        checkpoint.event.data.memoryExtractionBoundary.deletionRevision !== job.deletionRevision ||
        checkpoint.event.data.memoryExtractionBoundary.settingsVersion !== job.settingsVersion
      )
        return undefined;
      const checkpointEvent = checkpoint.event;
      const through = entries.find(
        (entry) => entry.event.eventId === checkpointEvent.data.throughEventId,
      );
      if (!through || through.sequence !== job.throughOrdinal) return undefined;
      const snapshot = await this.snapshot("compaction", job.deletionRevision, checkpoint.sequence);
      return snapshot && extractionSourceHash(snapshot) === job.sourceHash
        ? {
            ...snapshot,
            sourceKind: "checkpoint",
            boundaryOrdinal: through.sequence,
            boundaryEventId: through.event.eventId,
            settingsVersion: job.settingsVersion,
            compactionCheckpointId: checkpoint.event.data.checkpointId,
          }
        : undefined;
    }
    const source = entries.find(
      (entry) => entry.event.eventId === job.sourceEventId && entry.sequence === job.throughOrdinal,
    );
    if (
      !source ||
      source.event.kind !== "message.committed" ||
      source.event.data.message.role !== "user"
    )
      return undefined;
    const snapshot = await this.snapshot(job.trigger, job.deletionRevision, job.throughOrdinal);
    return snapshot && extractionSourceHash(snapshot) === job.sourceHash
      ? {
          ...snapshot,
          sourceKind: "explicit",
          boundaryOrdinal: source.sequence,
          boundaryEventId: source.event.eventId,
          settingsVersion: job.settingsVersion,
        }
      : undefined;
  }

  private async executeScheduled(snapshot: MemoryExtractionSnapshot): Promise<void> {
    const sourceKind = snapshot.sourceKind ?? "terminal";
    const sourceEventId =
      sourceKind === "checkpoint" ? snapshot.compactionCheckpointId : snapshot.boundaryEventId;
    if (!sourceEventId) return;
    const jobId = extractionJobId({
      workspaceKey: this.workspaceKey,
      sessionId: snapshot.sessionId,
      sourceEventId,
      trigger: snapshot.trigger,
    });
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      const claim = await store.claimExtractionJob({
        jobId,
        ownerId: extractionWorkerId(),
        now: Date.now(),
        leaseDurationMs: 10 * 60_000,
      });
      if (!claim) return;
      const executionSnapshot = {
        ...snapshot,
        deletionRevision: claim.deletionRevision,
        settingsVersion: claim.settingsVersion,
      };
      const pendingFailure = await store.readPendingExtractionFailure(snapshot.sessionId);
      const retrySnapshot = pendingFailure
        ? {
            ...executionSnapshot,
            recoveryForOperationId: pendingFailure.firstOperationId,
          }
        : executionSnapshot;
      const result =
        claim.trigger === "remember"
          ? await this.rememberFrozen(retrySnapshot, claim)
          : await this.execute(retrySnapshot, claim);
      const current = await store.readExtractionJob(jobId);
      if (
        result.status === "unavailable" &&
        current?.state === "working" &&
        current.fencingToken === claim.fencingToken
      ) {
        await store.transitionExtractionJob({
          claim,
          state: "blocked",
          reason: result.reason ?? "extraction_unavailable",
        });
      }
      const settled = await store.readExtractionJob(jobId);
      if (settled?.state === "pending") this.scheduleRecoveryWake(settled.notBefore);
      if (
        claim.sourceKind === "explicit" &&
        settled &&
        settled.state !== "pending" &&
        settled.state !== "working"
      )
        pendingExplicitExtractions.delete(this.laneKey);
    } finally {
      store.close();
    }
  }

  private enqueue(
    trigger: "extract" | "compaction",
    prepare: () => Promise<MemoryExtractionSnapshot | undefined>,
  ): void {
    const task = this.lifecycle.run(
      trigger,
      async () => {
        const snapshot = await prepare();
        if (snapshot)
          await sessionMemoryLane.run(GLOBAL_MEMORY_BACKGROUND_LANE, "background", () =>
            sessionMemoryLane.run(this.laneKey, "background", () =>
              this.executeScheduled(snapshot),
            ),
          );
      },
      () => undefined,
    );
    this.background.add(task);
    void task
      .catch((error) =>
        logger.warn({ error: String(error) }, "[Memory] background extraction unavailable"),
      )
      .finally(() => this.background.delete(task));
  }

  private async execute(
    snapshot: MemoryExtractionSnapshot,
    jobClaim?: MemoryExtractionJobClaim,
  ): Promise<AtomicMemoryResult> {
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    let lease: AtomicMemoryModelLease | undefined;
    try {
      const gate = async (
        trigger: MemoryExtractionSnapshot["trigger"],
      ): Promise<MemoryGateResult> => {
        const upper = await this.options.gate(trigger);
        if (!upper.allowed) return upper;
        // Session deletion stops new extraction but does not remove committed memory.
        if (!(await this.sessionAvailable()))
          return { allowed: false, reason: "session_unavailable" };
        const settings = await store.readSettings(this.workspaceKey);
        if (!settings.enabled || (trigger !== "remember" && !settings.autoExtract))
          return { allowed: false, reason: "memory_disabled" };
        if (
          trigger !== "remember" &&
          snapshot.settingsVersion !== undefined &&
          snapshot.settingsVersion !== settings.version
        )
          return { allowed: false, reason: "memory_disabled" };
        return this.lifecycle.isDraining
          ? { allowed: false, reason: "draining" }
          : { allowed: true };
      };
      const model: MemoryExtractionModel = {
        call: async (request) => {
          if (jobClaim) {
            if (!request.operationId)
              throw new Error("memory_extraction_operation_identity_missing");
            await store.reserveExtractionModelCall(jobClaim, request.operationId);
          }
          lease ??= await this.options.modelFactory();
          return lease.model.call(request);
        },
      };
      const engineStore = jobClaim
        ? new Proxy(store, {
            get(target, property) {
              if (property === "commitExtraction")
                return (request: Parameters<typeof store.commitExtraction>[0]) =>
                  store.commitExtraction({ ...request, jobClaim });
              if (property === "settleExtractionFailure")
                return (request: Parameters<typeof store.settleExtractionFailure>[0]) =>
                  store.settleExtractionFailure({ ...request, jobClaim });
              const value = Reflect.get(target, property, target) as unknown;
              return typeof value === "function" ? value.bind(target) : value;
            },
          })
        : store;
      const result = await new AtomicMemoryExtractionEngine({
        store: engineStore,
        model,
        gate,
        ...(this.options.onContentRejected
          ? { onContentRejected: this.options.onContentRejected }
          : {}),
      }).execute(snapshot);
      if (jobClaim && result.status !== "unavailable")
        await store.transitionExtractionJob({ claim: jobClaim, state: "settled" });
      if (
        snapshot.trigger !== "remember" &&
        result.status !== "unavailable" &&
        !result.skipReason
      ) {
        let consolidationLease: AtomicMemoryModelLease | undefined;
        try {
          await consolidateAutomaticMemory({
            store,
            model: {
              call: async (request) => {
                consolidationLease ??= await this.options.modelFactory();
                return consolidationLease.model.call(request);
              },
            },
            ...(this.options.contextWindowTokens !== undefined
              ? { contextWindowTokens: this.options.contextWindowTokens }
              : {}),
            ...(this.options.reservedOutputTokens !== undefined
              ? { reservedOutputTokens: this.options.reservedOutputTokens }
              : {}),
            isAllowed: async () => (await gate(snapshot.trigger)).allowed,
          });
        } catch (error) {
          logger.debug({ error: String(error) }, "[Memory] automatic consolidation unavailable");
        } finally {
          await consolidationLease?.dispose?.();
        }
      }
      if (result.status === "unavailable" && result.reason === "retry_later") {
        const pending = await store.readPendingExtractionFailure(snapshot.sessionId);
        if (pending)
          return unavailable(
            pending.firstFailureClass === "provider"
              ? "provider_review_failed"
              : pending.firstFailureClass === "evidence"
                ? "evidence_rejected"
                : "invalid_memory_response",
          );
      }
      if (result.status !== "unavailable") this.options.onChanged?.();
      return result;
    } finally {
      try {
        await lease?.dispose?.();
      } finally {
        store.close();
      }
    }
  }

  private async sessionAvailable(): Promise<boolean> {
    const paths = resolvePicoPaths(this.options.workDir, { picoHome: this.options.picoHome });
    const store = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
    try {
      const entry = await store.findSessionCatalogEntry(this.options.sessionId);
      return !!entry && !entry.isArchived;
    } finally {
      store.close();
    }
  }

  private async readEntries(): Promise<readonly RuntimeEventStoreEntry[]> {
    const paths = resolvePicoPaths(this.options.workDir, { picoHome: this.options.picoHome });
    const store = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
    try {
      return await store.readSessionEntries(this.options.sessionId);
    } finally {
      store.close();
    }
  }

  private async readDeletionRevision(): Promise<number> {
    const store = new SqliteMemoryItemStore(atomicMemoryDatabasePath(this.options.picoHome));
    try {
      return await store.readDeletionRevision();
    } finally {
      store.close();
    }
  }

  private async snapshot(
    trigger: MemoryExtractionSnapshot["trigger"],
    deletionRevision: number,
    maxSequence?: number,
    source?: {
      messages: readonly Message[];
      tools: readonly ToolDefinition[];
      positions: Readonly<Record<string, readonly number[]>>;
    },
  ): Promise<MemoryExtractionSnapshot | undefined> {
    const all = await this.readEntries();
    const entries = all.filter(
      (entry) => maxSequence === undefined || entry.sequence <= maxSequence,
    );
    const last = entries.at(-1);
    if (!last) return undefined;
    // Verify checkpoint digests using the same canonical read model as the main agent.
    materializeRuntimeHistory(entries.map((entry) => entry.event));
    const events = entries.map(({ event, sequence }) => {
      const message =
        event.kind === "message.committed" && event.visibility === "model" && !event.partial
          ? event.data.message
          : undefined;
      const visible = message && !isMessageHiddenFromTranscript(message) && !message.toolCallId;
      const user =
        visible &&
        message.role === "user" &&
        (message.providerData?.["picoKind"] === undefined ||
          message.providerData?.["picoKind"] === "desktop_user_input" ||
          message.providerData?.["picoKind"] === "steer");
      return {
        ordinal: sequence,
        eventId: event.eventId,
        runId: event.runId,
        turnId: event.turnId,
        observedAt: Date.parse(event.at),
        role: user
          ? ("user" as const)
          : visible && message.role === "assistant"
            ? ("assistant" as const)
            : ("other" as const),
        text: visible ? message.content : "",
      };
    });
    const checkpoints = entries.flatMap(({ event, sequence }) => {
      if (event.kind !== "context.checkpoint.recorded") return [];
      const through = entries.find((entry) => entry.event.eventId === event.data.throughEventId);
      if (!through) throw new Error("memory_checkpoint_boundary_missing");
      const admission = event.data.memoryExtractionBoundary;
      return [
        {
          checkpointId: event.data.checkpointId,
          ordinal: sequence,
          throughOrdinal: through.sequence,
          ...(admission
            ? {
                // Legacy tagged checkpoints have coverage but no recoverable authorization.
                disposition:
                  admission.deletionRevision !== undefined &&
                  admission.settingsVersion !== undefined
                    ? admission.disposition
                    : ("policy_denied" as const),
                ...(admission.deletionRevision !== undefined
                  ? { deletionRevision: admission.deletionRevision }
                  : {}),
                ...(admission.settingsVersion !== undefined
                  ? { settingsVersion: admission.settingsVersion }
                  : {}),
              }
            : { bootstrap: true }),
        },
      ];
    });
    const completedBoundaries = entries.flatMap(({ event, sequence }) => {
      if (event.kind !== "run.terminal") return [];
      const admission = event.data.memoryExtractionBoundary;
      // Desktop input commits can use a small synthetic Run before the actual
      // AgentRuntime resumes. Its user message belongs to that following admission,
      // so this input-only wrapper must not become a legacy policy barrier.
      if (!admission && event.data.status === "completed" && !event.data.recovered) {
        if (isDesktopInputWrapper(entries.filter((entry) => entry.event.runId === event.runId)))
          return [];
      }
      return [
        {
          ordinal: sequence,
          disposition:
            event.data.status === "completed" && !event.data.recovered && admission
              ? admission.disposition
              : ("policy_denied" as const),
          ...(admission?.deletionRevision !== undefined
            ? { deletionRevision: admission.deletionRevision }
            : {}),
          ...(admission?.settingsVersion !== undefined
            ? { settingsVersion: admission.settingsVersion }
            : {}),
        },
      ];
    });
    let settingsVersion: number;
    const settingsStore = new SqliteMemoryItemStore(
      atomicMemoryDatabasePath(this.options.picoHome),
    );
    try {
      settingsVersion = (await settingsStore.readSettings(this.workspaceKey)).version;
    } finally {
      settingsStore.close();
    }
    const messages =
      source?.messages ??
      (trigger === "extract" && this.source?.sourceMessages
        ? [
            ...this.source.sourceMessages,
            ...events
              .filter((e) => e.ordinal > this.source!.boundaryOrdinal && e.role === "assistant")
              .map((e) => ({ role: "assistant" as const, content: e.text })),
          ]
        : events
            .filter((e) => e.role !== "other")
            .map((e) => ({ role: e.role as "user" | "assistant", content: e.text })));
    const sourceEventMessagePositions =
      source?.positions ??
      (trigger === "extract" && this.source?.sourceMessages
        ? this.source.sourceEventMessagePositions
        : Object.fromEntries(
            events
              .filter((event) => event.role !== "other")
              .map((event, index) => [event.eventId, [index]]),
          ));
    return {
      trigger,
      deletionRevision,
      sessionId: memorySessionKey(this.workspaceKey, this.options.sessionId),
      workspaceKey: this.workspaceKey,
      runId: last.event.runId,
      turnId: last.event.turnId,
      boundaryOrdinal: last.sequence,
      boundaryEventId: last.event.eventId,
      events,
      checkpoints,
      completedBoundaries,
      settingsVersion,
      sourceMessages: messages,
      ...(sourceEventMessagePositions !== undefined ? { sourceEventMessagePositions } : {}),
      ...(this.options.contextWindowTokens !== undefined
        ? { contextWindowTokens: this.options.contextWindowTokens }
        : {}),
      ...(this.options.reservedOutputTokens !== undefined
        ? { reservedOutputTokens: this.options.reservedOutputTokens }
        : {}),
      ...(source?.tools
        ? { sourceTools: source.tools }
        : this.source?.sourceTools
          ? { sourceTools: this.source.sourceTools }
          : {}),
    };
  }
}

function unavailable(reason: string): AtomicMemoryResult {
  return { status: "unavailable", reason, requestedItems: [] };
}

function extractionModelCallBudget(snapshot: MemoryExtractionSnapshot): number {
  const ranges = new Set<number>([
    ...(snapshot.completedBoundaries ?? []).map((boundary) => boundary.ordinal),
    ...(snapshot.checkpoints ?? [])
      .filter((checkpoint) => !checkpoint.bootstrap)
      .map((checkpoint) => checkpoint.throughOrdinal),
    snapshot.boundaryOrdinal,
  ]);
  return Math.min(600, Math.max(6, ranges.size * 6));
}

function extractionJobId(input: {
  workspaceKey: string;
  sessionId: string;
  sourceEventId: string;
  trigger: MemoryExtractionSnapshot["trigger"];
}): string {
  return `memory_job_${createHash("sha256")
    .update(
      JSON.stringify([input.workspaceKey, input.sessionId, input.sourceEventId, input.trigger]),
    )
    .digest("hex")}`;
}

function extractionSourceHash(snapshot: MemoryExtractionSnapshot): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        trigger: snapshot.trigger,
        boundaryOrdinal: snapshot.boundaryOrdinal,
        boundaryEventId: snapshot.boundaryEventId,
        compactionCheckpointId: snapshot.compactionCheckpointId,
        events: snapshot.events.map((event) => [
          event.ordinal,
          event.eventId,
          event.runId,
          event.turnId,
          event.observedAt,
          event.role,
          event.text,
        ]),
      }),
    )
    .digest("hex");
}

function extractionWorkerId(): string {
  return `${process.pid}_${randomUUID()}`;
}

function isDesktopInputWrapper(entries: readonly RuntimeEventStoreEntry[]): boolean {
  const desktopInput = ({ event }: RuntimeEventStoreEntry): boolean =>
    event.kind === "message.committed" &&
    event.data.message.role === "user" &&
    event.data.message.providerData?.["picoKind"] === "desktop_user_input";
  return (
    entries.some(desktopInput) &&
    entries.every(
      (entry) =>
        entry.event.kind === "run.started" ||
        entry.event.kind === "run.terminal" ||
        desktopInput(entry),
    )
  );
}

function messageEventPositions(messages: readonly Message[]): Record<string, number[]> {
  const positions: Record<string, number[]> = {};
  messages.forEach((message, index) => {
    const eventId = message[RUNTIME_MESSAGE_EVENT_ID];
    if (eventId) (positions[eventId] ??= []).push(index);
  });
  return positions;
}
