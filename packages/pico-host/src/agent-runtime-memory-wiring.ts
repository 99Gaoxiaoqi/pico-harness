import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type {
  ExperienceDiagnostic,
  MemoryAutoRecallScope,
  MemoryRecallMode,
  MemoryRecallTrace,
  MemoryRecallTriggerPolicy,
  Message,
  RuntimeMemoryExtractionBoundary,
  ToolCall,
  ToolResultEnvelope,
} from "@pico/core";
import { raceWithDeadlineReject } from "@pico/core/async";
import { evaluateToolPermission } from "@pico/core/tool-permission-policy";
import {
  ATOMIC_MEMORY_CONTEXT_LIMITS,
  AtomicMemoryContextBuilder,
  type AtomicMemoryContextOptions,
  type AtomicMemorySelectionCandidate,
} from "@pico/runtime/atomic-memory/context-builder";
import {
  createCaseRecallTrace,
  createMemoryRecallTrace,
  memoryRecallCaseSelectedItem,
  MemoryRecallRequestTracker,
  type AtomicMemoryLifecycle,
  type PreparedMemoryRecallDiagnostic,
  type RuntimeCleanupScope,
} from "@pico/runtime";
import type { GoalManager } from "@pico/runtime/goal-manager";
import type { SqliteSessionWorkbarRepository } from "@pico/storage";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import {
  AtomicMemoryRuntime,
  atomicMemoryDatabasePath,
  captureAtomicMemoryAdmission,
  type AtomicMemoryModelLease,
} from "./atomic-memory-runtime.js";
import type { PreparedBackgroundAutonomousPolicy } from "./background-autonomous-policy.js";
import type { ExecutionEvidenceIO } from "./execution-learning-evidence.js";
import { executionLearningHost } from "./execution-learning-host.js";
import {
  createExecutionLearningIO,
  executionClaimMatches,
  executionLearningRecallTargets,
} from "./execution-learning-recall.js";
import { ExecutionLearningRuntime } from "./execution-learning-runtime.js";
import {
  getExecutionLearningWorker,
  type ExecutionLearningWorkerOptions,
} from "./execution-learning-worker.js";
import { ExperienceFeedbackRuntime } from "./experience-feedback-runtime.js";
import { logger } from "./logger.js";
import { selectMemories } from "./memory-selector.js";
import { isCredentialShapedQuery, redactMemoryContent } from "./memory-redaction.js";
import {
  memoryRecallRequestText,
  resolveMemoryRecallMode,
  resolveMemoryRecallQuery,
} from "./memory-recall-query.js";
import { evaluateAdaptiveTrigger } from "./memory-trigger-policy.js";
import {
  collectMemorySearchSignals,
  normalizeMemorySearchText,
} from "@pico/core/atomic-memory-search";
import { buildMemorySearchTool, buildMemoryTriggerTools } from "./memory-trigger-tools.js";
import { currentRuntimeRun } from "./product-runtime-run.js";
import { readSessionInputArtifact } from "./session-input-attachments.js";
import type { Session } from "@pico/pico-host/session";
import {
  searchTaskExperienceCases,
  taskExperienceRecallTargets,
  type ReviewedExperienceTarget,
} from "./task-experience-recall.js";
import {
  TaskExperienceRuntime,
  canonicalTaskArguments,
  type TaskExperienceRuntimeOptions,
} from "./task-experience-runtime.js";
import {
  spreadsheetInputHasFiniteNumbers,
  taskInputArtifactIds,
  validateSpreadsheetTaskExperience,
} from "./task-experience-validation.js";
import type { ToolRegistry } from "@pico/pico-host/tool-registry";
import type { WorkspaceRoots } from "@pico/pico-host/workspace-roots";
import { WorkspaceTrustStore } from "./workspace-trust.js";

export type AgentMemoryRuntimeEnv = Readonly<Record<string, string | undefined>>;

export interface AgentMemoryWiringHost {
  readonly memoryTrustStore?: WorkspaceTrustStore;
  readonly atomicMemoryLifecycle?: AtomicMemoryLifecycle;
  readonly atomicMemoryExtractionIdleMs?: number;
  readonly memoryChangedSink?: () => void;
  readonly memoryLearningChangedSink?: (change: {
    workspacePath: string;
    workspaceKey: string;
    revision: number;
  }) => void;
  readonly executionLearningWorkerOptions?: Pick<
    ExecutionLearningWorkerOptions,
    "idleMs" | "pollMs"
  >;
  readonly atomicMemoryModelFactory?: () => Promise<AtomicMemoryModelLease>;
  /** Host-resolved config skeleton; this phase stores it without changing recall behavior. */
  readonly memoryRecallMode?: MemoryRecallMode;
  /** Shadow selector: observe model choices without changing injection. */
  readonly memoryRecallShadow?: boolean;
  /** "user_turn" builds once per user event; "model_turn" keeps legacy per-turn builds. */
  readonly memoryAutoRecallScope?: MemoryAutoRecallScope;
  /** Automatic recall budget; user config rejects out-of-range values, internal callers clamp. */
  readonly memoryAutoMaxItems?: number;
  readonly memoryAutoMaxTokens?: number;
  /** "always" preserves the existing trigger behavior; "adaptive" gates predictable misses. */
  readonly memoryRecallTriggerPolicy?: MemoryRecallTriggerPolicy;
  readonly memoryRecallTriggerNoHits?: number;
  readonly memoryRecallTriggerMaxSkips?: number;
  /** Lexical recency multiplier for Items older than 90 days. */
  readonly memoryRecallDecayFactor?: number;
  /** Foreground guard for experience-ledger bookkeeping (production default 100 ms). */
  readonly experienceFeedbackDeadlineMs?: number;
  /** Host opt-in for experimental learning from purely successful runs. */
  readonly allowSuccessfulLearning?: boolean;
  readonly hostRunId?: string;
  readonly isolatedHeadless?: boolean;
  /** Trusted child identity hides recall/extraction like the old inline wiring. */
  readonly configuredSubagentChild: boolean;
  readonly agentGraphKind?: "root" | "operator";
}

export interface AgentMemoryWiringOptions {
  readonly session: Session;
  readonly workDir: string;
  readonly picoHome: string;
  readonly runtimeEnv: AgentMemoryRuntimeEnv;
  readonly initialPrompt: string;
  readonly host: AgentMemoryWiringHost;
  readonly backgroundPolicy: PreparedBackgroundAutonomousPolicy | undefined;
  readonly collaborationMode: () => "agent" | "plan" | "research";
  readonly allowedTools: () => readonly string[] | undefined;
  readonly cleanupScope: RuntimeCleanupScope;
}

export interface AgentMemoryRegistryInput {
  readonly registry: ToolRegistry;
  readonly sessionTaskRepository: SqliteSessionWorkbarRepository;
  readonly goalManager: GoalManager;
  readonly processSandboxScratchRoot: string;
  readonly workspaceRoots: WorkspaceRoots;
  readonly permissionMode: () => "ask" | "auto" | "full-access";
  readonly modelRoute: {
    readonly providerId: string;
    readonly modelId: string;
    readonly configRevision: string;
  };
}

export interface AgentMemoryRecallInput {
  readonly prompt: string;
  readonly eventId?: string;
  readonly inheritedConversation: boolean;
}

export interface PreparedRecallDispatch {
  readonly providerCallId: string;
  readonly physicalAttemptId: string;
  readonly runId: string;
  readonly diagnostic: PreparedMemoryRecallDiagnostic;
}

/** Run-scoped marker for the served automatic recall turn; no block reuse. */
interface AutoRecallTurnMarker {
  readonly key: string;
  readonly revision: string;
  readonly settingsVersion: number;
}

const UNAVAILABLE_RECALL_REVISION = "";
const UNAVAILABLE_RECALL_SETTINGS_VERSION = -1;

/**
 * GOV-26 phase 1：AgentRuntime 的记忆/经验接线。
 *
 * Owns the workspace trust gate, atomic-memory recall/extraction runtimes, the
 * execution-learning worker registration, and the experience feedback ledger.
 * AgentRuntime keeps only construction order and delegates lifecycle calls here.
 */
export class AgentMemoryWiring {
  readonly memoryTrustStore: WorkspaceTrustStore;
  readonly memoryWorkspaceKey: string;
  readonly recallTracker: MemoryRecallRequestTracker;
  /** Resolved once per Run; Wave 2 will branch on this value. */
  readonly recallMode: MemoryRecallMode;
  readonly recallShadow: boolean;
  readonly autoRecallScope: MemoryAutoRecallScope;
  readonly autoMaxItems: number;
  readonly autoMaxTokens: number;
  readonly recallTriggerPolicy: MemoryRecallTriggerPolicy;
  readonly recallTriggerNoHits: number;
  readonly recallTriggerMaxSkips: number;
  readonly recallDecayFactor: number;

  private readonly experienceReferenceQueries = new Map<string, string>();
  private readonly experienceDiagnosticWrites = new Set<Promise<void>>();
  private readonly shadowWrites = new Set<Promise<void>>();
  private readonly surfacedItemIds = new Set<string>();
  private readonly triggerStats = { skipped: 0, forced: 0 };
  /** Run marker: which user turn automatic recall already served and its validity. */
  private autoRecallTurn: AutoRecallTurnMarker | undefined;
  private autoRecallSkips = 0;
  private readonly learningUserInputs = new Set<string>();
  /** Session-local automatic-recall throttle; one workspace per wiring instance. */
  private readonly recallFrequency = new Map<
    string,
    { consecutiveNoHits: number; skipRemaining: number }
  >();
  private readonly experienceFeedbackDeadlineMs: number;

  private memoryRepository: SqliteMemoryItemStore | undefined;
  private memoryContextBuilder: AtomicMemoryContextBuilder | undefined;
  private atomicMemoryRuntime: AtomicMemoryRuntime | undefined;
  private executionLearningRuntime: ExecutionLearningRuntime | undefined;
  private taskExperienceRuntime: TaskExperienceRuntime | undefined;
  private experienceFeedbackRuntime: ExperienceFeedbackRuntime | undefined;
  private learningIO: ExecutionEvidenceIO | undefined;
  private recallWorkspaceRoots: WorkspaceRoots | undefined;
  private currentExperienceInput: string;
  private memoryRunAdmission: RuntimeMemoryExtractionBoundary | undefined;
  private reviewedRecallTargets: (
    query: string,
    candidateId?: string,
    onLimited?: () => void,
  ) => Promise<readonly ReviewedExperienceTarget[]> = async () => [];
  private experienceRecallAllowed: NonNullable<AtomicMemoryContextOptions["experienceAllowed"]> =
    async () => true;
  private experienceDiagnosticSink: (phase: ExperienceDiagnostic["phase"], reason: string) => void =
    () => {};
  private memoryModelFactory: (() => Promise<AtomicMemoryModelLease>) | undefined;
  private registered = false;

  private constructor(private readonly options: AgentMemoryWiringOptions) {
    const { session, picoHome, workDir } = options;
    this.currentExperienceInput = options.initialPrompt;
    this.experienceFeedbackDeadlineMs =
      options.host.experienceFeedbackDeadlineMs !== undefined &&
      Number.isFinite(options.host.experienceFeedbackDeadlineMs) &&
      options.host.experienceFeedbackDeadlineMs > 0
        ? options.host.experienceFeedbackDeadlineMs
        : 100;
    this.memoryTrustStore =
      options.host.memoryTrustStore ?? new WorkspaceTrustStore({ userStateDirectory: picoHome });
    this.memoryWorkspaceKey = resolvePicoPaths(workDir, { picoHome }).workspace.id;
    this.recallMode = resolveMemoryRecallMode(options.host.memoryRecallMode);
    this.recallShadow = options.host.memoryRecallShadow === true;
    this.autoRecallScope =
      options.host.memoryAutoRecallScope === "model_turn" ? "model_turn" : "user_turn";
    this.autoMaxItems = boundedInteger(options.host.memoryAutoMaxItems, 4, 1, 10);
    this.autoMaxTokens = boundedInteger(options.host.memoryAutoMaxTokens, 480, 320, 1024);
    this.recallTriggerPolicy = options.host.memoryRecallTriggerPolicy ?? "always";
    this.recallTriggerNoHits = boundedInteger(options.host.memoryRecallTriggerNoHits, 5, 1, 20);
    this.recallTriggerMaxSkips = boundedInteger(options.host.memoryRecallTriggerMaxSkips, 3, 0, 10);
    this.recallDecayFactor = boundedFactor(options.host.memoryRecallDecayFactor, 0.5);

    this.recallTracker = new MemoryRecallRequestTracker({
      record: async (trace) => {
        const run = currentRuntimeRun();
        return run?.claimsSession(session) ? run.recordRecall(trace) : undefined;
      },
      readHistory: async () => {
        const slice = await session.runtimeEventStore?.readSessionEntriesOfKinds(session.id, [
          "memory.recall.recorded",
        ]);
        return (slice?.entries ?? []).flatMap(({ event }) =>
          event.kind === "memory.recall.recorded" &&
          event.data.workspaceKey === this.memoryWorkspaceKey
            ? [{ eventId: event.eventId, trace: event.data }]
            : [],
        );
      },
      onUnavailable: () => {
        logger.warn("[Memory] recall trace unavailable");
        this.experienceDiagnosticSink("reference", "experience_feedback_unavailable");
      },
    });

    options.cleanupScope.register("Workspace memory repository", async () => {
      await Promise.allSettled([...this.experienceDiagnosticWrites, ...this.shadowWrites]);
      this.memoryRepository?.close();
    });
  }

  static async create(options: AgentMemoryWiringOptions): Promise<AgentMemoryWiring> {
    const wiring = new AgentMemoryWiring(options);
    await wiring.initializeRecall();
    return wiring;
  }

  get memoryHooks(): AtomicMemoryRuntime | undefined {
    return this.atomicMemoryRuntime;
  }

  /** AgentEngine installs the post-tool hook only when a learning ledger exists. */
  get hasPostToolResult(): boolean {
    return !!(
      this.executionLearningRuntime ||
      this.taskExperienceRuntime ||
      this.experienceFeedbackRuntime
    );
  }

  /** RuntimeRun completed hook mirrors the extraction/learning trio it must settle. */
  get hasRunCompletion(): boolean {
    return !!(
      this.atomicMemoryRuntime ||
      this.executionLearningRuntime ||
      this.taskExperienceRuntime
    );
  }

  /** Phase 3 assembly: create the extraction runtime after provider budget resolution. */
  async initializeExtraction(input: {
    readonly contextWindowTokens: number;
    readonly reservedOutputTokens: number;
    readonly preserveSourceTools: boolean;
    readonly modelFactory: () => Promise<AtomicMemoryModelLease>;
  }): Promise<void> {
    this.memoryModelFactory = input.modelFactory;
    if (!this.memoryRepository) return;
    if (!(await this.memoryExtractionAllowed()).allowed) return;
    const host = this.options.host;
    this.atomicMemoryRuntime = new AtomicMemoryRuntime({
      workDir: this.options.workDir,
      picoHome: this.options.picoHome,
      sessionId: this.options.session.id,
      gate: (trigger) =>
        trigger === "remember" ? this.memoryExtractionAllowed() : this.memoryAutomaticAllowed(),
      ...(host.atomicMemoryLifecycle ? { lifecycle: host.atomicMemoryLifecycle } : {}),
      ...(host.atomicMemoryExtractionIdleMs !== undefined
        ? { automaticExtractionIdleMs: host.atomicMemoryExtractionIdleMs }
        : {}),
      supported: true,
      preserveSourceTools: input.preserveSourceTools,
      contextWindowTokens: input.contextWindowTokens,
      reservedOutputTokens: input.reservedOutputTokens,
      ...(host.memoryChangedSink ? { onChanged: host.memoryChangedSink } : {}),
      modelFactory: input.modelFactory,
    });
  }

  /** Phase 3 tool assembly: register memory triggers/search and learning observers. */
  async register(input: AgentMemoryRegistryInput): Promise<void> {
    if (this.registered) throw new Error("Agent memory wiring already registered");
    this.registered = true;
    this.recallWorkspaceRoots = input.workspaceRoots;
    if (this.atomicMemoryRuntime) {
      for (const tool of buildMemoryTriggerTools(this.atomicMemoryRuntime)) {
        input.registry.register(tool);
      }
    }
    if (!this.memoryContextBuilder || !this.memoryRepository) return;
    const builder = this.memoryContextBuilder;
    const repository = this.memoryRepository;
    const modelRoute = input.modelRoute;
    const allowedTools = this.options.allowedTools();
    const recalledToolAllowed = (name: string): boolean => {
      if (!input.registry.getTool(name)) return false;
      if (allowedTools !== undefined && !allowedTools.includes(name)) return false;
      return (
        evaluateToolPermission(input.permissionMode(), input.registry.getPermissionCategory(name))
          .kind === "allow"
      );
    };
    const experienceRecordAllowed = async (
      record: Parameters<typeof this.experienceRecallAllowed>[0],
      query: string,
    ) => {
      if (record.sourceType === "execution-validated" && !recalledToolAllowed("bash")) return false;
      if (record.sourceType === "reviewed-reference") {
        const summary = record.taskExperience;
        if (
          !summary ||
          !(await this.reviewedRecallTargets(query, summary.candidateId)).some(
            (target) =>
              target.candidateId === summary.candidateId &&
              target.contentVersion === summary.contentVersion &&
              target.recordRevision === summary.recordRevision,
          )
        )
          return false;
      }
      const task = this.taskExperienceRuntime?.currentTaskIdentity();
      if (!task) return true;
      try {
        return !(await repository.experienceLedger.isExperienceExcluded({
          workspaceKey: this.memoryWorkspaceKey,
          itemId: record.item.itemId,
          taskId: task.taskId,
          taskVersion: task.taskVersion,
        }));
      } catch {
        this.experienceDiagnosticSink("reference", "experience_feedback_unavailable");
        return false;
      }
    };
    this.experienceRecallAllowed = (record) =>
      experienceRecordAllowed(record, this.currentExperienceInput);
    this.reviewedRecallTargets = async (
      query: string,
      candidateId?: string,
      onLimited?: () => void,
    ) => {
      const candidate = candidateId
        ? await repository.taskExperiences.readTaskExperienceCandidate(candidateId)
        : undefined;
      if (candidateId && !candidate) return [];
      return taskExperienceRecallTargets({
        store: repository.taskExperiences,
        workspaceKey: this.memoryWorkspaceKey,
        workDir: this.options.workDir,
        query,
        ...(candidate ? { candidate } : {}),
        ...(() => {
          const currentTask = this.taskExperienceRuntime?.currentTaskIdentity();
          return currentTask ? { currentTask } : {};
        })(),
        toolAllowed: recalledToolAllowed,
        ...(onLimited ? { onLimited } : {}),
        nativeEvidenceMatches: async (candidate) => {
          if (!recalledToolAllowed("bash") || !(await nativeFeedbackGate()).allowed) return false;
          const evidence = candidate.nativeEvidence;
          if (!evidence) return false;
          const native = await repository.taskExperiences.readExecutionLearningCandidate(
            evidence.candidateId,
          );
          if (
            !native ||
            !["waiting", "insufficient", "saved"].includes(native.state) ||
            native.claim.admission.workspaceKey !== this.memoryWorkspaceKey ||
            resolve(native.claim.admission.workDir) !== resolve(this.options.workDir) ||
            (native.state !== "saved" && native.claim.createdAt + 30 * 86400000 <= Date.now()) ||
            native.claim.revision !== evidence.claimRevision ||
            native.claim.claimHash !== evidence.claimHash ||
            native.claim.target.scopeHash !== evidence.scopeHash
          )
            return false;
          return executionClaimMatches(
            native.claim,
            this.learningIO!,
            query,
            undefined,
            this.options.runtimeEnv,
          );
        },
        conditionMatches: async (candidate) => {
          if (!candidate.applicability.spreadsheet) return "unknown";
          const request = this.currentExperienceInput.split("附件文件：")[0]!;
          if (!/(?:sum|求和|合计|总和)/iu.test(request)) return false;
          if (
            !candidate.applicability.conditions.every((condition) =>
              ["document.analyze.sum", "header=false", "finite-numbers"].includes(condition),
            )
          )
            return false;
          const references = [
            ...this.currentExperienceInput.matchAll(/pico:\/\/artifact\/([^\s<>"')\]]+)/gu),
          ];
          if (!references.length || references.length > 4 || !recalledToolAllowed("document"))
            return false;
          for (const match of references) {
            try {
              const artifactId = decodeURIComponent(match[1]!);
              const { bytes } = readSessionInputArtifact({
                repository: input.sessionTaskRepository,
                sessionId: this.options.session.id,
                artifactId,
                validateSize: (size) => {
                  if (size > 5 * 1024 * 1024) throw new Error("Spreadsheet recall byte budget");
                },
              });
              const range = /\b([A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6})\b/iu.exec(
                request,
              )?.[1];
              const sheet = /(?:sheet|工作表)\s*[:=：]?\s*["“']([^"”']+)["”']/iu.exec(request)?.[1];
              if (
                !range ||
                !(await spreadsheetInputHasFiniteNumbers(bytes, {
                  range,
                  ...(sheet ? { sheet } : {}),
                }))
              )
                return false;
            } catch {
              return false;
            }
          }
          return true;
        },
      });
    };
    const taskLearningGate = async () => {
      if (
        this.options.host.atomicMemoryLifecycle?.isDraining ||
        this.options.backgroundPolicy ||
        this.options.host.configuredSubagentChild ||
        this.options.host.agentGraphKind === "operator" ||
        this.options.collaborationMode() !== "agent"
      )
        return { allowed: false };
      return this.memoryExtractionAllowed();
    };
    const nativeLearningGate = async () => {
      // A prompt keeps learning eligible; the normal dispatch chain still authorizes Bash.
      if (
        process.platform === "win32" ||
        !input.registry.getTool("bash") ||
        (allowedTools !== undefined && !allowedTools.includes("bash")) ||
        evaluateToolPermission(input.permissionMode(), input.registry.getPermissionCategory("bash"))
          .kind === "deny"
      )
        return { allowed: false };
      return taskLearningGate();
    };
    const taskFeedbackGate = async () => {
      if (
        this.options.host.atomicMemoryLifecycle?.isDraining ||
        this.options.backgroundPolicy ||
        this.options.host.configuredSubagentChild ||
        this.options.host.agentGraphKind === "operator"
      )
        return { allowed: false };
      return this.memoryRecallAllowed();
    };
    const nativeFeedbackGate = async () => {
      if (process.platform === "win32" || !recalledToolAllowed("bash")) return { allowed: false };
      return taskFeedbackGate();
    };
    const referenceGate = async () => {
      if (this.options.host.atomicMemoryLifecycle?.isDraining) return { allowed: false };
      return this.memoryRecallAllowed();
    };
    const recordExperienceDiagnostic = (
      phase: ExperienceDiagnostic["phase"],
      reason: string,
    ): void => {
      logger.warn({ phase, reason }, "[Experience] bookkeeping unavailable");
      if (this.experienceDiagnosticWrites.size >= 16) return;
      const runId = currentRuntimeRun()?.runId;
      if (!runId) return;
      let active = true;
      const writing = (async () => {
        if (!(await referenceGate()).allowed || !active) return;
        await repository.experienceLedger.recordExperienceDiagnostic({
          diagnosticId: `experience-diagnostic:${createHash("sha256")
            .update(JSON.stringify([this.options.session.id, runId, phase, reason]))
            .digest("hex")}`,
          workspaceKey: this.memoryWorkspaceKey,
          sessionId: this.options.session.id,
          runId,
          phase,
          reason,
          createdAt: Date.now(),
        });
        if (active)
          this.options.host.memoryLearningChangedSink?.({
            workspacePath: this.options.workDir,
            workspaceKey: this.memoryWorkspaceKey,
            revision: repository.taskExperiences.readRevision(),
          });
      })();
      const pending = raceWithDeadlineReject(
        writing,
        this.experienceFeedbackDeadlineMs,
        () => new Error("experience_diagnostic_deadline"),
      )
        .catch(() =>
          logger.warn(
            { phase, reason: "experience_diagnostic_store_unavailable" },
            "[Experience] diagnostic unavailable",
          ),
        )
        .finally(() => {
          active = false;
          this.experienceDiagnosticWrites.delete(pending);
        });
      this.experienceDiagnosticWrites.add(pending);
    };
    this.experienceDiagnosticSink = recordExperienceDiagnostic;
    const learningIO = createExecutionLearningIO(
      this.options.workDir,
      input.processSandboxScratchRoot,
      (path) =>
        input.workspaceRoots.assertAllowed(path, { access: "read", consumeAuthorization: false }),
    );
    this.learningIO = learningIO;
    const learningModelRoute = {
      providerId: modelRoute.providerId,
      modelId: modelRoute.modelId,
      configRevision: modelRoute.configRevision,
    };
    let learningWorker: { wake(): void } = { wake() {} };
    const validateReviewed: NonNullable<TaskExperienceRuntimeOptions["validateReuse"]> = async ({
      candidate,
      task,
      observation,
      event,
      start,
    }) => {
      const canonicalArguments = canonicalTaskArguments(start);
      if (
        event.kind !== "tool.result.recorded" ||
        event.data.toolName !== "document" ||
        event.data.body.storage !== "inline" ||
        typeof canonicalArguments?.artifact_id !== "string"
      )
        return { adoption: "unknown", validation: "unknown", sources: [] };
      let artifactId = canonicalArguments.artifact_id;
      if (artifactId.startsWith("pico://artifact/")) {
        try {
          artifactId = decodeURIComponent(artifactId.slice("pico://artifact/".length));
        } catch {
          return { adoption: "unknown", validation: "unknown", sources: [] };
        }
      }
      try {
        const goal = await this.options.session.runtimeEventStore?.readSessionEvent(
          task.goalSource.sessionId,
          task.goalSource.eventId,
        );
        const goalArtifacts =
          goal?.event.kind === "message.committed"
            ? taskInputArtifactIds(goal.event.data.message)
            : [];
        const currentArtifactId = goalArtifacts.includes(artifactId) ? artifactId : undefined;
        if (
          !currentArtifactId ||
          !recalledToolAllowed("document") ||
          !(await taskFeedbackGate()).allowed ||
          !(await repository.readSettings(this.memoryWorkspaceKey)).enabled
        )
          return { adoption: "unknown", validation: "unknown", sources: [] };
        const { artifact, bytes } = readSessionInputArtifact({
          repository: input.sessionTaskRepository,
          sessionId: this.options.session.id,
          artifactId,
          validateSize: (size) => {
            if (size > 5 * 1024 * 1024) throw new Error("Spreadsheet validation byte budget");
          },
        });
        return await validateSpreadsheetTaskExperience({
          ...(currentArtifactId ? { currentArtifactId } : {}),
          candidate,
          task,
          observation,
          canonicalArguments,
          canonicalResult: event.data.body.content,
          artifactBytes: bytes,
          artifactDigest: artifact.digest,
          now: Date.now(),
        });
      } catch {
        throw new Error("spreadsheet_validation_unavailable");
      }
    };
    if ((await taskLearningGate()).allowed) {
      const worker = executionLearningHost({
        picoHome: this.options.picoHome,
        gate: async (sourceDir) => {
          const canonical = await this.memoryTrustStore.canonicalize(sourceDir);
          return this.memoryTrustStore.isTrusted(canonical);
        },
        ...(this.options.host.atomicMemoryLifecycle
          ? { lifecycle: this.options.host.atomicMemoryLifecycle }
          : {}),
        ...(this.options.host.memoryLearningChangedSink
          ? { onChanged: this.options.host.memoryLearningChangedSink }
          : {}),
        ...(this.options.host.executionLearningWorkerOptions
          ? { workerOptions: this.options.host.executionLearningWorkerOptions }
          : {}),
      });
      const foreground = worker.foregroundRun(this.memoryWorkspaceKey);
      this.options.cleanupScope.register("执行学习前台占用", () => foreground.release());
      learningWorker = worker;
      if ((await nativeLearningGate()).allowed)
        this.executionLearningRuntime = new ExecutionLearningRuntime({
          session: this.options.session,
          workspaceKey: this.memoryWorkspaceKey,
          picoHome: this.options.picoHome,
          workDir: this.options.workDir,
          store: repository,
          io: learningIO,
          gate: nativeLearningGate,
          worker,
          modelRoute: learningModelRoute,
          onDiagnostic: () =>
            recordExperienceDiagnostic("proposal", "execution_learning_collection_unavailable"),
          onChanged: () =>
            this.options.host.memoryLearningChangedSink?.({
              workspacePath: this.options.workDir,
              workspaceKey: this.memoryWorkspaceKey,
              revision: repository.taskExperiences.readRevision(),
            }),
        });
    } else if (
      !this.options.backgroundPolicy &&
      !this.options.host.configuredSubagentChild &&
      this.options.host.agentGraphKind === undefined
    ) {
      const worker = getExecutionLearningWorker(this.options.picoHome);
      if (worker) {
        const foreground = worker.foregroundRun(this.memoryWorkspaceKey);
        this.options.cleanupScope.register("执行学习前台占用", () => foreground.release());
      }
    }
    this.taskExperienceRuntime = new TaskExperienceRuntime({
      session: this.options.session,
      workspaceKey: this.memoryWorkspaceKey,
      workDir: this.options.workDir,
      ...(this.options.host.hostRunId ? { hostRunId: this.options.host.hostRunId } : {}),
      store: repository,
      gate: referenceGate,
      proposalGate: taskLearningGate,
      allowSuccessfulLearning: this.options.host.allowSuccessfulLearning === true,
      worker: learningWorker,
      modelRoute: learningModelRoute,
      onDiagnostic: (diagnostic) =>
        recordExperienceDiagnostic(
          diagnostic.phase === "admit" ? "identity" : "proposal",
          diagnostic.reason,
        ),
      onChanged: () =>
        this.options.host.memoryLearningChangedSink?.({
          workspacePath: this.options.workDir,
          workspaceKey: this.memoryWorkspaceKey,
          revision: repository.taskExperiences.readRevision(),
        }),
      goalIdentity: () => {
        const goal = input.goalManager.getActive();
        return goal ? { goalId: goal.id, goalRevision: goal.revision } : undefined;
      },
    });
    const onExperienceChanged = () =>
      this.options.host.memoryLearningChangedSink?.({
        workspacePath: this.options.workDir,
        workspaceKey: this.memoryWorkspaceKey,
        revision: repository.taskExperiences.readRevision(),
      });
    this.experienceFeedbackRuntime = new ExperienceFeedbackRuntime({
      session: this.options.session,
      workspaceKey: this.memoryWorkspaceKey,
      workDir: this.options.workDir,
      picoHome: this.options.picoHome,
      store: repository,
      currentTask: () => this.taskExperienceRuntime?.currentTaskSnapshot(),
      referenceGate,
      referenceAllowed: (record) =>
        experienceRecordAllowed(
          record,
          this.experienceReferenceQueries.get(record.item.itemId) ?? this.currentExperienceInput,
        ),
      effectGate: taskFeedbackGate,
      nativeGate: nativeFeedbackGate,
      io: learningIO,
      env: this.options.runtimeEnv,
      existingPreparedCommand: (call) => this.executionLearningRuntime?.preparedNativeCommand(call),
      validateReviewed,
      onChanged: onExperienceChanged,
      onDiagnostic: (diagnostic) =>
        recordExperienceDiagnostic(
          ["reference", "delivery"].includes(diagnostic.phase) ? "reference" : "effect",
          diagnostic.reason,
        ),
      auxiliaryDeadlineMs: this.experienceFeedbackDeadlineMs,
    });
    input.registry.useRequest?.(async (call) => {
      const learned = (await this.executionLearningRuntime?.prepare(call)) ?? call;
      return { allowed: true, call: await this.experienceFeedbackRuntime!.prepare(learned) };
    });
    input.registry.setNativeLearningObserver?.({
      beforeDispatch: async (call, context) => {
        await this.executionLearningRuntime?.beforeDispatch(call, context);
        await this.experienceFeedbackRuntime?.beforeDispatch(call, context);
      },
      fileCommitted: async (call, fact) => this.executionLearningRuntime?.fileCommitted(call, fact),
    });
    input.registry.register(
      buildMemorySearchTool({
        search: async (query, context, executionTargetId, recordType) => {
          const queryRef = context?.toolCallId ? { toolCallId: context.toolCallId } : undefined;
          let outcome: MemoryRecallTrace["outcome"] = "error";
          let settingsVersion: number | undefined;
          let limited = false;
          const checkSearchAdmission = async () => {
            const gate = await this.memoryRecallAllowed();
            if (!gate.allowed) {
              outcome = "admission_denied";
              throw new Error(`Memory search unavailable: ${gate.reason}`);
            }
            const settings = await repository.readSettings(this.memoryWorkspaceKey);
            settingsVersion = settings.version;
            if (!settings.enabled || !settings.recallEnabled) {
              outcome = "disabled";
              throw new Error("Memory search unavailable: memory_disabled");
            }
          };
          try {
            if (isCredentialShapedQuery(query)) {
              // Never turn prefix/content search into a credential oracle.
              outcome = "admission_denied";
              throw new Error("Memory search unavailable: credential_shaped_query");
            }
            await checkSearchAdmission();
            if (recordType === "case") {
              const startedAt = performance.now();
              const selected: ReturnType<typeof memoryRecallCaseSelectedItem>[] = [];
              let summary: Parameters<typeof createCaseRecallTrace>[0]["summary"];
              const result = await searchTaskExperienceCases({
                store: repository.taskExperiences,
                workspaceKey: this.memoryWorkspaceKey,
                workDir: this.options.workDir,
                query,
                onSelected: (selection) => selected.push(memoryRecallCaseSelectedItem(selection)),
                onSelectionSummary: (value) => {
                  summary = value;
                },
              });
              await checkSearchAdmission();
              for (const item of selected) {
                const candidate = await repository.taskExperiences.readTaskExperienceCandidate(
                  item.candidateId,
                );
                if (
                  !candidate ||
                  candidate.contentVersion !== item.contentVersion ||
                  candidate.recordRevision !== item.recordRevision ||
                  candidate.workspaceKey !== this.memoryWorkspaceKey ||
                  resolve(candidate.workDir) !== resolve(this.options.workDir) ||
                  candidate.representation !== "case" ||
                  candidate.usagePolicy !== "case_only" ||
                  candidate.lifecycleState !== "active" ||
                  (candidate.expiresAt !== undefined && candidate.expiresAt <= Date.now())
                )
                  throw new Error("Memory search unavailable: case_changed");
              }
              try {
                await this.recallTracker.record(
                  createCaseRecallTrace({
                    workspaceKey: this.memoryWorkspaceKey,
                    query,
                    ...(queryRef ? { queryRef } : {}),
                    queryPolicyVersion: 1,
                    ...(settingsVersion !== undefined ? { settingsVersion } : {}),
                    block: result,
                    selected,
                    ...(summary ? { summary } : {}),
                    elapsedMs: Math.max(0, performance.now() - startedAt),
                  }),
                );
              } catch {
                this.recallTracker.unavailable("search");
              }
              return result;
            }
            const result = await builder.build(query, {
              experienceAllowed: (record) => experienceRecordAllowed(record, query),
              contentRedactor: redactMemoryContent,
              executionTargets: await executionLearningRecallTargets(
                repository,
                this.memoryWorkspaceKey,
                createExecutionLearningIO(this.options.workDir, undefined, (path) =>
                  input.workspaceRoots.assertAllowed(path, {
                    access: "read",
                    consumeAuthorization: false,
                  }),
                ),
                query,
                executionTargetId,
                this.options.runtimeEnv,
              ),
              reviewedExperiences: await this.reviewedRecallTargets(query, undefined, () => {
                limited = true;
              }),
              mode: "search",
              trace: { ...(queryRef ? { queryRef } : {}) },
            });
            await checkSearchAdmission();
            if (
              !(
                await Promise.all(
                  result.items
                    .filter((record) => !!record.sourceType)
                    .map((record) => experienceRecordAllowed(record, query)),
                )
              ).every(Boolean)
            )
              throw new Error("Memory search unavailable: experience_changed");
            const recallEventId = result.trace
              ? await this.recallTracker.record({
                  ...result.trace,
                  queryPolicyVersion: 1,
                  ...(limited ? { outcome: "limited" as const } : {}),
                })
              : undefined;
            if (!result.trace) this.recallTracker.unavailable("search");
            for (const record of result.items)
              if (record.sourceType) this.experienceReferenceQueries.set(record.item.itemId, query);
            await this.taskExperienceRuntime?.capture();
            await this.experienceFeedbackRuntime?.recordReferences(result, recallEventId);
            return (
              result.block ||
              (limited
                ? '<atomic-memory-reference trust="low">Search reached its bounded deadline. No matching memory was found in the inspected candidates; this is not a complete search.</atomic-memory-reference>'
                : '<atomic-memory-reference trust="low">No matching active memory.</atomic-memory-reference>')
            );
          } catch (error) {
            if (recordType === "case") {
              try {
                await this.recallTracker.record(
                  createCaseRecallTrace({
                    workspaceKey: this.memoryWorkspaceKey,
                    query,
                    outcome,
                    ...(queryRef ? { queryRef } : {}),
                    ...(settingsVersion !== undefined ? { settingsVersion } : {}),
                  }),
                );
              } catch {
                this.recallTracker.unavailable("search");
              }
            } else
              await this.recordRecallOutcome("search", query, outcome, queryRef, settingsVersion);
            throw error;
          }
        },
      }),
    );
  }

  /** Prompt assembly: learning-input bookkeeping and task-experience capture. */
  async beginPrompt(prompt: string, eventId?: string): Promise<void> {
    this.currentExperienceInput = prompt;
    if (
      this.memoryRepository &&
      !this.options.backgroundPolicy &&
      !this.options.host.configuredSubagentChild &&
      this.options.host.agentGraphKind === undefined
    ) {
      const repository = this.memoryRepository;
      const inputKey = eventId ?? prompt;
      if (!this.learningUserInputs.has(inputKey)) {
        if (this.learningUserInputs.size > 0) {
          getExecutionLearningWorker(this.options.picoHome)?.notifyForegroundInput(
            this.memoryWorkspaceKey,
          );
          await repository.taskExperiences
            .advanceExecutionLearningInput(this.memoryWorkspaceKey)
            .catch(() => undefined);
        }
        this.learningUserInputs.add(inputKey);
        if (
          /(?:不要|别).{0,8}(?:保存|记录|学习|沉淀).{0,8}(?:这|该|错误|失败|经验|记忆)|(?:这条|这个|该|刚才的).{0,8}(?:记忆|经验|根因).{0,8}(?:不对|错误)|(?:撤销|删除).{0,8}(?:记忆|经验)/u.test(
            prompt.split(/\n\n附件文件：|\n<uploaded-attachments>/u)[0]!,
          )
        ) {
          try {
            repository.taskExperiences.bumpManagementRevision();
          } catch {
            /* optional learning barrier */
          }
        }
      }
    }
    await this.taskExperienceRuntime?.capture(eventId);
  }

  /** Prompt assembly: automatic recall injection; returns the tail block to append. */
  async recallForPrompt(input: AgentMemoryRecallInput): Promise<string | undefined> {
    // User-turn identity: the canonical user event wins; a prompt hash covers
    // callers without event ids so the fallback is still stable across turns.
    const queryHash = createHash("sha256").update(input.prompt).digest("hex");
    const turnKey = input.eventId ?? `prompt:${queryHash}`;
    // Turn marker key: every input that changes the rendered block or its budget.
    const recallKey = JSON.stringify([
      this.memoryWorkspaceKey,
      turnKey,
      queryHash,
      this.recallMode,
      this.autoMaxItems,
      this.autoMaxTokens,
      this.recallDecayFactor,
    ]);
    const servedTurn = this.autoRecallTurn;
    if (this.autoRecallScope === "user_turn" && servedTurn?.key === recallKey) {
      const identity = await this.currentAutoRecallIdentity();
      const unavailableMarker =
        servedTurn.revision === UNAVAILABLE_RECALL_REVISION &&
        servedTurn.settingsVersion === UNAVAILABLE_RECALL_SETTINGS_VERSION;
      const stillServed = unavailableMarker
        ? !this.memoryContextBuilder || !identity
        : identity !== undefined &&
          identity.revision === servedTurn.revision &&
          identity.settingsVersion === servedTurn.settingsVersion;
      if (stillServed) {
        this.autoRecallSkips += 1;
        // The skipped request carries no new block, so the previous automatic
        // candidate must not stay linked to this request's diagnostics.
        this.recallTracker.releaseAutomatic();
        logger.debug(
          { workDir: this.options.workDir, skips: this.autoRecallSkips },
          "[Memory] automatic recall already served this user turn",
        );
        return undefined;
      }
      this.autoRecallTurn = undefined;
    }
    const recallQuery = await resolveMemoryRecallQuery({
      query: input.prompt,
      ...(input.eventId ? { currentEventId: input.eventId } : {}),
      sessionId: this.options.session.id,
      workDir: this.options.workDir,
      ...(this.options.session.runtimeEventStore
        ? { events: this.options.session.runtimeEventStore }
        : {}),
      inheritedConversation: input.inheritedConversation,
    }).catch((): { query: string; anchorEventId?: string } => ({ query: input.prompt }));
    const recallQueryRef = input.eventId
      ? {
          eventId: input.eventId,
          ...(recallQuery.anchorEventId ? { anchorEventId: recallQuery.anchorEventId } : {}),
        }
      : undefined;
    let recallLimited = false;
    try {
      if (!(await this.memoryRecallAllowed()).allowed) {
        await this.recordRecallOutcome(
          "automatic",
          input.prompt,
          "admission_denied",
          recallQueryRef,
        );
        await this.commitAutoRecall(recallKey);
      } else if (!this.memoryContextBuilder) {
        await this.recordRecallOutcome("automatic", input.prompt, "error", recallQueryRef);
        await this.commitAutoRecall(recallKey);
      } else {
        const repository = this.memoryRepository!;
        const builder = this.memoryContextBuilder;
        const initialSettings = await repository.readSettings(this.memoryWorkspaceKey);
        if (!initialSettings.enabled || !initialSettings.recallEnabled) {
          await this.recordRecallOutcome(
            "automatic",
            input.prompt,
            "disabled",
            recallQueryRef,
            initialSettings.version,
          );
          await this.commitAutoRecall(recallKey);
        } else if (isCredentialShapedQuery(memoryRecallRequestText(recallQuery.query))) {
          // Deny before touching the index: a credential-shaped query would make
          // prefix/content retrieval a character-by-character oracle.
          await this.recordRecallOutcome(
            "automatic",
            input.prompt,
            "admission_denied",
            recallQueryRef,
            initialSettings.version,
          );
          await this.commitAutoRecall(recallKey);
        } else if (
          this.recallTriggerPolicy === "adaptive" &&
          (await this.shouldSkipRecallTrigger(input.prompt, recallQuery.query))
        ) {
          await this.recordRecallOutcome(
            "automatic",
            input.prompt,
            "skipped_trigger",
            recallQueryRef,
            initialSettings.version,
          );
          await this.commitAutoRecall(recallKey);
        } else if (this.recallTriggerPolicy === "always" && this.consumeRecallFrequencySkip()) {
          await this.recordRecallOutcome(
            "automatic",
            input.prompt,
            "skipped_frequency",
            recallQueryRef,
            initialSettings.version,
          );
          await this.commitAutoRecall(recallKey);
        } else {
          const workspaceRoots = this.recallWorkspaceRoots;
          if (!workspaceRoots) throw new Error("Agent memory wiring is not registered");
          const memory = await builder.build(recallQuery.query, {
            maxItems: this.autoMaxItems,
            maxTokens: this.autoMaxTokens,
            experienceAllowed: this.experienceRecallAllowed,
            contentRedactor: redactMemoryContent,
            executionTargets: await executionLearningRecallTargets(
              repository,
              this.memoryWorkspaceKey,
              createExecutionLearningIO(this.options.workDir, undefined, (path) =>
                workspaceRoots.assertAllowed(path, {
                  access: "read",
                  consumeAuthorization: false,
                }),
              ),
              recallQuery.query,
              undefined,
              this.options.runtimeEnv,
            ),
            reviewedExperiences: await this.reviewedRecallTargets(
              recallQuery.query,
              undefined,
              () => {
                recallLimited = true;
              },
            ),
            ...(this.recallMode === "lexical"
              ? {}
              : {
                  selection: {
                    candidates:
                      this.recallMode === "hybrid" ? ("lexical" as const) : ("all" as const),
                    limit: this.recallMode === "hybrid" ? 20 : 500,
                    select: (candidates: readonly AtomicMemorySelectionCandidate[]) =>
                      this.selectMemoryCandidates(recallQuery.query, candidates),
                  },
                  excludeItemIds: this.surfacedItemIds,
                }),
            timeDecay: { oldWeight: this.recallDecayFactor },
            trace: { ...(recallQueryRef ? { queryRef: recallQueryRef } : {}) },
          });
          const finalSettings = await repository.readSettings(this.memoryWorkspaceKey);
          if (!(await this.memoryRecallAllowed()).allowed) {
            await this.recordRecallOutcome(
              "automatic",
              input.prompt,
              "admission_denied",
              recallQueryRef,
              finalSettings.version,
            );
            await this.commitAutoRecall(recallKey);
          } else if (!finalSettings.enabled || !finalSettings.recallEnabled) {
            await this.recordRecallOutcome(
              "automatic",
              input.prompt,
              "disabled",
              recallQueryRef,
              finalSettings.version,
            );
            await this.commitAutoRecall(recallKey);
          } else {
            if (
              !(
                await Promise.all(
                  memory.items
                    .filter((record) => !!record.sourceType)
                    .map(this.experienceRecallAllowed),
                )
              ).every(Boolean)
            )
              throw new Error("experience_changed");
            if (this.recallShadow && this.recallMode === "lexical")
              this.scheduleShadowSelection(
                recallQuery.query,
                recallQueryRef,
                finalSettings.version,
              );
            const recallEventId = memory.trace
              ? await this.recallTracker.record({
                  ...memory.trace,
                  queryPolicyVersion: 1,
                  ...(recallLimited ? { outcome: "limited" as const } : {}),
                })
              : undefined;
            if (!memory.trace) this.recallTracker.unavailable("automatic");
            for (const record of memory.items)
              if (record.sourceType)
                this.experienceReferenceQueries.set(record.item.itemId, input.prompt);
            if (this.recallMode !== "lexical")
              for (const record of memory.items) this.surfacedItemIds.add(record.item.itemId);
            await this.experienceFeedbackRuntime?.recordReferences(memory, recallEventId);
            this.observeAutomaticRecall(memory);
            await this.commitAutoRecall(recallKey);
            // no_hits/disabled stay silent: no "searched, found nothing" hint is injected.
            if (memory.trace?.outcome === "no_hits" || memory.trace?.outcome === "disabled")
              return undefined;
            return memory.block;
          }
        }
      }
    } catch (error) {
      this.autoRecallTurn = undefined;
      await this.recordRecallOutcome("automatic", input.prompt, "error", recallQueryRef);
      this.experienceDiagnosticSink("reference", "experience_feedback_unavailable");
      logger.warn(
        {
          workDir: this.options.workDir,
          error: error instanceof Error ? error.message : String(error),
        },
        "[Memory] recall injection degraded",
      );
    }
    return undefined;
  }

  async filterProviderMessages(messages: Message[]): Promise<Message[]> {
    return (await this.experienceFeedbackRuntime?.filterProviderMessages(messages)) ?? messages;
  }

  async dispatched(input: PreparedRecallDispatch): Promise<void> {
    await this.experienceFeedbackRuntime?.dispatched(input);
  }

  async postToolResult(call: ToolCall, result: ToolResultEnvelope): Promise<void> {
    await this.executionLearningRuntime?.committed(call, result);
    await this.taskExperienceRuntime?.capture();
    await this.experienceFeedbackRuntime?.committed(call, result);
  }

  async admitRun(runId: string): Promise<void> {
    if (
      !this.executionLearningRuntime &&
      this.memoryRepository &&
      !this.options.backgroundPolicy &&
      !this.options.host.configuredSubagentChild &&
      this.options.host.agentGraphKind === undefined
    )
      await this.memoryRepository.taskExperiences
        .advanceExecutionLearningInput(this.memoryWorkspaceKey)
        .catch(() => undefined);
    await this.executionLearningRuntime?.admit(runId);
    await this.taskExperienceRuntime?.admit(runId);
    this.experienceFeedbackRuntime?.admit(runId);
    this.memoryRunAdmission = await this.readMemoryAdmission();
  }

  async completeRun(runId: string): Promise<void> {
    await this.executionLearningRuntime?.completed(runId);
    await this.taskExperienceRuntime?.completed(runId);
    await this.atomicMemoryRuntime?.completed(runId);
  }

  async extractionBoundary(): Promise<RuntimeMemoryExtractionBoundary> {
    const current = await this.readMemoryAdmission();
    return this.memoryRunAdmission?.disposition === "eligible" &&
      current.disposition === "eligible" &&
      current.deletionRevision === this.memoryRunAdmission.deletionRevision &&
      current.settingsVersion === this.memoryRunAdmission.settingsVersion
      ? this.memoryRunAdmission
      : { ...this.memoryRunAdmission, disposition: "policy_denied" };
  }

  private async initializeRecall(): Promise<void> {
    try {
      if ((await this.memoryRecallAllowed()).allowed) {
        const memoryPaths = resolvePicoPaths(this.options.workDir, {
          picoHome: this.options.picoHome,
        });
        this.memoryRepository = new SqliteMemoryItemStore(
          atomicMemoryDatabasePath(this.options.picoHome),
        );
        this.memoryContextBuilder = new AtomicMemoryContextBuilder(
          this.memoryRepository,
          memoryPaths.workspace.id,
        );
      }
    } catch (error) {
      logger.warn(
        { workDir: this.options.workDir, error: String(error) },
        "[Memory] atomic memory unavailable",
      );
      this.memoryRepository?.close();
      this.memoryRepository = undefined;
    }
  }

  private profileAllowsRecall(): boolean {
    return !(
      this.options.host.isolatedHeadless ||
      this.options.host.configuredSubagentChild ||
      this.options.host.agentGraphKind === "operator"
    );
  }

  private async memoryRecallAllowed(): Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
  > {
    if (!this.profileAllowsRecall())
      return { allowed: false as const, reason: "runtime_profile_disabled" };
    const canonical = await this.memoryTrustStore.canonicalize(this.options.workDir);
    return (await this.memoryTrustStore.isTrusted(canonical))
      ? { allowed: true as const }
      : { allowed: false as const, reason: "workspace_untrusted" };
  }

  private async memoryExtractionAllowed(): Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
  > {
    return this.options.collaborationMode() !== "agent"
      ? { allowed: false as const, reason: "runtime_profile_disabled" }
      : this.memoryRecallAllowed();
  }

  private async memoryAutomaticAllowed(): Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
  > {
    const allowedTools = this.options.allowedTools();
    if (
      (allowedTools !== undefined && !allowedTools.includes("memory_extract")) ||
      (this.options.backgroundPolicy &&
        !this.options.backgroundPolicy.allowedTools.has("memory_extract"))
    )
      return { allowed: false as const, reason: "tool_unavailable" };
    return this.memoryExtractionAllowed();
  }

  private async readMemoryAdmission(): Promise<RuntimeMemoryExtractionBoundary> {
    return captureAtomicMemoryAdmission({
      workDir: this.options.workDir,
      picoHome: this.options.picoHome,
      supported: !!this.atomicMemoryRuntime,
      gate: () => this.memoryAutomaticAllowed(),
    });
  }

  private recallFrequencyState(): { consecutiveNoHits: number; skipRemaining: number } {
    const key = this.memoryWorkspaceKey;
    let state = this.recallFrequency.get(key);
    if (!state) {
      state = { consecutiveNoHits: 0, skipRemaining: 0 };
      this.recallFrequency.set(key, state);
    }
    return state;
  }

  /** Three consecutive misses buy two prompt turns with no automatic recall query. */
  private consumeRecallFrequencySkip(): boolean {
    const state = this.recallFrequencyState();
    if (state.skipRemaining <= 0) return false;
    state.skipRemaining -= 1;
    return true;
  }

  private observeAutomaticRecall(result: {
    readonly items: readonly unknown[];
    readonly trace?: MemoryRecallTrace;
  }): void {
    const state = this.recallFrequencyState();
    if (
      result.items.length > 0 ||
      result.trace?.outcome === "selected" ||
      result.trace?.outcome === "limited"
    ) {
      state.consecutiveNoHits = 0;
      state.skipRemaining = 0;
      return;
    }
    if (result.trace?.outcome !== "no_hits") return;
    state.consecutiveNoHits += 1;
    if (state.consecutiveNoHits >= 3) {
      state.consecutiveNoHits = 0;
      state.skipRemaining = 2;
    }
  }

  private async shouldSkipRecallTrigger(rawPrompt: string, query: string): Promise<boolean> {
    const traces = await this.recentRecallTraces();
    const decision = evaluateAdaptiveTrigger({
      rawPrompt,
      outcomes: traces.map((trace) => trace.outcome),
      selectorTopicMatch: await this.matchesRecentSelectorTopic(query, traces),
      noHitThreshold: this.recallTriggerNoHits,
      maxSkips: this.recallTriggerMaxSkips,
    });
    if (decision.skip) {
      this.triggerStats.skipped += 1;
      logger.info({ ...this.triggerStats }, "[Memory] adaptive trigger skipped");
    } else if (decision.reason === "selector_history" || decision.reason === "skip_cap") {
      this.triggerStats.forced += 1;
      logger.info(
        { ...this.triggerStats, reason: decision.reason },
        "[Memory] adaptive trigger forced recall",
      );
    }
    return decision.skip;
  }

  private async recentRecallTraces(): Promise<MemoryRecallTrace[]> {
    const events = this.options.session.runtimeEventStore;
    if (!events) return [];
    try {
      const slice = await events.readSessionEntriesOfKinds(this.options.session.id, [
        "memory.recall.recorded",
      ]);
      return (slice?.entries ?? [])
        .flatMap(({ event }) =>
          event.kind === "memory.recall.recorded" &&
          event.data.workspaceKey === this.memoryWorkspaceKey
            ? [event.data]
            : [],
        )
        .slice(-40);
    } catch {
      return [];
    }
  }

  /** Recent selector picks that lexically match the current query force a real recall. */
  private async matchesRecentSelectorTopic(
    query: string,
    traces: readonly MemoryRecallTrace[],
  ): Promise<boolean> {
    const repository = this.memoryRepository;
    if (!repository) return false;
    const ids = new Set<string>();
    for (const trace of traces
      .filter((candidate) => candidate.mode === "selector_shadow" || candidate.mode === "selector")
      .slice(-10)) {
      for (const itemId of trace.shadowSelected ?? []) ids.add(itemId);
      if (trace.mode === "selector") for (const item of trace.selected) ids.add(item.itemId);
      if (ids.size >= 20) break;
    }
    if (!ids.size) return false;
    const signals = collectMemorySearchSignals(query);
    const terms = [...signals.paths, ...signals.tokens];
    for (const itemId of [...ids].slice(0, 20)) {
      let record: Awaited<ReturnType<SqliteMemoryItemStore["readItem"]>>;
      try {
        record = await repository.readItem(itemId);
      } catch {
        continue;
      }
      if (!record) continue;
      const text = normalizeMemorySearchText(
        `${record.item.summary} ${redactMemoryContent(record.item.content)}`,
      );
      if (terms.some((term) => term.length >= 2 && text.includes(term))) return true;
      if (signals.cjkBigrams.filter((bigram) => text.includes(bigram)).length >= 2) return true;
    }
    return false;
  }

  private async selectMemoryCandidates(
    query: string,
    candidates: readonly AtomicMemorySelectionCandidate[],
  ): Promise<readonly string[]> {
    const factory = this.memoryModelFactory;
    if (!factory) throw new Error("memory_selector_model_unavailable");
    const lease = await factory();
    try {
      const selection = await selectMemories({
        query,
        candidates: candidates.map(({ itemId, summary, sourceType, modified }) => ({
          itemId,
          summary,
          ...(sourceType ? { sourceType } : {}),
          modified,
        })),
        model: lease.model,
      });
      return selection.selected;
    } finally {
      try {
        await lease.dispose?.();
      } catch {
        // Lease cleanup must never flip an otherwise valid selection.
      }
    }
  }

  /** Shadow work is best-effort: it never blocks or changes the injected lexical block. */
  private scheduleShadowSelection(
    query: string,
    queryRef: MemoryRecallTrace["queryRef"] | undefined,
    settingsVersion: number,
  ): void {
    const repository = this.memoryRepository;
    if (!repository || !this.memoryModelFactory) return;
    const shadowBuilder = new AtomicMemoryContextBuilder(repository, this.memoryWorkspaceKey);
    const startedAt = performance.now();
    const pending = (async () => {
      let selected: readonly string[] = [];
      let tokenEstimate = 0;
      let outcome: MemoryRecallTrace["outcome"] = "fallback";
      try {
        const result = await shadowBuilder.build(query, {
          mode: "automatic",
          contentRedactor: redactMemoryContent,
          timeDecay: { oldWeight: this.recallDecayFactor },
          selection: {
            candidates: "lexical",
            limit: 20,
            select: (candidates) => this.selectMemoryCandidates(query, candidates),
          },
        });
        selected = result.selector?.selected ?? [];
        tokenEstimate = result.selector?.tokenEstimate ?? 0;
        outcome = result.selector?.used ? "selected" : "fallback";
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "[Memory] shadow selector failed",
        );
      }
      const trace = createMemoryRecallTrace({
        mode: "selector_shadow",
        workspaceKey: this.memoryWorkspaceKey,
        query,
        ...(queryRef ? { queryRef } : {}),
        settingsVersion,
        outcome,
        budget: {
          maxItems: 5,
          maxTokens: 0,
          usedItems: selected.length,
          usedTokens: tokenEstimate,
          truncated: false,
        },
        shadowSelected: selected,
        elapsedMs: Math.max(0, performance.now() - startedAt),
      });
      const run = currentRuntimeRun();
      if (run?.claimsSession(this.options.session)) await run.recordRecall(trace);
    })().catch((error) => {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "[Memory] shadow recall trace unavailable",
      );
    });
    this.shadowWrites.add(pending);
    void pending.finally(() => this.shadowWrites.delete(pending));
  }

  /** Current store/settings identity; undefined when the repository is unavailable. */
  private async currentAutoRecallIdentity(): Promise<
    { readonly revision: string; readonly settingsVersion: number } | undefined
  > {
    const repository = this.memoryRepository;
    if (!repository) return undefined;
    try {
      const [revision, settings] = await Promise.all([
        repository.readRecallRevision(),
        repository.readSettings(this.memoryWorkspaceKey),
      ]);
      return { revision, settingsVersion: settings.version };
    } catch {
      return undefined;
    }
  }

  /**
   * Record the served user turn. Only an explicit user_turn scope skips later
   * model turns; model_turn keeps the legacy per-turn rebuild for A/B rollback.
   */
  private async commitAutoRecall(key: string): Promise<void> {
    if (this.autoRecallScope !== "user_turn") return;
    const identity = await this.currentAutoRecallIdentity();
    // Profiles without a repository cannot read revision/settings, but the turn
    // is still served: a sentinel keeps later model turns from retrying admission.
    this.autoRecallTurn = identity
      ? { key, ...identity }
      : {
          key,
          revision: UNAVAILABLE_RECALL_REVISION,
          settingsVersion: UNAVAILABLE_RECALL_SETTINGS_VERSION,
        };
  }

  private async recordRecallOutcome(
    mode: "automatic" | "search",
    query: string,
    outcome: MemoryRecallTrace["outcome"],
    queryRef?: MemoryRecallTrace["queryRef"],
    settingsVersion?: number,
  ): Promise<void> {
    try {
      await this.recallTracker.record(
        createMemoryRecallTrace({
          mode,
          workspaceKey: this.memoryWorkspaceKey,
          query,
          outcome,
          ...(queryRef ? { queryRef } : {}),
          ...(settingsVersion !== undefined ? { settingsVersion } : {}),
          budget: {
            ...(mode === "automatic"
              ? { maxItems: this.autoMaxItems, maxTokens: this.autoMaxTokens }
              : ATOMIC_MEMORY_CONTEXT_LIMITS[mode]),
            usedItems: 0,
            usedTokens: 0,
            truncated: false,
          },
        }),
      );
    } catch {
      this.recallTracker.unavailable(mode);
    }
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value as number)) : fallback;
}

function boundedFactor(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0.05, value))
    : fallback;
}
