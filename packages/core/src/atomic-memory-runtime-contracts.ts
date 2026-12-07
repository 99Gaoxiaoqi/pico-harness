import type { Message, ToolDefinition } from "./message.js";
import type {
  MemoryItemRecord,
  MemoryExtractionJob,
  MemoryItemStore,
  MemoryExtractionReceipt,
  MemoryExtractionMetrics,
  MemoryConsolidationClaim,
  MemoryConsolidationReceipt,
  CommitMemoryConsolidationRequest,
  UndoMemoryConsolidationRequest,
  UndoMemoryConsolidationResult,
} from "./atomic-memory-contracts.js";

/** Host configuration skeleton; this phase only selects the existing lexical recall path. */
export const MEMORY_RECALL_MODES = ["lexical", "selector", "hybrid"] as const;
export type MemoryRecallMode = (typeof MEMORY_RECALL_MODES)[number];

export const MEMORY_RECALL_TRIGGER_POLICIES = ["always", "adaptive"] as const;
export type MemoryRecallTriggerPolicy = (typeof MEMORY_RECALL_TRIGGER_POLICIES)[number];

/**
 * Automatic recall cadence. `user_turn` builds the block once per user event;
 * `model_turn` keeps the legacy behavior of rebuilding on every model turn.
 */
export const MEMORY_AUTO_RECALL_SCOPES = ["user_turn", "model_turn"] as const;
export type MemoryAutoRecallScope = (typeof MEMORY_AUTO_RECALL_SCOPES)[number];

/** Host identity, never an LLM-selected session identifier. */
export function memorySessionKey(workspaceKey: string, sessionId: string): string {
  return JSON.stringify([workspaceKey, sessionId]);
}

export interface MemoryEvidenceEvent {
  readonly ordinal: number;
  readonly eventId: string;
  readonly runId: string;
  readonly turnId: string;
  /** Timestamp from the committed RuntimeEvent, in epoch milliseconds. */
  readonly observedAt: number;
  readonly role: "user" | "assistant" | "other";
  readonly text: string;
}

export interface MemoryCheckpointBoundary {
  readonly checkpointId: string;
  readonly ordinal: number;
  readonly throughOrdinal: number;
  readonly coverageHash?: string;
  /** Old checkpoints without recoverable memory coverage may bootstrap a new cursor. */
  readonly bootstrap?: boolean;
  readonly disposition?: "eligible" | "policy_denied";
  /** Frozen checkpoint admission; never inferred from the recovering task. */
  readonly deletionRevision?: number;
  readonly settingsVersion?: number;
}

export interface MemoryExtractionSnapshot {
  /** Captured before queuing, never refreshed for an existing task. */
  readonly deletionRevision: number;
  readonly settingsVersion?: number;
  readonly trigger: "remember" | "extract" | "compaction";
  readonly sourceKind?: "terminal" | "checkpoint" | "explicit";
  /** Composite workspace/session identity used by cursors and provenance. */
  readonly sessionId: string;
  readonly workspaceKey: string;
  readonly runId: string;
  readonly turnId: string;
  readonly boundaryOrdinal: number;
  readonly boundaryEventId: string;
  /** Trusted recovery must match the original failed operation, never an outer job identity. */
  readonly recoveryForOperationId?: string;
  readonly events: readonly MemoryEvidenceEvent[];
  readonly sourceMessages?: readonly Message[];
  readonly sourceTools?: readonly ToolDefinition[];
  readonly sourceEventMessagePositions?: Readonly<Record<string, readonly number[]>>;
  readonly contextWindowTokens?: number;
  readonly reservedOutputTokens?: number;
  readonly checkpoints?: readonly MemoryCheckpointBoundary[];
  readonly completedBoundaries?: readonly MemoryCompletedBoundary[];
  readonly compactionCheckpointId?: string;
  readonly signal?: AbortSignal;
}

/** A terminal policy barrier shares the extraction cursor without pretending to be compaction. */
export interface MemoryCompletedBoundary {
  readonly ordinal: number;
  readonly disposition: "eligible" | "policy_denied";
  readonly deletionRevision?: number;
  readonly settingsVersion?: number;
}

export interface MemoryModelRequest {
  readonly stage: "proposal" | "localized" | "canonicalize";
  readonly prompt: string;
  readonly sourceMessages?: readonly Message[];
  readonly sourceTools?: readonly ToolDefinition[];
  readonly signal?: AbortSignal;
  /** Small bounded auxiliaries such as the recall selector cap their output. */
  readonly maxOutputTokens?: number;
  readonly trigger?: MemoryExtractionSnapshot["trigger"];
  readonly operationId?: string;
}

export interface MemoryExtractionModel {
  call(request: MemoryModelRequest): Promise<string>;
}

export type MemoryGateResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export interface AtomicMemorySettings {
  /** Caller context retained for compatibility; policy values are shared across the host. */
  readonly workspaceKey: string;
  readonly enabled: boolean;
  readonly autoExtract: boolean;
  readonly recallEnabled: boolean;
  readonly version: number;
}

/** Workspace management and extraction invalidation. */
export interface AtomicMemoryStore extends MemoryItemStore {
  close(): void;
  listItems(input: {
    readonly workspaceKey: string;
    readonly includeArchived?: boolean;
    readonly learningVersion?: 2;
    readonly limit?: number;
  }): Promise<readonly MemoryItemRecord[]>;
  readSettings(workspaceKey: string): Promise<AtomicMemorySettings>;
  updateSettings(input: {
    readonly workspaceKey: string;
    readonly expectedVersion: number;
    readonly enabled?: boolean;
    readonly autoExtract?: boolean;
    readonly recallEnabled?: boolean;
  }): Promise<AtomicMemorySettings>;
  deleteItem(input: {
    readonly itemId: string;
    readonly expectedVersion: number;
    readonly operationId: string;
  }): Promise<void>;
  readDeletionRevision(): Promise<number>;
  listExtractionJobs(input: {
    readonly workspaceKey: string;
    readonly sessionId: string;
    readonly afterJobId?: string;
    readonly limit?: number;
  }): Promise<readonly MemoryExtractionJob[]>;
  readExtractionMetrics(input: { from: number; to: number }): Promise<MemoryExtractionMetrics>;
  /** Atomically claim the global cooldown lease and snapshot up to 256 eligible Items. */
  claimMemoryConsolidation(input: {
    readonly ownerId: string;
    readonly now: number;
    readonly leaseDurationMs: number;
  }): Promise<MemoryConsolidationClaim | undefined>;
  /** Release only the matching claim generation; a stale owner cannot clear a newer lease. */
  releaseMemoryConsolidationClaim(input: {
    readonly claimId: string;
    readonly ownerId: string;
    readonly fencingToken: number;
  }): Promise<void>;
  /** Atomically archive a claimed subset and save a body-free, idempotent undo receipt. */
  commitMemoryConsolidation(
    input: CommitMemoryConsolidationRequest,
  ): Promise<MemoryConsolidationReceipt>;
  /** Lists only 30-day records that still have undo value or were already undone. */
  listMemoryConsolidationHistory(input: {
    readonly now: number;
  }): Promise<readonly MemoryConsolidationReceipt[]>;
  /** Restore every Item in a batch or none; each archived version is checked under one write lock. */
  undoMemoryConsolidation(
    input: UndoMemoryConsolidationRequest,
  ): Promise<UndoMemoryConsolidationResult>;
}

export interface AtomicMemoryEngineOptions {
  readonly store: AtomicMemoryStore;
  readonly model: MemoryExtractionModel;
  readonly gate: (trigger: MemoryExtractionSnapshot["trigger"]) => Promise<MemoryGateResult>;
  readonly onContentRejected?: (input: {
    readonly trigger: MemoryExtractionSnapshot["trigger"];
    readonly stage: MemoryModelRequest["stage"];
    readonly requested: boolean;
    readonly safetyCodes: readonly string[];
  }) => void;
}

export type AtomicMemoryResult =
  | MemoryExtractionReceipt
  | {
      readonly status: "unavailable";
      readonly reason?: string;
      readonly requestedItems: readonly [];
    };
