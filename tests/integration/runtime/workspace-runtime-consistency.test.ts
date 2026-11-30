import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntimeRequest, RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import { canonicalizeWorkspacePath, resolveGitBranch } from "@pico/pico-host/workspace-registry";
import { WorkspaceRegistrationStore } from "@pico/pico-host/workspace-registration";
import { WorkspaceRuntimeService } from "@pico/pico-host/workspace-runtime-service";
import type { WorkspaceTaskRuntime } from "@pico/pico-host/workspace-task-runtime";
import { credentialRefForProvider } from "@pico/pico-host/provider/credential-vault";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";
import { openOperationalDatabaseForBindingRepairSync } from "@pico/storage";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { TaskHostRuntime } from "@pico/pico-host/task-host-runtime";
import { DesktopRuntimeService } from "@pico/pico-host/desktop-runtime-service";

test("workspace branch discovery reports the current Git branch", async (context) => {
  const fixture = await createFixture("workspace-branch-discovery");
  context.after(() => rm(fixture.root, { recursive: true, force: true }));
  await runGit(["init", "--quiet", "--initial-branch=mobile-test"], fixture.workspace);

  assert.equal(await resolveGitBranch(fixture.workspace), "mobile-test");
});

test("linked Git worktree keeps its own canonical Runtime identity", async (context) => {
  const fixture = await createFixture("linked-worktree-identity");
  const linkedWorktree = join(fixture.root, "linked-worktree");
  const linkedChild = join(linkedWorktree, "packages", "app");
  context.after(() => rm(fixture.root, { recursive: true, force: true }));
  await runGit(["init", "--quiet", "--initial-branch=main"], fixture.workspace);
  await runGit(
    [
      "-c",
      "user.name=Pico Test",
      "-c",
      "user.email=pico@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "baseline",
    ],
    fixture.workspace,
  );
  await runGit(
    ["worktree", "add", "--quiet", "-b", "linked-test", linkedWorktree],
    fixture.workspace,
  );
  await mkdir(linkedChild, { recursive: true });

  const mainIdentity = await canonicalizeWorkspacePath(fixture.workspace);
  const linkedIdentity = await canonicalizeWorkspacePath(linkedChild);
  assert.equal(mainIdentity, await realpath(fixture.workspace));
  assert.equal(linkedIdentity, await realpath(linkedWorktree));
  assert.notEqual(linkedIdentity, mainIdentity);
});

test("Git discovery ignores inherited repository-selection environment", async (context) => {
  const fixture = await createFixture("git-environment-isolation");
  const ordinaryWorkspace = join(fixture.root, "ordinary-workspace");
  await mkdir(ordinaryWorkspace, { recursive: true });
  await runGit(["init", "--quiet", "--initial-branch=main"], fixture.workspace);
  context.after(() => rm(fixture.root, { recursive: true, force: true }));

  const previousGitDir = process.env.GIT_DIR;
  const previousGitWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = join(fixture.workspace, ".git");
  process.env.GIT_WORK_TREE = fixture.workspace;
  try {
    assert.equal(
      await canonicalizeWorkspacePath(ordinaryWorkspace),
      await realpath(ordinaryWorkspace),
    );
    assert.equal(
      await canonicalizeWorkspacePath(fixture.workspace),
      await realpath(fixture.workspace),
    );
  } finally {
    restoreEnvironment("GIT_DIR", previousGitDir);
    restoreEnvironment("GIT_WORK_TREE", previousGitWorkTree);
  }
});

test("Task Runtime Git discovery ignores inherited repository-selection environment", async (context) => {
  const fixture = await createFixture("task-git-environment-isolation");
  const otherRepository = join(fixture.root, "other-repository");
  await mkdir(otherRepository);
  await initializeGitRepository(fixture.workspace);
  await initializeGitRepository(otherRepository);

  const previousGitDir = process.env.GIT_DIR;
  const previousGitWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = join(fixture.workspace, ".git");
  process.env.GIT_WORK_TREE = fixture.workspace;
  let runtime: TaskHostRuntime | undefined;
  try {
    runtime = await TaskHostRuntime.create({
      workDir: otherRepository,
      picoHome: fixture.picoHome,
    });
  } finally {
    restoreEnvironment("GIT_DIR", previousGitDir);
    restoreEnvironment("GIT_WORK_TREE", previousGitWorkTree);
  }
  context.after(async () => {
    await runtime?.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  assert.ok(runtime);
  assert.equal(await realpath(runtime.repoRoot), await realpath(otherRepository));
});

test("legacy child registrations migrate to the Git identity and remain removable", async (context) => {
  const fixture = await createFixture("legacy-registration-migration");
  const childWorkspace = join(fixture.workspace, "packages", "app");
  const registrationPath = join(fixture.picoHome, "registrations.json");
  await mkdir(childWorkspace, { recursive: true });
  await runGit(["init", "--quiet", "--initial-branch=main"], fixture.workspace);
  const canonicalWorkspace = await realpath(fixture.workspace);
  const legacyChild = await realpath(childWorkspace);
  const registrationStore = new WorkspaceRegistrationStore(registrationPath);
  const service = new WorkspaceRuntimeService({
    env: { PICO_HOME: fixture.picoHome },
    registrationStore,
    execute: async () => undefined,
  });
  context.after(async () => {
    await service.close();
    await rm(fixture.root, { recursive: true, force: true });
  });

  await writeRegistrationFixture(registrationPath, [legacyChild, canonicalWorkspace]);
  assert.deepEqual(await registrationStore.list(), [canonicalWorkspace]);

  await writeRegistrationFixture(registrationPath, [legacyChild]);
  const unregistered = asRecord(
    await service.handle(
      createRuntimeRequest("workspace.unregister", { workspacePath: childWorkspace }),
    ),
  );
  assert.equal(unregistered["workspacePath"], canonicalWorkspace);
  assert.deepEqual(await registrationStore.list(), []);

  const removedWorkspace = join(fixture.root, "removed-workspace");
  await mkdir(removedWorkspace);
  const canonicalRemovedWorkspace = await realpath(removedWorkspace);
  await registrationStore.register(removedWorkspace);
  await rm(removedWorkspace, { recursive: true });
  const removed = asRecord(
    await service.handle(
      createRuntimeRequest("workspace.unregister", { workspacePath: removedWorkspace }),
    ),
  );
  assert.equal(removed["workspacePath"], canonicalRemovedWorkspace);
  assert.deepEqual(await registrationStore.list(), []);

  const removedChild = join(fixture.workspace, "packages", "removed-app");
  await mkdir(removedChild, { recursive: true });
  assert.equal(await registrationStore.register(removedChild), canonicalWorkspace);
  await rm(removedChild, { recursive: true });
  const removedFromAncestor = asRecord(
    await service.handle(
      createRuntimeRequest("workspace.unregister", { workspacePath: removedChild }),
    ),
  );
  assert.equal(removedFromAncestor["workspacePath"], canonicalWorkspace);
  assert.deepEqual(await registrationStore.list(), []);

  const prunedWorkspace = join(fixture.root, "pruned-workspace");
  await mkdir(prunedWorkspace);
  const canonicalPrunedWorkspace = await realpath(prunedWorkspace);
  await registrationStore.register(prunedWorkspace);
  await rm(prunedWorkspace, { recursive: true });
  assert.deepEqual(await registrationStore.list(), [], "读取登记时应暂时隐藏不存在的路径");
  await mkdir(prunedWorkspace);
  assert.deepEqual(
    await registrationStore.list(),
    [canonicalPrunedWorkspace],
    "临时离线的登记路径恢复后应自动重新出现",
  );
  await registrationStore.unregister(prunedWorkspace);
});

test("Desktop unregister checks active Runs on the canonical root of a deleted child", async (context) => {
  const fixture = await createFixture("deleted-child-active-run");
  const childWorkspace = join(fixture.workspace, "packages", "app");
  await mkdir(childWorkspace, { recursive: true });
  await runGit(["init", "--quiet", "--initial-branch=main"], fixture.workspace);
  const execution = deferred();
  const registrationStore = new WorkspaceRegistrationStore(
    join(fixture.picoHome, "registrations.json"),
  );
  const runtimeService = new WorkspaceRuntimeService({
    env: { PICO_HOME: fixture.picoHome },
    registrationStore,
    execute: async () => await execution.promise,
  });
  const desktop = new DesktopRuntimeService({
    runtimeService,
    registrationStore,
    env: { PICO_HOME: fixture.picoHome },
  });
  context.after(async () => {
    execution.resolve();
    await desktop.close();
    await rm(fixture.root, { recursive: true, force: true });
  });

  await registrationStore.register(childWorkspace);
  const started = asRun(
    await runtimeService.startForegroundRun({
      workspacePath: fixture.workspace,
      prompt: "keep running",
      idempotencyKey: "deleted-child-active-run",
    }),
  );
  assert.equal(started.status, "running");
  await rm(childWorkspace, { recursive: true });

  await assert.rejects(
    desktop.handle(createRuntimeRequest("workspace.unregister", { workspacePath: childWorkspace })),
    (error: unknown) =>
      error instanceof RuntimeProtocolError &&
      error.code === RUNTIME_ERROR_CODES.CONFLICT &&
      /活动 Run/u.test(error.message),
  );
  execution.resolve();
});

test(
  "Git root and child paths share one Runtime identity and durable event ledger",
  { timeout: 15_000 },
  async (context) => {
    const fixture = await createFixture("git-identity");
    const childWorkspace = join(fixture.workspace, "packages", "app");
    await mkdir(childWorkspace, { recursive: true });
    await runGit(["init", "--quiet", "--initial-branch=main"], fixture.workspace);
    const canonicalWorkspace = await realpath(fixture.workspace);
    const registrationStore = new WorkspaceRegistrationStore(
      join(fixture.picoHome, "registrations.json"),
    );
    const services: WorkspaceRuntimeService[] = [];
    const createService = (): WorkspaceRuntimeService => {
      const service = new WorkspaceRuntimeService({
        env: { PICO_HOME: fixture.picoHome },
        registrationStore,
        execute: async () => ({ shared: true }),
      });
      services.push(service);
      return service;
    };
    const service = createService();
    context.after(async () => {
      await Promise.allSettled(services.map((candidate) => candidate.close()));
      await rm(fixture.root, { recursive: true, force: true });
    });

    const rootRuntime = await service.getWorkspaceRuntime(fixture.workspace);
    const childRuntime = await service.getWorkspaceRuntime(childWorkspace);
    assert.strictEqual(childRuntime, rootRuntime);
    assert.equal(rootRuntime.workspace, canonicalWorkspace);

    const registered = asRecord(
      await service.handle(
        createRuntimeRequest("workspace.register", { workspacePath: childWorkspace }),
      ),
    );
    assert.equal(registered["workspacePath"], canonicalWorkspace);
    assert.deepEqual(await registrationStore.list(), [canonicalWorkspace]);

    const request = {
      workspacePath: fixture.workspace,
      prompt: "shared Git identity",
      idempotencyKey: "git-root-and-child",
    } as const;
    const started = asRun(await service.startForegroundRun(request));
    await rootRuntime.waitForRun(started.runId);
    const replayed = asRun(
      await service.startForegroundRun({ ...request, workspacePath: childWorkspace }),
    );
    assert.equal(replayed.runId, started.runId);

    const rootPage = await service.replayEvents({ workspacePath: fixture.workspace });
    const childPage = await service.replayEvents({ workspacePath: childWorkspace });
    assert.deepEqual(
      childPage.events.map((event) => event.eventId),
      rootPage.events.map((event) => event.eventId),
    );
    assert.ok(rootPage.events.some((event) => event.topic === "run.finished"));
    assert.ok(rootPage.events.every((event) => event.scope.workspacePath === canonicalWorkspace));

    const unregistered = asRecord(
      await service.handle(
        createRuntimeRequest("workspace.unregister", { workspacePath: childWorkspace }),
      ),
    );
    assert.equal(unregistered["workspacePath"], canonicalWorkspace);
    assert.deepEqual(await registrationStore.list(), []);
    const beforeRestart = await service.replayEvents({ workspacePath: childWorkspace });

    await service.close();
    const restarted = createService();
    const afterRestart = await restarted.replayEvents({ workspacePath: childWorkspace });
    assert.deepEqual(
      afterRestart.events.map((event) => event.eventId),
      beforeRestart.events.map((event) => event.eventId),
    );
  },
);

test("Run projection and Runtime event roll back together when event append fails", async (context) => {
  const fixture = await createFixture("atomic-run-event");
  const canonicalWorkspace = await realpath(fixture.workspace);
  const store = new SqliteRuntimeControlStore({
    storageRoot: resolvePicoPaths(canonicalWorkspace, { picoHome: fixture.picoHome }).workspace
      .root,
    now: () => 2_000,
  });
  context.after(async () => {
    store.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  const running = {
    runId: "run-atomic",
    workspacePath: canonicalWorkspace,
    description: "atomic projection",
    status: "running" as const,
    startedAt: 1_000,
    updatedAt: 1_000,
    version: 1,
  };
  store.upsertDaemonRun(running);
  store.appendRuntimeEvent({
    eventId: "duplicate-event",
    topic: "test.seed",
    workspacePath: canonicalWorkspace,
    createdAt: 1_500,
    payload: notificationEnvelope(canonicalWorkspace),
  });

  assert.throws(
    () =>
      store.appendRuntimeEvent(
        {
          eventId: "duplicate-event",
          topic: "run.finished",
          workspacePath: canonicalWorkspace,
          createdAt: 2_000,
          payload: notificationEnvelope(canonicalWorkspace),
        },
        {
          daemonRun: {
            ...running,
            status: "succeeded",
            updatedAt: 2_000,
            finishedAt: 2_000,
            version: 2,
          },
        },
      ),
    /Runtime event ID duplicate-event 已存在/u,
  );

  assert.deepEqual(store.getDaemonRun(canonicalWorkspace, running.runId), running);
  assert.deepEqual(
    store.listRuntimeEvents({ workspacePath: canonicalWorkspace }).map((event) => event.topic),
    ["test.seed"],
  );
});

for (const [label, corruptEnvelope] of [
  ["missing-envelope", undefined],
  ["missing-scope", { resourceVersion: 1, payload: { registered: true } }],
  ["missing-resource-version", { scope: { workspacePath: "replace" }, payload: {} }],
  ["missing-payload", { scope: { workspacePath: "replace" }, resourceVersion: 1 }],
  [
    "extra-envelope-field",
    { scope: { workspacePath: "replace" }, resourceVersion: 1, payload: {}, legacy: true },
  ],
] as const) {
  test(`Runtime replay 对 ${label} 的旧或损坏通知账本 fail-closed`, async () => {
    const fixture = await createFixture(`corrupt-runtime-ledger-${label}`);
    const canonicalWorkspace = await realpath(fixture.workspace);
    const storageRoot = resolvePicoPaths(canonicalWorkspace, {
      picoHome: fixture.picoHome,
    }).workspace.root;
    const seed = new SqliteRuntimeControlStore({ storageRoot });
    seed.appendRuntimeEvent({
      eventId: "corrupt-runtime-notification",
      topic: "workspace.registered",
      workspacePath: canonicalWorkspace,
      payload: {
        scope: { workspacePath: canonicalWorkspace },
        resourceVersion: 1,
        payload: { registered: true },
      },
    });
    seed.close();

    const database = openOperationalDatabaseForBindingRepairSync(storageRoot);
    try {
      const encoded =
        corruptEnvelope === undefined
          ? null
          : JSON.stringify(corruptEnvelope, (_key, value) =>
              value === "replace" ? canonicalWorkspace : value,
            );
      database
        .prepare("UPDATE daemon_events SET payload_json = ? WHERE event_id = ?")
        .run(encoded, "corrupt-runtime-notification");
    } finally {
      database.close();
    }

    const service = new WorkspaceRuntimeService({
      env: { PICO_HOME: fixture.picoHome },
      execute: async () => undefined,
    });
    try {
      await assert.rejects(
        service.replayEvents({ workspacePath: fixture.workspace }),
        (error: unknown) =>
          error instanceof Error &&
          (error as Error & { readonly code?: string }).code ===
            RUNTIME_ERROR_CODES.RESET_REQUIRED &&
          /不符合当前 envelope/u.test(error.message),
      );
    } finally {
      await service.close();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test("Runtime replay 隔离 Cron 内部审计 topic 并推进 cursor", async () => {
  const fixture = await createFixture("cron-audit-replay-isolation");
  const canonicalWorkspace = await realpath(fixture.workspace);
  const storageRoot = resolvePicoPaths(canonicalWorkspace, { picoHome: fixture.picoHome }).workspace
    .root;
  const seed = new SqliteRuntimeControlStore({ storageRoot });
  seed.createCronJob({
    cronJobId: "cron-audit-only",
    workspacePath: canonicalWorkspace,
    name: "internal audit only",
    schedule: "* * * * *",
    timeZone: "UTC",
    prompt: "internal",
    policySnapshot: {
      mode: "full-access",
      backgroundEnabled: true,
      trustedWorkspace: true,
      toolNetworkPolicy: "disabled",
      allowedTools: [],
      hardlineVersion: "test-hardline",
      hookVersion: "test-hooks",
      createdAt: 1,
    },
    credentialRef: credentialRefForProvider({
      providerId: "test",
      protocol: "openai",
      baseURL: "https://example.invalid/v1",
    }),
    modelRouteId: "test/model",
  });
  const highWatermarkEventId = seed.getRuntimeEventHighWatermark(canonicalWorkspace)?.eventId;
  seed.close();

  const service = new WorkspaceRuntimeService({
    env: { PICO_HOME: fixture.picoHome },
    execute: async () => undefined,
  });
  try {
    const replay = await service.replayEvents({ workspacePath: fixture.workspace });
    assert.deepEqual(replay.events, []);
    assert.equal(replay.hasMore, false);
    assert.equal(replay.nextAfterEventId, highWatermarkEventId);
    assert.equal(replay.highWatermarkEventId, highWatermarkEventId);
  } finally {
    await service.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test(
  "run.start idempotency survives restart and rejects a changed request",
  { timeout: 15_000 },
  async (context) => {
    const fixture = await createFixture("idempotency");
    const services: WorkspaceRuntimeService[] = [];
    context.after(async () => {
      await Promise.allSettled(services.map((service) => service.close()));
      await rm(fixture.root, { recursive: true, force: true });
    });
    const executionStarted = deferred();
    let executions = 0;
    const execute = async ({
      context: runContext,
    }: Parameters<ConstructorParameters<typeof WorkspaceRuntimeService>[0]["execute"]>[0]) => {
      executions++;
      executionStarted.resolve();
      await rejectWhenAborted(runContext.signal);
    };
    const service = new WorkspaceRuntimeService({
      env: { PICO_HOME: fixture.picoHome },
      execute,
    });
    services.push(service);
    const request = {
      workspacePath: fixture.workspace,
      prompt: "idempotent prompt",
      sessionId: "session-idempotent",
      execution: { requestedModel: "provider/model", allowedTools: ["read_file"] },
      idempotencyKey: "same-run-start",
    } as const;

    const first = asRun(await service.startForegroundRun(request));
    await executionStarted.promise;
    const replayed = asRun(await service.startForegroundRun(request));
    assert.equal(replayed.runId, first.runId);
    assert.equal(executions, 1);
    await assert.rejects(
      service.startForegroundRun({ ...request, prompt: "changed prompt" }),
      (error: unknown) =>
        error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.CONFLICT,
    );

    await service.close();
    const restarted = new WorkspaceRuntimeService({
      env: { PICO_HOME: fixture.picoHome },
      execute,
    });
    services.push(restarted);
    const afterRestart = asRun(await restarted.startForegroundRun(request));
    assert.equal(afterRestart.runId, first.runId);
    assert.equal(afterRestart.status, "cancelled");
    assert.equal(executions, 1);
  },
);

test(
  "late Session binding is durable and replayable as run.updated",
  { timeout: 15_000 },
  async (context) => {
    const fixture = await createFixture("session-binding");
    const services: WorkspaceRuntimeService[] = [];
    context.after(async () => {
      await Promise.allSettled(services.map((service) => service.close()));
      await rm(fixture.root, { recursive: true, force: true });
    });
    const service = new WorkspaceRuntimeService({
      env: { PICO_HOME: fixture.picoHome },
      execute: async ({ context: runContext }) => {
        runContext.bindSession("session-late");
        return { bound: true };
      },
    });
    services.push(service);

    const started = asRun(
      await service.startForegroundRun({
        workspacePath: fixture.workspace,
        prompt: "bind later",
        idempotencyKey: "late-session-binding",
      }),
    );
    const runtime = await service.getWorkspaceRuntime(fixture.workspace);
    const finished = await runtime.waitForRun(started.runId);
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.sessionId, "session-late");

    const listed = asRunList(
      await service.handle(
        createRuntimeRequest("runs.list", {
          workspacePath: fixture.workspace,
          sessionId: "session-late",
        }),
      ),
    );
    assert.deepEqual(
      listed.runs.map((run) => run.runId),
      [started.runId],
    );

    const page = await service.replayEvents({ workspacePath: fixture.workspace });
    const startedEvent = page.events.find((event) => event.topic === "run.started");
    const bindingEvent = page.events.find((event) => event.topic === "run.updated");
    assert.equal(startedEvent?.scope.sessionId, undefined);
    assert.equal(bindingEvent?.scope.sessionId, "session-late");
    assert.equal(asRecord(asRecord(bindingEvent?.payload)["run"])["sessionId"], "session-late");

    await service.close();
    const restarted = new WorkspaceRuntimeService({
      env: { PICO_HOME: fixture.picoHome },
      execute: async () => undefined,
    });
    services.push(restarted);
    const restored = asRunList(
      await restarted.handle(
        createRuntimeRequest("runs.list", {
          workspacePath: fixture.workspace,
          sessionId: "session-late",
        }),
      ),
    );
    assert.deepEqual(
      restored.runs.map((run) => run.runId),
      [started.runId],
    );
  },
);

test("Workspace Run 控制阶段统一投影为公开 run.updated", async (context) => {
  const fixture = await createFixture("run-control-notification-projection");
  const finish = deferred();
  const service = new WorkspaceRuntimeService({
    env: { PICO_HOME: fixture.picoHome },
    execute: async ({ context: runContext }) => {
      await finish.promise;
      runContext.signal.throwIfAborted();
    },
  });
  context.after(async () => {
    finish.resolve();
    await service.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  const live: { readonly topic: string; readonly status?: unknown }[] = [];
  service.subscribe((event) => {
    const payload = asRecord(event.payload);
    const run = payload["run"] === undefined ? undefined : asRecord(payload["run"]);
    live.push({ topic: event.topic, ...(run ? { status: run["status"] } : {}) });
  });

  const started = asRun(
    await service.startForegroundRun({
      workspacePath: fixture.workspace,
      sessionId: "session-control",
      prompt: "control projection",
      idempotencyKey: "control-projection",
    }),
  );
  const runtime = await service.getWorkspaceRuntime(fixture.workspace);
  runtime.steer(started.runId, "继续");
  runtime.pause(started.runId);
  runtime.resume(started.runId);
  runtime.cancel(started.runId);
  finish.resolve();
  await runtime.waitForRun(started.runId);

  assert.deepEqual(
    live.map((event) => event.topic),
    ["run.started", "run.updated", "run.updated", "run.updated", "run.updated", "run.finished"],
  );
  assert.deepEqual(
    live.map((event) => event.status),
    ["running", "running", "pause_requested", "running", "cancelling", "cancelled"],
  );
  const replay = await service.replayEvents({ workspacePath: fixture.workspace });
  assert.equal(
    replay.events.some((event) =>
      [
        "run.steer_requested",
        "run.pause_requested",
        "run.paused",
        "run.resumed",
        "run.cancel_requested",
      ].includes(event.topic),
    ),
    false,
  );
});

test(
  "interrupted daemon Run recovery publishes one durable run.finished fact",
  { timeout: 15_000 },
  async (context) => {
    const fixture = await createFixture("recovery-event");
    const canonicalWorkspace = await realpath(fixture.workspace);
    // SQLite 纪元:崩溃残留用 SqliteRuntimeControlStore 播种(旧 RuntimeStore
    // 会在同一根上建 legacy .storage/ 目录,触发新纪元 fail-closed 门禁)。
    const seed = new SqliteRuntimeControlStore({
      storageRoot: resolvePicoPaths(canonicalWorkspace, { picoHome: fixture.picoHome }).workspace
        .root,
      now: () => 1_000,
    });
    seed.upsertDaemonRun({
      runId: "run-interrupted",
      workspacePath: canonicalWorkspace,
      sessionId: "session-recovery",
      description: "interrupted",
      status: "running",
      startedAt: 1,
      updatedAt: 1,
      version: 1,
    });
    seed.close();

    const services: WorkspaceRuntimeService[] = [];
    const createService = (): WorkspaceRuntimeService => {
      const service = new WorkspaceRuntimeService({
        env: { PICO_HOME: fixture.picoHome },
        now: () => 1_000,
        execute: async () => undefined,
      });
      services.push(service);
      return service;
    };
    const service = createService();
    context.after(async () => {
      await Promise.allSettled(services.map((candidate) => candidate.close()));
      await rm(fixture.root, { recursive: true, force: true });
    });
    const live: unknown[] = [];
    service.subscribe((event) => live.push(event));

    const firstPage = await service.replayEvents({ workspacePath: fixture.workspace });
    const liveFinished = live.filter((event) => asRecord(event)["topic"] === "run.finished");
    const replayedFinished = firstPage.events.filter((event) => event.topic === "run.finished");
    assert.equal(liveFinished.length, 1);
    assert.equal(replayedFinished.length, 1);
    assert.deepEqual(replayedFinished[0]?.scope, {
      workspacePath: canonicalWorkspace,
      sessionId: "session-recovery",
      runId: "run-interrupted",
    });
    const recoveredRun = asRecord(asRecord(replayedFinished[0]?.payload)["run"]);
    assert.equal(recoveredRun["status"], "failed");
    assert.equal(recoveredRun["version"], 2);
    assert.match(String(recoveredRun["error"]), /重启前 Run 未进入终态/u);
    const recoveryEventId = requiredString(replayedFinished[0]?.eventId, "eventId");

    await service.close();
    const restarted = createService();
    const afterRestart = await restarted.replayEvents({ workspacePath: fixture.workspace });
    const restartedFinished = afterRestart.events.filter((event) => event.topic === "run.finished");
    assert.equal(restartedFinished.length, 1);
    assert.equal(restartedFinished[0]?.eventId, recoveryEventId);
  },
);

test("workspace unregister releases its runtime subscription and cached store", async (context) => {
  const fixture = await createFixture("unregister-release");
  let creates = 0;
  let closes = 0;
  let unsubscribes = 0;
  const service = new WorkspaceRuntimeService({
    env: { PICO_HOME: fixture.picoHome },
    execute: async () => undefined,
    createWorkspaceRuntime: async (workspacePath) => {
      creates++;
      return {
        workspace: workspacePath,
        subscribe: () => () => {
          unsubscribes++;
        },
        close: async () => {
          closes++;
        },
        hasPendingOwnership: () => false,
        waitForOwnershipRelease: async () => undefined,
      } as unknown as WorkspaceTaskRuntime;
    },
  });
  context.after(async () => {
    await service.close();
    await rm(fixture.root, { recursive: true, force: true });
  });

  await service.handle(
    createRuntimeRequest("workspace.register", { workspacePath: fixture.workspace }),
  );
  await service.handle(
    createRuntimeRequest("workspace.unregister", { workspacePath: fixture.workspace }),
  );
  assert.equal(closes, 1);
  assert.equal(unsubscribes, 1);
  const replay = await service.replayEvents({ workspacePath: fixture.workspace });
  assert.deepEqual(
    replay.events.map((event) => event.topic),
    ["workspace.registered", "workspace.unregistered"],
  );

  await service.handle(
    createRuntimeRequest("workspace.register", { workspacePath: fixture.workspace }),
  );
  assert.equal(creates, 2);
});

async function createFixture(label: string): Promise<{
  root: string;
  workspace: string;
  picoHome: string;
}> {
  const root = await mkdtemp(join(tmpdir(), `pico-workspace-${label}-`));
  const workspace = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workspace, { recursive: true });
  await mkdir(picoHome, { recursive: true });
  return { root, workspace, picoHome };
}

function notificationEnvelope(workspacePath: string) {
  return { scope: { workspacePath }, resourceVersion: 1, payload: {} };
}

function asRun(value: unknown): { runId: string; status: string } {
  const record = asRecord(value);
  return {
    runId: requiredString(record["runId"], "runId"),
    status: requiredString(record["status"], "status"),
  };
}

function asRunList(value: unknown): { runs: Array<{ runId: string }> } {
  const record = asRecord(value);
  assert.ok(Array.isArray(record["runs"]));
  return {
    runs: record["runs"].map((run) => {
      const item = asRecord(run);
      return { runId: requiredString(item["runId"], "runId") };
    }),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  return value;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function writeRegistrationFixture(
  path: string,
  workspaces: readonly string[],
): Promise<void> {
  await writeFile(path, `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`);
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function rejectWhenAborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = () => reject(signal.reason ?? new Error("runtime closed"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function runGit(args: readonly string[], cwd: string): Promise<void> {
  return new Promise((resolveRun, reject) => {
    execFile("git", [...args], { cwd, encoding: "utf8" }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      resolveRun();
    });
  });
}

async function initializeGitRepository(cwd: string): Promise<void> {
  await runGit(["init", "--quiet", "--initial-branch=main"], cwd);
  await runGit(
    [
      "-c",
      "user.name=Pico Test",
      "-c",
      "user.email=pico@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "baseline",
    ],
    cwd,
  );
}
