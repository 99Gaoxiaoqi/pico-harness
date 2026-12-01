import { resolvePicoPaths } from "@pico/storage/pico-paths";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { globalSessionManager, Session, SessionManager } from "@pico/pico-host/session";
import { SessionForkService } from "@pico/pico-host/session-fork-service";
import { SessionForkRuntimeConflictError } from "@pico/pico-host/session-fork-runtime-port";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import { createSessionForkRuntimePort } from "@pico/pico-host/session-fork-runtime-port-adapter";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { initializeRuntimeEventOwner } from "../helpers/runtime-event-owner.js";
import { operationalDatabasePath } from "@pico/storage";
import { RuntimeRun } from "@pico/pico-host/product-runtime-run";
import { StorageOperationJournal } from "@pico/storage/operation-journal";
import {
  getOrCreateSessionSettings,
  snapshotSessionSettings,
  setSessionCollaborationMode,
  setSessionPermissionMode,
} from "@pico/pico-host/config/session-settings";
import {
  createManagedExecutionBoundary,
  createWorkspaceWritePermissionProfile,
  type ExecutionBoundary,
} from "@pico/core/permission-profile";

/** Windows:分离的后台任务(memory recovery 等)可能短暂持有 pico.sqlite 句柄,
 * 删除临时目录按 EBUSY 有界重试,等待分离 drain 归还 lease。 */
async function rmRetry(target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 50 || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

test("session fork runtime port preserves the durable fork lifecycle", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-port-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const source = new Session("fork-port-source", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await source.recover();
    await source.commitMessages({ role: "user", content: "seed" });
    const store = source.runtimeEventStore!;
    const capability = source.runtimeEventCapability!;
    const port = createSessionForkRuntimePort();
    await port.reconcileIncompleteRuns({ capability });

    const snapshot = await source.readDurableForkSnapshot();
    const seedEntries = snapshot.runtimeSeedEntries;
    const statePublication = {
      eventId: "fork:fork-port-operation:state",
      at: "2026-01-01T00:00:00.000Z",
      patch: {
        boundary: createManagedExecutionBoundary(createWorkspaceWritePermissionProfile(), 3),
        settings: {
          provider: "openai" as const,
          model: "test",
          modelRouteId: "test/test",
          collaborationMode: "agent" as const,
          permissionMode: "ask" as const,
          orchestrationMode: "default" as const,
          thinkingEffort: "off",
          thinkingEffortExplicit: false,
          additionalDirectories: [],
        },
      },
    };
    const runId = port.deriveBootstrapRunId({
      sourceSessionId: source.id,
      targetSessionId: "fork-port-target",
      operationId: "fork-port-operation",
      operationCreatedAt: "2026-01-01T00:00:00.000Z",
      seedEntries,
      statePublication,
      workDir,
      runtimeAuthority: store,
    });
    assert.match(runId, /^fork-bootstrap:/u);
    assert.equal(
      port.deriveBootstrapRunId({
        sourceSessionId: source.id,
        targetSessionId: "fork-port-target",
        operationId: "fork-port-operation",
        operationCreatedAt: "2025-12-31T19:00:00-05:00",
        seedEntries,
        statePublication,
        workDir: `${workDir}/.`,
        runtimeAuthority: store,
      }),
      runId,
    );
    assert.notEqual(
      port.deriveBootstrapRunId({
        sourceSessionId: source.id,
        targetSessionId: "fork-port-target",
        operationId: "fork-port-operation",
        operationCreatedAt: "2027-01-01T00:00:00.000Z",
        seedEntries,
        statePublication,
        workDir,
        runtimeAuthority: store,
      }),
      runId,
    );
    assert.notEqual(
      port.deriveBootstrapRunId({
        sourceSessionId: source.id,
        targetSessionId: "fork-port-target",
        operationId: "fork-port-operation",
        operationCreatedAt: "2026-01-01T00:00:00.000Z",
        seedEntries,
        statePublication,
        workDir: join(root, "another-workspace"),
        runtimeAuthority: store,
      }),
      runId,
    );

    let publicationActive = true;
    const publication = {
      async assertOwned() {
        if (!publicationActive) throw new Error("fork publication expired");
      },
    };
    const bootstrap = {
      sourceSessionId: source.id,
      targetSessionId: "fork-port-target",
      operationId: "fork-port-operation",
      operationCreatedAt: "2026-01-01T00:00:00.000Z",
      seedEntries,
      workDir,
      runtimeAuthority: store,
      publication,
      statePublication,
    };
    await port.bootstrapFork(bootstrap);
    const targetEvents = await store.readSession("fork-port-target");
    const stateIndex = targetEvents.findIndex((event) => event.kind === "session.state.committed");
    const markerIndex = targetEvents.findIndex((event) => event.kind === "session.forked");
    assert.ok(stateIndex >= 0 && markerIndex > stateIndex);
    assert.equal(targetEvents[markerIndex]?.runId, runId);
    assert.equal(
      targetEvents.some((event) => event.kind === "session.forked"),
      true,
    );
    assert.equal(
      targetEvents.some(
        (event) =>
          event.kind === "session.state.committed" &&
          event.eventId === bootstrap.statePublication.eventId,
      ),
      true,
    );
    await port.bootstrapFork(bootstrap);
    assert.equal((await store.readSession("fork-port-target")).length, targetEvents.length);
    await port.bootstrapFork({ ...bootstrap, workDir: `${workDir}/.` });

    await assert.rejects(
      port.bootstrapFork({
        ...bootstrap,
        statePublication: {
          ...bootstrap.statePublication,
          patch: {
            ...bootstrap.statePublication.patch,
            settings: { ...bootstrap.statePublication.patch.settings, model: "conflict" },
          },
        },
      }),
      (error: unknown) => error instanceof SessionForkRuntimeConflictError,
    );
    await assert.rejects(
      port.bootstrapFork({
        ...bootstrap,
        operationCreatedAt: "2027-01-01T00:00:00.000Z",
      }),
      (error: unknown) => error instanceof SessionForkRuntimeConflictError,
    );
    await assert.rejects(
      port.bootstrapFork({
        ...bootstrap,
        workDir: join(root, "another-workspace"),
      }),
      (error: unknown) => error instanceof SessionForkRuntimeConflictError,
    );
    await assert.rejects(
      port.bootstrapFork({
        ...bootstrap,
        sourceThroughEventId: "wrong-source-boundary",
      }),
      /does not match its canonical seed/u,
    );
    publicationActive = false;
    await assert.rejects(port.bootstrapFork(bootstrap), /publication expired/u);
    assert.equal((await store.readSession("fork-port-target")).length, targetEvents.length);
    assert.equal(
      targetEvents.some((event) => event.kind === "run.terminal"),
      true,
    );
  } finally {
    await source.close();
    await rmRetry(root);
  }
});

test("session fork runtime port composes the coordinator for Session callers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-port-compose-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const sourceSessionId = "fork-port-compose-source";
  const targetSessionId = "fork-port-compose-target";
  const source = await globalSessionManager.getOrCreate(sourceSessionId, workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    getOrCreateSessionSettings(
      {
        sessionId: sourceSessionId,
        cwd: workDir,
        picoHome,
        provider: "openai",
        model: "test",
        modelRouteId: "openai/test",
        collaborationMode: "agent",
        permissionMode: "ask",
      },
      { persistence: source },
    );
    await source.commitMessages({ role: "user", content: "seed through composed port" });
    await createSessionForkRuntimePort().forkSession({
      workDir,
      picoHome,
      fileHistoryBaseDir: source.fileHistoryBaseDir,
      sourceSessionId,
      targetSessionId,
    });

    const targetEvents = await source.runtimeEventStore!.readSession(targetSessionId);
    assert.ok(
      targetEvents.some(
        (event) =>
          event.kind === "message.committed" &&
          event.data.message.content.includes("composed port"),
      ),
    );
  } finally {
    await globalSessionManager.delete(sourceSessionId, workDir, { picoHome })?.close();
    await globalSessionManager.delete(targetSessionId, workDir, { picoHome })?.close();
    await rmRetry(root);
  }
});

test("SessionForkService can create an empty prefix before a first user message", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-empty-prefix-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workDir, { recursive: true });
  const manager = new SessionManager();
  const sourceSessionId = "empty-prefix-source";
  const targetSessionId = "empty-prefix-target";
  try {
    const source = await manager.getOrCreate(sourceSessionId, workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    await source.recover();
    await source.importHistoryMessages([{ role: "user", content: "original" }]);
    const entries = await source.runtimeEventStore!.readSessionEntries(sourceSessionId);
    const firstEventId = entries[0]?.event.eventId;
    assert.ok(firstEventId);
    assert.equal(entries.length, 1, "imported history can begin directly with a user message");

    const settings = getOrCreateSessionSettings(
      {
        sessionId: sourceSessionId,
        cwd: workDir,
        picoHome,
        provider: "openai",
        model: "test",
        modelRouteId: "openai/test",
        collaborationMode: "agent",
        permissionMode: "ask",
      },
      { persistence: source },
    );
    assert.equal(setSessionCollaborationMode(settings, "agent").ok, true);
    assert.equal(setSessionPermissionMode(settings, "ask").ok, true);
    source.updateRuntimeState({ settings: snapshotSessionSettings(settings) });
    await source.flushPersistence();

    const forkService = new SessionForkService({
      workDir,
      picoHome,
      sessionManager: manager,
      runtimeStore: source.runtimeEventStore,
      runtimePort: createSessionForkRuntimePort(),
      createOperationId: () => "empty-prefix-operation",
    });
    try {
      await forkService.fork({
        sourceSessionId,
        targetSessionId,
        beforeFirstEventId: firstEventId,
        operationId: "empty-prefix-operation",
      });
    } finally {
      forkService.close();
    }

    const target = await manager.getOrCreate(targetSessionId, workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    await target.recover();
    assert.deepEqual(
      target.getHistory().map((message) => message.content),
      [],
    );
    assert.deepEqual(
      source.getHistory().map((message) => message.content),
      ["original"],
    );
  } finally {
    await manager.delete(sourceSessionId, workDir, { picoHome })?.close();
    await manager.delete(targetSessionId, workDir, { picoHome })?.close();
    await rmRetry(root);
  }
});

test("fork inherits both interaction axes and survives target Resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-permissions-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const manager = new SessionManager();
  const cases = [
    ["agent", "ask"],
    ["agent", "auto"],
    ["agent", "full-access"],
    ["plan", "ask"],
    ["plan", "auto"],
    ["plan", "full-access"],
  ] as const;

  try {
    for (const [index, [collaborationMode, permissionMode]] of cases.entries()) {
      const sourceSessionId = `fork-permission-source-${index}`;
      const targetSessionId = `fork-permission-target-${index}`;
      const source = await manager.getOrCreate(sourceSessionId, workDir, {
        persistence: true,
        picoHome,
        runtimePort: createEngineRuntimePort(),
      });
      const settings = getOrCreateSessionSettings(
        {
          sessionId: sourceSessionId,
          cwd: workDir,
          picoHome,
          provider: "openai",
          model: "test",
          modelRouteId: "openai/test",
          collaborationMode,
          permissionMode,
        },
        { persistence: source },
      );
      assert.equal(setSessionCollaborationMode(settings, collaborationMode).ok, true);
      assert.equal(setSessionPermissionMode(settings, permissionMode).ok, true);
      await source.commitMessages({ role: "user", content: `seed ${index}` });
      await source.flushPersistence();
      const initialBoundary = source.getRuntimeStateSnapshot().boundary;
      assert.ok(initialBoundary);
      const sourceBoundary: ExecutionBoundary =
        initialBoundary.kind === "managed"
          ? {
              kind: "managed",
              revision: index + 11,
              profile: {
                ...structuredClone(initialBoundary.profile),
                name: "custom",
                fileSystem: {
                  ...structuredClone(initialBoundary.profile.fileSystem),
                  entries: [
                    ...structuredClone(initialBoundary.profile.fileSystem.entries),
                    {
                      kind: "path",
                      access: "write",
                      path: join(workDir, `granted-${index}`),
                      match: "subtree",
                    },
                  ],
                },
              },
            }
          : { ...initialBoundary, revision: index + 11 };
      source.updateRuntimeState({ boundary: sourceBoundary });
      await source.flushPersistence();

      const journal = new StorageOperationJournal({
        storageRoot: resolvePicoPaths(workDir, { picoHome: picoHome }).workspace.root,
      });
      const operationId = `fork-permission-op-${index}`;
      const service = new SessionForkService({
        workDir,
        picoHome,
        sessionManager: manager,
        runtimeStore: source.runtimeEventStore!,
        journal,
        runtimePort: createSessionForkRuntimePort(),
        createOperationId: () => operationId,
      });
      try {
        await service.fork({
          sourceSessionId,
          targetSessionId,
        });
      } finally {
        service.close();
      }

      const operation = await journal.get(operationId);
      assert.equal(operation?.kind, "fork");
      if (operation?.kind === "fork") {
        assert.equal(operation.targetCollaborationMode, collaborationMode);
        assert.equal(operation.targetPermissionMode, permissionMode);
      }

      const resumed = new Session(targetSessionId, workDir, {
        persistence: true,
        picoHome,
        runtimePort: createEngineRuntimePort(),
      });
      try {
        await resumed.recover();
        const inherited = resumed.getRuntimeStateSnapshot();
        assert.equal(inherited.settings?.collaborationMode, collaborationMode);
        assert.equal(inherited.settings?.permissionMode, permissionMode);
        assert.deepEqual(inherited.settings?.additionalDirectories, []);
        assert.deepEqual(inherited.boundary, sourceBoundary);
        assert.equal(inherited.boundary?.revision, sourceBoundary.revision);
      } finally {
        await resumed.close();
      }
    }
  } finally {
    for (const index of cases.keys()) {
      await manager.delete(`fork-permission-source-${index}`, workDir, { picoHome })?.close();
    }
    await rmRetry(root);
  }
});

test("historical fork cannot re-expand the source's current managed boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-historical-fork-boundary-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const manager = new SessionManager();
  const sourceSessionId = "historical-fork-boundary-source";
  const targetSessionId = "historical-fork-boundary-target";
  const source = await manager.getOrCreate(sourceSessionId, workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    const sourceSettings = getOrCreateSessionSettings(
      {
        sessionId: sourceSessionId,
        cwd: workDir,
        picoHome,
        provider: "openai",
        model: "test",
        modelRouteId: "openai/test",
        collaborationMode: "agent",
        permissionMode: "full-access",
      },
      { persistence: source },
    );
    await source.commitMessages({ role: "user", content: "historical full-access seed" });
    await source.flushPersistence();
    const throughEventId = (await source.readDurableForkSnapshot()).runtimeSeedEntries.findLast(
      (entry) => entry.kind === "model",
    )?.event.eventId;
    assert.ok(throughEventId);

    assert.equal(setSessionPermissionMode(sourceSettings, "auto").ok, true);
    const currentBoundary = createManagedExecutionBoundary(
      createWorkspaceWritePermissionProfile(),
      17,
    );
    source.updateRuntimeState({ boundary: currentBoundary });
    await source.flushPersistence();

    const service = new SessionForkService({
      workDir,
      picoHome,
      sessionManager: manager,
      runtimeStore: source.runtimeEventStore!,
      runtimePort: createSessionForkRuntimePort(),
    });
    try {
      await service.fork({ sourceSessionId, targetSessionId, throughEventId });
    } finally {
      service.close();
    }

    const target = new Session(targetSessionId, workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    try {
      await target.recover();
      const targetSettings = getOrCreateSessionSettings(
        {
          sessionId: targetSessionId,
          cwd: workDir,
          picoHome,
          provider: "openai",
          model: "ignored-on-restore",
          modelRouteId: "openai/ignored-on-restore",
          collaborationMode: "agent",
          permissionMode: "full-access",
        },
        { persistence: target },
      );
      await target.flushPersistence();
      assert.equal(targetSettings.permissionMode, "auto");
      assert.deepEqual(target.getRuntimeStateSnapshot().boundary, currentBoundary);
    } finally {
      await target.close();
    }
  } finally {
    await manager.delete(sourceSessionId, workDir, { picoHome })?.close();
    await rmRetry(root);
  }
});

test("historical fork keeps current settings when the selected prefix predates its settings event", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-historical-fork-settings-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const manager = new SessionManager();
  const sourceSessionId = "historical-fork-settings-source";
  const targetSessionId = "historical-fork-settings-target";
  const source = await manager.getOrCreate(sourceSessionId, workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await source.recover();
    await source.importHistoryMessages([
      { role: "user", content: "earlier prompt" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "message to revise" },
    ]);
    const entries = await source.runtimeEventStore!.readSessionEntries(sourceSessionId);
    const targetIndex = entries.findIndex(
      ({ event }) =>
        event.kind === "message.committed" && event.data.message.content === "message to revise",
    );
    assert.ok(targetIndex > 0, "the revised user message must have a prior event boundary");
    const throughEventId = entries[targetIndex - 1]!.event.eventId;

    getOrCreateSessionSettings(
      {
        sessionId: sourceSessionId,
        cwd: workDir,
        picoHome,
        provider: "openai",
        model: "test",
        modelRouteId: "openai/test",
        collaborationMode: "agent",
        permissionMode: "ask",
      },
      { persistence: source },
    );
    await source.flushPersistence();
    assert.equal(source.getRuntimeStateSnapshot().settings?.modelRouteId, "openai/test");
    const forkSnapshot = await source.readDurableForkSnapshotAt(throughEventId);
    assert.equal(forkSnapshot.hydration.runtime.settings?.modelRouteId, "openai/test");

    const service = new SessionForkService({
      workDir,
      picoHome,
      sessionManager: manager,
      runtimeStore: source.runtimeEventStore!,
      runtimePort: createSessionForkRuntimePort(),
    });
    try {
      await service.fork({ sourceSessionId, targetSessionId, throughEventId });
    } finally {
      service.close();
    }

    const target = await manager.getOrCreate(targetSessionId, workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    try {
      await target.recover();
      assert.equal(target.getRuntimeStateSnapshot().settings?.modelRouteId, "openai/test");
      assert.deepEqual(
        target.getHistory().map((message) => message.content),
        ["earlier prompt", "earlier answer"],
      );
    } finally {
      await target.close();
    }
  } finally {
    await manager.delete(sourceSessionId, workDir, { picoHome })?.close();
    await manager.delete(targetSessionId, workDir, { picoHome })?.close();
    await rmRetry(root);
  }
});

test("settings-less fork recovery rejects the obsolete frozen bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-legacy-permission-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const sourceSessionId = "fork-legacy-permission-source";
  const targetSessionId = "fork-legacy-permission-target";
  const operationId = "fork-legacy-permission-op";
  const manager = new SessionManager();
  const source = await manager.getOrCreate(sourceSessionId, workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  const journal = new StorageOperationJournal({
    storageRoot: resolvePicoPaths(workDir, { picoHome: picoHome }).workspace.root,
  });
  let injectFailure = true;
  const service = new SessionForkService({
    workDir,
    picoHome,
    sessionManager: manager,
    runtimeStore: source.runtimeEventStore!,
    journal,
    runtimePort: createSessionForkRuntimePort(),
    createOperationId: () => operationId,
    hooks: {
      beforeRuntimeBootstrap: () => {
        if (injectFailure) throw new Error("injected crash before publication");
      },
    },
  });
  try {
    getOrCreateSessionSettings(
      {
        sessionId: sourceSessionId,
        cwd: workDir,
        picoHome,
        provider: "openai",
        model: "test",
        modelRouteId: "openai/test",
        collaborationMode: "agent",
        permissionMode: "ask",
      },
      { persistence: source },
    );
    await source.commitMessages({ role: "user", content: "legacy recovery seed" });
    await source.flushPersistence();
    await assert.rejects(
      service.fork({ sourceSessionId, targetSessionId }),
      /injected crash before publication/u,
    );

    const failedBeforeRewrite = await journal.get(operationId);
    assert.ok(failedBeforeRewrite?.kind === "fork");
    const frozenPath = join(failedBeforeRewrite.stagingDirectory, "runtime-fork.json");
    const frozen = JSON.parse(await readFile(frozenPath, "utf8")) as Record<string, unknown>;
    delete frozen["settings"];
    const frozenContents = `${JSON.stringify(frozen)}\n`;
    await writeFile(frozenPath, frozenContents);
    const manifestPath = join(failedBeforeRewrite.stagingDirectory, "fork-bundle.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    manifest["contentSha256"] = createHash("sha256").update(frozenContents).digest("hex");
    manifest["sizeBytes"] = Buffer.byteLength(frozenContents);
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

    const database = new DatabaseSync(
      operationalDatabasePath(source.runtimeEventStore!.storageRoot),
    );
    try {
      const row = database
        .prepare("SELECT operation_json FROM storage_operations WHERE operation_id = ?")
        .get(operationId) as { operation_json: string };
      const canonical = JSON.parse(row.operation_json) as Record<string, unknown>;
      canonical["bundleManifest"] = {
        manifestPath,
        stagedBundlePath: frozenPath,
        contentSha256: manifest["contentSha256"],
        sizeBytes: manifest["sizeBytes"],
      };
      database
        .prepare("UPDATE storage_operations SET operation_json = ? WHERE operation_id = ?")
        .run(JSON.stringify(canonical), operationId);
    } finally {
      database.close();
    }

    const failed = await journal.get(operationId);
    assert.equal(failed?.state, "sidecars_committed");
    injectFailure = false;
    await service.reconcileUnfinished();
    const rejected = await journal.get(operationId);
    assert.equal(rejected?.state, "needs_attention");
    assert.match(rejected?.error?.message ?? "", /Invalid frozen Runtime state/u);
  } finally {
    service.close();
    await manager.delete(sourceSessionId, workDir, { picoHome })?.close();
    await rmRetry(root);
  }
});

test("completed fork rejects a state fact appended after its publication marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-marker-order-"));
  const workDir = join(root, "workspace");
  const targetSessionId = "fork-marker-order-target";
  const canonicalStore = new SqliteRuntimeEventStore({
    storageRoot: join(root, "canonical-runtime"),
  });
  const reorderedStore = new SqliteRuntimeEventStore({
    storageRoot: join(root, "reordered-runtime"),
  });
  const statePublication = {
    eventId: "fork:marker-order:state",
    at: "2026-01-01T00:00:00.000Z",
    patch: {
      boundary: createManagedExecutionBoundary(createWorkspaceWritePermissionProfile(), 4),
      settings: {
        provider: "openai" as const,
        model: "test",
        modelRouteId: "test/test",
        collaborationMode: "agent" as const,
        permissionMode: "ask" as const,
        orchestrationMode: "default" as const,
        thinkingEffort: "off",
        thinkingEffortExplicit: false,
        additionalDirectories: [],
      },
    },
  };
  const { ownerFence } = await initializeRuntimeEventOwner(canonicalStore, {
    sessionId: targetSessionId,
    workDir,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  const bootstrap = {
    sourceSessionId: "fork-marker-order-source",
    targetSessionId,
    operationId: "fork-marker-order-operation",
    operationCreatedAt: "2026-01-01T00:00:00.000Z",
    seedEntries: [],
    statePublication,
    workDir,
    store: canonicalStore,
    writeGuard: {
      async assertRuntimeEventWriteAllowed() {
        return ownerFence;
      },
    },
  };
  try {
    await RuntimeRun.bootstrapFork(bootstrap);
    const canonical = await canonicalStore.readSession(targetSessionId);
    const eventByKind = new Map(canonical.map((event) => [event.kind, event]));
    const { ownerFence: reorderedFence } = await initializeRuntimeEventOwner(reorderedStore, {
      sessionId: targetSessionId,
      workDir,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    for (const kind of [
      "run.started",
      "session.forked",
      "session.state.committed",
      "run.terminal",
    ] as const) {
      const event = eventByKind.get(kind);
      assert.ok(event, `missing canonical ${kind}`);
      await reorderedStore.append(event, { ownerFence: reorderedFence });
    }

    await assert.rejects(
      RuntimeRun.bootstrapFork({ ...bootstrap, store: reorderedStore }),
      (error: unknown) => error instanceof SessionForkRuntimeConflictError,
    );
  } finally {
    canonicalStore.close();
    reorderedStore.close();
    await rmRetry(root);
  }
});

test("completed fork cannot add state after its publication marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-state-barrier-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const source = new Session("fork-state-barrier-source", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await source.recover();
    await source.commitMessages({ role: "user", content: "seed" });
    const store = source.runtimeEventStore!;
    const port = createSessionForkRuntimePort();
    const snapshot = await source.readDurableForkSnapshot();
    const bootstrap = {
      sourceSessionId: source.id,
      targetSessionId: "fork-state-barrier-target",
      operationId: "fork-state-barrier-operation",
      operationCreatedAt: "2026-01-01T00:00:00.000Z",
      seedEntries: snapshot.runtimeSeedEntries,
      workDir,
      runtimeAuthority: store,
      publication: { async assertOwned() {} },
    };

    await port.bootstrapFork(bootstrap);
    await assert.rejects(
      port.bootstrapFork({
        ...bootstrap,
        statePublication: {
          eventId: "fork:state-barrier:state",
          at: "2026-01-01T00:00:00.000Z",
          patch: {
            boundary: createManagedExecutionBoundary(createWorkspaceWritePermissionProfile(), 5),
            settings: {
              provider: "openai",
              model: "test",
              modelRouteId: "test/test",
              collaborationMode: "agent",
              permissionMode: "ask",
              orchestrationMode: "default",
              thinkingEffort: "off",
              thinkingEffortExplicit: false,
              additionalDirectories: [],
            },
          },
        },
      }),
      (error: unknown) => error instanceof SessionForkRuntimeConflictError,
    );
    assert.equal(
      (await store.readSession(bootstrap.targetSessionId)).some(
        (event) => event.kind === "session.state.committed",
      ),
      false,
    );
  } finally {
    await source.close();
    await rmRetry(root);
  }
});

test("session fork rejects a Runtime store that differs from the source Session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-store-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const manager = new SessionManager();
  const source = await manager.getOrCreate("fork-store-source", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  const foreignStore = new SqliteRuntimeEventStore({
    storageRoot: join(root, "foreign-runtime"),
  });
  try {
    await source.recover();
    await source.commitMessages({ role: "user", content: "seed" });
    const service = new SessionForkService({
      workDir,
      picoHome,
      sessionManager: manager,
      runtimeStore: foreignStore,
      runtimePort: createSessionForkRuntimePort(),
    });

    await assert.rejects(
      service.fork({
        sourceSessionId: source.id,
        targetSessionId: "fork-store-target",
      }),
      /does not match source Session store/u,
    );
    assert.equal(await foreignStore.readSessionManifest("fork-store-target"), undefined);
  } finally {
    await source.close();
    foreignStore.close();
    await rmRetry(root);
  }
});

test("SessionForkService explicitly rejects legacy v1-v7 fork bundles", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-legacy-bundle-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const journal = new StorageOperationJournal({
    storageRoot: resolvePicoPaths(workDir, { picoHome: picoHome }).workspace.root,
  });
  const service = new SessionForkService({
    workDir,
    picoHome,
    journal,
    runtimePort: createSessionForkRuntimePort(),
  });
  try {
    for (const version of [1, 2, 3, 4, 5, 6, 7] as const) {
      const operationId = `legacy-fork-v${version}`;
      const stagingDirectory = join(root, "staging", operationId);
      const sourceCursor = {
        logId: "legacy-source",
        seq: version,
        epoch: 0,
        eventId: `source-event-v${version}`,
      };
      await mkdir(stagingDirectory, { recursive: true });
      const stagedBundlePath = join(stagingDirectory, "runtime-fork.json");
      const frozenContents = `${JSON.stringify({
        schemaVersion: version,
        operationId,
        sourceSessionId: "legacy-source",
        targetSessionId: `legacy-target-v${version}`,
        sourceCursor,
        ...(version <= 2 ? { messages: [] } : { historyEntries: [] }),
      })}\n`;
      const contentSha256 = createHash("sha256").update(frozenContents).digest("hex");
      await writeFile(stagedBundlePath, frozenContents);
      const manifestPath = join(stagingDirectory, "fork-bundle.json");
      await writeFile(
        manifestPath,
        `${JSON.stringify({
          schemaVersion: 2,
          operationId,
          sourceCursor,
          targetSessionId: `legacy-target-v${version}`,
          stagingDirectory,
          stagedBundlePath,
          contentSha256,
          sizeBytes: Buffer.byteLength(frozenContents),
        })}\n`,
      );
      await journal.create({
        kind: "fork",
        operationId,
        sessionId: "legacy-source",
        sourceSessionId: "legacy-source",
        sourceCursor,
        targetSessionId: `legacy-target-v${version}`,
        targetCollaborationMode: "agent",
        targetPermissionMode: "ask",
        stagingDirectory,
        bundleManifest: {
          manifestPath,
          stagedBundlePath,
          contentSha256,
          sizeBytes: Buffer.byteLength(frozenContents),
        },
      });
    }

    await service.reconcileUnfinished();
    for (const version of [1, 2, 3, 4, 5, 6, 7] as const) {
      const operation = await journal.get(`legacy-fork-v${version}`);
      assert.equal(operation?.state, "needs_attention");
      assert.match(
        operation?.error?.message ?? "",
        new RegExp(`v${version} is no longer supported`, "u"),
      );
    }
  } finally {
    service.close();
    await rmRetry(root);
  }
});

test("fork bootstrap reports a conflicting terminal as a typed durable conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-fork-terminal-conflict-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const source = new Session("fork-terminal-source", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await source.recover();
    await source.commitMessages({ role: "user", content: "seed" });
    const store = source.runtimeEventStore!;
    const port = createSessionForkRuntimePort();
    const snapshot = await source.readDurableForkSnapshot();
    const bootstrap = {
      sourceSessionId: source.id,
      targetSessionId: "fork-terminal-target",
      operationId: "fork-terminal-operation",
      operationCreatedAt: "2026-01-01T00:00:00.000Z",
      seedEntries: snapshot.runtimeSeedEntries,
      workDir,
      runtimeAuthority: store,
      publication: { async assertOwned() {} },
    };
    await port.bootstrapFork(bootstrap);
    const terminal = (await store.readSession(bootstrap.targetSessionId)).find(
      (event) => event.kind === "run.terminal",
    );
    assert.ok(terminal?.kind === "run.terminal");
    // SQLite 纪元:等价于旧 fixture 的"改写 session.jsonl 删掉 terminal 行"——
    // 直接删 runtime_events 行并把 sessions 水位修回一致,再追加冲突 terminal。
    const database = new DatabaseSync(operationalDatabasePath(store.storageRoot));
    try {
      const deleteTerminal = database.prepare(
        "DELETE FROM runtime_events WHERE session_id = ? AND event_id = ?",
      );
      deleteTerminal.run(bootstrap.targetSessionId, terminal.eventId);
      database
        .prepare(
          `UPDATE sessions
           SET last_event_seq = (SELECT COALESCE(MAX(event_seq), 0) FROM runtime_events WHERE session_id = ?1),
               event_count = (SELECT COUNT(*) FROM runtime_events WHERE session_id = ?1),
               storage_bytes = (SELECT COALESCE(SUM(length(payload_json)), 0) FROM runtime_events WHERE session_id = ?1),
               last_event_at = (SELECT MAX(at) FROM runtime_events WHERE session_id = ?1)
           WHERE session_id = ?1`,
        )
        .run(bootstrap.targetSessionId);
      database
        .prepare(
          `UPDATE runtime_run_projection
           SET terminal_event_id = NULL, terminal_sequence = NULL, terminal_status = NULL,
               last_event_sequence = last_event_sequence - 1
           WHERE session_id = ? AND run_id = ?`,
        )
        .run(bootstrap.targetSessionId, terminal.runId);
    } finally {
      database.close();
    }
    await store.rebuildSessionCatalogRow(bootstrap.targetSessionId);
    await store.append(
      {
        ...terminal,
        eventId: `${terminal.eventId}:conflict`,
        data: { status: "failed", reason: "injected conflict" },
      },
      { ownerFence: await store.readOwnerFence(bootstrap.targetSessionId) },
    );

    await assert.rejects(
      port.bootstrapFork(bootstrap),
      (error: unknown) =>
        error instanceof SessionForkRuntimeConflictError && error.reason === "target_conflict",
    );
  } finally {
    await source.close();
    await rmRetry(root);
  }
});
