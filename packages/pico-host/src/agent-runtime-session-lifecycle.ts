/**
 * GOV-26：AgentRuntime Session 生命周期与执行边界准入。
 * Session 获取/fork 校验、configured child 边界对齐、Plan 中断都留在这一层。
 */
import { randomUUID } from "node:crypto";
import { executionBoundaryContains, type ExecutionBoundary } from "@pico/core/permission-profile";
import type { PersistedSessionSettings, PersistedSessionSettingsWrite } from "@pico/core";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import { PlanCoordinator } from "@pico/runtime/plan-coordinator";
import { RuntimeRun } from "@pico/pico-host/product-runtime-run";
import { globalSessionManager, type Session } from "@pico/pico-host/session";
import { createSessionForkRuntimePort } from "@pico/pico-host/session-fork-runtime-port-adapter";
import { SessionForkService } from "@pico/pico-host/session-fork-service";
import type { SessionManagerLease } from "@pico/pico-host/session-manager";
import type { RuntimeSessionSelection } from "@pico/core";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { RuntimeEventStoreIntegrityError } from "@pico/storage/runtime-event-store-contracts";
import {
  DEFAULT_CONTINUATION_TERMINAL_MIN_AGE_MS,
  type PrestartedRuntimeRun,
} from "@pico/pico-host/product-runtime-run-executor";
import type { WorkspaceRoots } from "@pico/pico-host/workspace-roots";
import type { RunAgentCliOptions } from "@pico/runtime/runtime-contract";

export async function reconcileConfiguredChildExecutionBoundary(
  session: Session,
  expectedBoundary: ExecutionBoundary,
  sessionMode: RuntimeSessionSelection["mode"],
): Promise<ExecutionBoundary> {
  if (expectedBoundary.kind === "external") {
    throw new Error("Configured child cannot use an external execution boundary");
  }
  return session.withSerializedExecution(async () => {
    const snapshot = session.getRuntimeStateSnapshot();
    const current = snapshot.boundary;
    const permissionMode = expectedBoundary.kind === "bypass" ? "full-access" : "ask";
    const settings = snapshot.settings
      ? configuredChildSettingsWithPermissionMode(snapshot.settings, permissionMode)
      : undefined;
    const settingsChanged = snapshot.settings?.permissionMode !== permissionMode;
    if (!current) {
      if (sessionMode !== "new") {
        throw new Error("Configured child execution boundary is unavailable");
      }
      session.updateRuntimeState({
        boundary: expectedBoundary,
        ...(settings ? { settings } : {}),
      });
      await session.flushPersistence();
      return expectedBoundary;
    }
    const boundaryChanged = !sameExecutionBoundaryCapability(current, expectedBoundary);
    if (!boundaryChanged && !settingsChanged) return current;
    if (current.kind === "external") {
      throw new Error("Configured child durable execution boundary is externally owned");
    }
    const store = session.runtimeEventStore;
    if (!store) throw new Error("Configured child execution boundary requires durable storage");
    for (const runId of await store.listRunIds(session.id)) {
      const run = await store.readRunProjection(session.id, runId);
      if (run?.startedEventId && !run.terminalEventId) {
        throw new Error("Configured child execution boundary cannot change during an active run");
      }
    }
    const latest = session.getRuntimeStateSnapshot().boundary;
    if (
      !latest ||
      latest.revision !== current.revision ||
      !sameExecutionBoundaryCapability(latest, current)
    ) {
      throw new Error("Configured child execution boundary revision changed during admission");
    }
    if (boundaryChanged && current.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Configured child execution boundary revision is exhausted");
    }
    const aligned: ExecutionBoundary = boundaryChanged
      ? expectedBoundary.kind === "bypass"
        ? { kind: "bypass", revision: current.revision + 1 }
        : {
            kind: "managed",
            profile: expectedBoundary.profile,
            revision: current.revision + 1,
          }
      : current;
    session.updateRuntimeState({
      boundary: aligned,
      ...(settings ? { settings } : {}),
    });
    await session.flushPersistence();
    const committedSnapshot = session.getRuntimeStateSnapshot();
    const committed = committedSnapshot.boundary;
    if (
      !committed ||
      committed.revision !== aligned.revision ||
      !sameExecutionBoundaryCapability(committed, aligned) ||
      (settings && committedSnapshot.settings?.permissionMode !== permissionMode)
    ) {
      throw new Error("Configured child execution boundary did not commit atomically");
    }
    return committed;
  });
}

function configuredChildSettingsWithPermissionMode(
  settings: PersistedSessionSettings,
  permissionMode: "ask" | "full-access",
): PersistedSessionSettingsWrite {
  return {
    ...(settings.title !== undefined ? { title: settings.title } : {}),
    ...(settings.forkFrom !== undefined ? { forkFrom: settings.forkFrom } : {}),
    ...(settings.sideConversation === true ? { sideConversation: true } : {}),
    provider: settings.provider,
    model: settings.model,
    modelRouteId: settings.modelRouteId,
    collaborationMode: "agent",
    orchestrationMode: settings.orchestrationMode,
    permissionMode,
    thinkingEffort: settings.thinkingEffort,
    thinkingEffortExplicit: settings.thinkingEffortExplicit,
    additionalDirectories: settings.additionalDirectories,
  };
}

export function sameExecutionBoundaryCapability(
  left: ExecutionBoundary,
  right: ExecutionBoundary,
): boolean {
  return executionBoundaryContains(left, right) && executionBoundaryContains(right, left);
}

export function applyExecutionBoundaryToWorkspaceRoots(
  roots: WorkspaceRoots,
  boundary: ExecutionBoundary | undefined,
): void {
  roots.replaceBoundaryProfile(boundary?.kind === "managed" ? boundary.profile : undefined);
}

export async function interruptOpenPlanExecution(
  coordinator: PlanCoordinator | undefined,
  planId: string | undefined,
  reason: string,
): Promise<void> {
  if (!coordinator || !planId) return;
  const projection = await coordinator.project();
  if (projection.execution?.planId !== planId || projection.execution.status !== "active") return;
  await coordinator.interrupt({
    operationId: `interrupt-plan:${randomUUID()}`,
    expectedSessionSequence: projection.sessionSequence,
    planId,
    reason,
  });
}

export async function acquireRuntimeSession({
  sessionSelection,
  workDir,
  picoHome,
  resumeExistingSession,
}: {
  sessionSelection: RuntimeSessionSelection;
  workDir: string;
  picoHome: string;
  resumeExistingSession: boolean;
}): Promise<SessionManagerLease> {
  const runtimeEventStore = new SqliteRuntimeEventStore({
    storageRoot: resolvePicoPaths(workDir, { picoHome }).workspace.root,
  });
  // 临时探测 store:manifest/fork 校验完成后立即归还 lease(连接句柄随 lease
  // 存活,泄漏会占住 pico.sqlite;Session 自带独立 store)。
  try {
    return await acquireRuntimeSessionWithStore(runtimeEventStore, {
      sessionSelection,
      workDir,
      picoHome,
      resumeExistingSession,
    });
  } finally {
    runtimeEventStore.close();
  }
}

async function acquireRuntimeSessionWithStore(
  runtimeEventStore: SqliteRuntimeEventStore,
  {
    sessionSelection,
    workDir,
    picoHome,
    resumeExistingSession,
  }: {
    sessionSelection: RuntimeSessionSelection;
    workDir: string;
    picoHome: string;
    resumeExistingSession: boolean;
  },
): Promise<SessionManagerLease> {
  let targetManifest = await runtimeEventStore.readSessionManifest(sessionSelection.sessionId);
  if (sessionSelection.mode === "fork") {
    const sourceManifest = await runtimeEventStore.readSessionManifest(
      sessionSelection.sourceSessionId,
    );
    if (!sourceManifest) {
      throw new Error(
        `无法 fork session ${sessionSelection.sourceSessionId}: RuntimeEvent 日志中不存在`,
      );
    }
    if (!targetManifest) {
      const sourceLease = await globalSessionManager.getOrCreatePinned(
        sessionSelection.sourceSessionId,
        workDir,
        {
          persistence: true,
          picoHome,
          runtimePort: createEngineRuntimePort(),
        },
      );
      try {
        const sourceCapability = sourceLease.session.runtimeEventCapability;
        if (!sourceCapability) {
          throw new Error(`Fork source requires a durable Session: ${sourceLease.session.id}`);
        }
        await RuntimeRun.repairSessionProjection(sourceLease.session, {
          capability: sourceCapability,
        });
        const forkService = new SessionForkService({
          workDir,
          picoHome,
          runtimePort: createSessionForkRuntimePort(),
        });
        try {
          await forkService.fork({
            sourceSessionId: sessionSelection.sourceSessionId,
            targetSessionId: sessionSelection.sessionId,
          });
        } finally {
          forkService.close();
        }
        targetManifest = await runtimeEventStore.readSessionManifest(sessionSelection.sessionId);
      } finally {
        sourceLease.release();
      }
    }
    // by_kind 末条点查(票 04):不再为找 fork 标记全量读会话事件。
    const forkEntry = await runtimeEventStore.readLastSessionEntryOfKind(
      sessionSelection.sessionId,
      "session.forked",
    );
    const forkEvent = forkEntry?.event.kind === "session.forked" ? forkEntry.event : undefined;
    if (!targetManifest || !forkEvent) {
      throw new Error(`fork target ${sessionSelection.sessionId} 缺少完整的 RuntimeEvent 历史`);
    }
    if (forkEvent.data.parentSessionId !== sessionSelection.sourceSessionId) {
      throw new Error(
        `fork target ${sessionSelection.sessionId} 记录的 parent ${forkEvent.data.parentSessionId} 与当前请求不一致`,
      );
    }
  }
  let lease: SessionManagerLease | undefined;
  if (resumeExistingSession) {
    const session = globalSessionManager.get(sessionSelection.sessionId, workDir, { picoHome });
    if (session) {
      lease = { session, release: globalSessionManager.pin(session) };
    }
  } else {
    lease = await globalSessionManager.getOrCreatePinned(sessionSelection.sessionId, workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
  }
  if (!lease) {
    throw new Error(`Cannot resume missing session: ${sessionSelection.sessionId}`);
  }
  try {
    const runtimeCapability = lease.session.runtimeEventCapability;
    const runtimeStore = lease.session.runtimeEventStore;
    if (!runtimeCapability || !runtimeStore) {
      throw new Error(`AgentRuntime requires a durable Session: ${sessionSelection.sessionId}`);
    }
    await RuntimeRun.repairSessionProjection(lease.session, { capability: runtimeCapability });
    return lease;
  } catch (error) {
    lease.release();
    throw error;
  }
}

/** Resolve immutable provenance before assembling any model-visible tools. */
export async function readInheritedRunSwarmAuthorization(
  session: Session,
  prestarted: PrestartedRuntimeRun | undefined,
  resume: boolean,
): Promise<RunAgentCliOptions["agentSwarmAuthorization"]> {
  const store = session.runtimeEventStore;
  if (!store) {
    if (prestarted) {
      throw new RuntimeEventStoreIntegrityError(
        `Prestarted Runtime run ${prestarted.runId} has no durable event store`,
      );
    }
    return undefined;
  }
  let sourceRunId = prestarted?.runId;
  if (!sourceRunId && resume) {
    const candidate = await store.findLatestInterruptedUnclaimedRun(session.id);
    if (
      candidate &&
      Date.now() - Date.parse(candidate.terminalAt) >= DEFAULT_CONTINUATION_TERMINAL_MIN_AGE_MS
    )
      sourceRunId = candidate.runId;
  }
  if (!sourceRunId) return undefined;
  const events = await store.readRun(session.id, sourceRunId);
  const start = events.find((event) => event.kind === "run.started");
  if (!start) {
    throw new RuntimeEventStoreIntegrityError(
      `Runtime authorization source ${sourceRunId} is missing its run.started fact`,
    );
  }
  if (prestarted && start.data.agentSwarmAuthorization !== prestarted.agentSwarmAuthorization) {
    throw new RuntimeEventStoreIntegrityError(
      `Prestarted Runtime run ${prestarted.runId} authorization does not match its persisted start`,
    );
  }
  return start.data.agentSwarmAuthorization;
}
