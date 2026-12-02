import { createHookManagementCommands } from "@pico/commands/hook-management-commands";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AtomicMemoryLifecycle } from "@pico/runtime";
import { DesktopAtomicMemoryService } from "@pico/pico-host/desktop-atomic-memory-service";
import { globalSessionManager } from "@pico/pico-host/session";
import {
  forgetSessionSettings,
  getOrCreateSessionSettings,
} from "@pico/pico-host/config/session-settings";
import {
  memorySessionKey,
  type MemoryExtractionModel,
} from "@pico/core/atomic-memory-runtime-contracts";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import type { LLMProvider } from "@pico/core";
import { executeAgentRuntime } from "@pico/pico-host/agent-runtime";
import { sessionMemoryLane } from "@pico/runtime/atomic-memory/session-lane";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import { createSessionRuntime } from "@pico/pico-host/session-runtime";
import type { Message } from "@pico/core";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { closeAllOperationalDatabasesForTest } from "@pico/storage";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { initializeRuntimeEventOwner } from "../helpers/runtime-event-owner.js";

class DrainableMemoryLifecycle extends AtomicMemoryLifecycle {
  private readonly pending = new Set<Promise<unknown>>();

  override run<Value>(
    trigger: "remember" | "extract" | "compaction",
    operation: () => Promise<Value>,
    unavailable: () => Value,
  ): Promise<Value> {
    const task = super.run(trigger, operation, unavailable);
    this.pending.add(task);
    void task.then(
      () => this.pending.delete(task),
      () => this.pending.delete(task),
    );
    return task;
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}

/** Windows: release SQLite owners before retrying temporary directory cleanup. */
async function rmRetry(target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      if (attempt === 0) {
        // 文件纪元的测试可以不关句柄直接 rm;SQLite 纪元先强制放掉本进程
        // 全部 pico.sqlite owner(事后各 close() 钩子对已释放 lease 静默空转)。
        closeAllOperationalDatabasesForTest();
      }
      if (attempt >= 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

test("foreground Runtime injects atomic recall ephemerally and respects disabled and untrusted gates", async (context) => {
  const fixture = await createFixture("runtime", context);
  context.after(() => rmRetry(fixture.root));
  const trustStore = await trustFixture(fixture);
  const service = new DesktopAtomicMemoryService({ picoHome: fixture.picoHome, publish: () => {} });
  await service.create(fixture.workspace, "Use npm run verify-memory with hidden-recall-policy");
  await service.create(fixture.workspace, "Deploy with kubectl");
  const captured: Message[][] = [];
  let extractionCalls = 0;
  const provider: LLMProvider = {
    modelName: "memory-fixture",
    async generate(messages, tools) {
      captured.push(structuredClone(messages));
      if (tools?.some((tool) => tool.name === "memory_extract") && !messages.at(-1)?.toolCallId) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "memory-runtime-trigger", name: "memory_extract", arguments: "{}" }],
        };
      }
      return { role: "assistant", content: "done" };
    },
  };
  const sessionId = "memory-runtime-session";
  const result = await executeAgentRuntime(
    {
      prompt:
        "Please use npm run verify-memory. Please remember that this is a durable project convention.",
      dir: fixture.workspace,
      sessionSelection: { mode: "new", sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_extract"],
    },
    {
      provider,
      picoHome: fixture.picoHome,
      memoryTrustStore: trustStore,
      atomicMemoryLifecycle: fixture.lifecycle,
      atomicMemoryModelFactory: async () => ({
        model: createAtomicModel(fixture, sessionId, false, () => {
          extractionCalls++;
        }),
      }),
    },
  );
  assert.equal(result.finalMessage, "done");
  await waitForAtomicCursor(fixture, sessionId);
  assert.equal(extractionCalls, 1);
  const firstRequest = captured[0] ?? [];
  const currentUser = firstRequest.findLast(
    (message) =>
      message.role === "user" &&
      !message.toolCallId &&
      message.providerData?.["picoHiddenFromTranscript"] !== true,
  );
  assert.doesNotMatch(firstRequest[0]?.content ?? "", /hidden-recall-policy/u);
  assert.match(currentUser?.content ?? "", /hidden-recall-policy/u);
  assert.doesNotMatch(currentUser?.content ?? "", /Deploy with kubectl/u);
  assert.equal(JSON.stringify(result.messages).includes("hidden-recall-policy"), false);
  const paths = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome });
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const transcript = await events.readSession(sessionId);
  events.close();
  assert.equal(
    JSON.stringify(transcript).includes("hidden-recall-policy"),
    false,
    "recall must never become transcript or checkpoint evidence",
  );
  const initial = (await service.getSettings(fixture.workspace)).settings;
  await service.updateSettings(fixture.workspace, {
    workspacePath: fixture.workspace,
    expectedVersion: initial.version,
    idempotencyKey: "off",
    enabled: false,
  });
  let disabledFactoryCalls = 0;
  const disabledModel = async () => {
    disabledFactoryCalls++;
    throw new Error("disabled/untrusted runs must not acquire a memory model");
  };
  for (const scenario of ["disabled", "untrusted"]) {
    if (scenario === "untrusted") {
      const settings = (await service.getSettings(fixture.workspace)).settings;
      await service.updateSettings(fixture.workspace, {
        workspacePath: fixture.workspace,
        expectedVersion: settings.version,
        idempotencyKey: "on",
        enabled: true,
      });
      await trustStore.setTrusted(await trustStore.canonicalize(fixture.workspace), false);
    }
    captured.length = 0;
    await executeAgentRuntime(
      {
        prompt: "verify-memory",
        dir: fixture.workspace,
        sessionSelection: { mode: "new", sessionId: `memory-runtime-${scenario}` },
        provider: "openai",
        modelRouteId: "test/test",
      },
      {
        provider,
        picoHome: fixture.picoHome,
        memoryTrustStore: trustStore,
        atomicMemoryLifecycle: fixture.lifecycle,
        atomicMemoryModelFactory: disabledModel,
      },
    );
    await drainAutomaticMemory(fixture, `memory-runtime-${scenario}`);
    assert.equal(JSON.stringify(captured).includes("hidden-recall-policy"), false);
    assert.equal(extractionCalls, 1);
    assert.equal(disabledFactoryCalls, 0);
  }
  service.close();
});

test("memory_remember persists requested memory before the next model step and before terminal", async (context) => {
  const fixture = await createFixture("remember-synchronous", context);
  context.after(() => rmRetry(fixture.root));
  const sessionId = "memory-remember-synchronous";
  const trustStore = await trustFixture(fixture);
  const paths = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome });
  let calls = 0;
  const result = await executeAgentRuntime(
    {
      prompt: "请记住：本项目固定运行 npm run post-terminal-memory。",
      dir: fixture.workspace,
      sessionSelection: { mode: "new", sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_remember"],
    },
    {
      picoHome: fixture.picoHome,
      memoryTrustStore: trustStore,
      atomicMemoryLifecycle: fixture.lifecycle,
      atomicMemoryModelFactory: async () => ({
        model: createAtomicModel(fixture, sessionId, true),
      }),
      provider: {
        async generate(messages) {
          if (calls++ === 0)
            return {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "remember-call", name: "memory_remember", arguments: "{}" }],
            };
          const store = new SqliteMemoryItemStore(join(fixture.picoHome, "memory.sqlite"));
          const items = await store.listItems({ workspaceKey: paths.workspace.id });
          store.close();
          assert.equal(items.length, 1);
          assert.match(
            messages.find((message) => message.toolCallId === "remember-call")?.content ?? "",
            /remembered/,
          );
          const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
          const entries = await events.readSession(sessionId);
          events.close();
          assert.equal(
            entries.some((event) => event.kind === "run.terminal"),
            false,
          );
          return { role: "assistant", content: "done" };
        },
      },
    },
  );
  assert.equal(result.finalMessage, "done");
});

test("the second turn in one Session respects denied tool admission before an eligible extraction", async (context) => {
  const fixture = await createFixture("multi-turn-signal-gate", context);
  const workspace = await realpath(fixture.workspace);
  const trustStore = await trustFixture(fixture);
  const sessionId = "memory-multi-turn-signal-gate";
  const sessionLease = await globalSessionManager.getOrCreatePinned(sessionId, workspace, {
    persistence: true,
    picoHome: fixture.picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  const session = sessionLease.session;
  getOrCreateSessionSettings(
    {
      sessionId,
      cwd: workspace,
      picoHome: fixture.picoHome,
      provider: "openai",
      model: "test",
      modelRouteId: "test/test",
      collaborationMode: "agent",
      permissionMode: "ask",
    },
    { persistence: session },
  );
  const runtimeState = await createSessionRuntime({
    hookCommandFactory: createHookManagementCommands,
    session,
    sessionLease,
    hooks: false,
    lspServers: [],
  });
  context.after(async () => {
    await runtimeState.dispose();
    forgetSessionSettings(sessionId, workspace, fixture.picoHome);
    const released = globalSessionManager.delete(sessionId, workspace, {
      picoHome: fixture.picoHome,
    });
    await released?.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  const provider: LLMProvider = {
    async generate(messages, tools) {
      if (
        tools?.some((tool) => tool.name === "memory_extract") === true &&
        messages.at(-1)?.toolCallId === undefined
      ) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "memory-multi-turn-trigger", name: "memory_extract", arguments: "{}" }],
        };
      }
      return { role: "assistant", content: "done" };
    },
  };
  const executeDesktopTurn = async (prompt: string, eventId: string) => {
    await session.commitMessageOnce(eventId, {
      role: "user",
      content: prompt,
      providerData: {
        picoKind: "desktop_user_input",
        picoDesktopInputId: eventId,
        displayText: prompt,
      },
    });
    await executeAgentRuntime(
      {
        prompt,
        dir: workspace,
        sessionSelection: { mode: "resume", sessionId },
        provider: "openai",
        modelRouteId: "test/test",
        allowedTools: prompt.includes("请记住") ? ["memory_extract"] : [],
      },
      {
        provider,
        picoHome: fixture.picoHome,
        memoryTrustStore: trustStore,
        atomicMemoryLifecycle: fixture.lifecycle,
        atomicMemoryModelFactory: async () => ({
          model: createAtomicModel(fixture, sessionId, false),
        }),
        runtimeState,
        resumeExistingSession: true,
      },
    );
    await drainAutomaticMemory(fixture, sessionId);
  };

  await executeDesktopTurn("What is 2 + 2?", "desktop-user-ordinary");
  await waitForImmediate();
  let atomic = new SqliteMemoryItemStore(join(fixture.picoHome, "memory.sqlite"));
  assert.equal(
    await atomic.readExtractionCursor(
      memorySessionKey(
        resolvePicoPaths(workspace, { picoHome: fixture.picoHome }).workspace.id,
        sessionId,
      ),
    ),
    undefined,
  );
  atomic.close();

  await executeDesktopTurn(
    "请记住：这个项目固定使用 npm run multi-turn-memory 。",
    "desktop-user-stable",
  );
  await waitForImmediate();
  await waitForAtomicCursor(fixture, sessionId);
  atomic = new SqliteMemoryItemStore(join(fixture.picoHome, "memory.sqlite"));
  const items = await atomic.listItems({
    workspaceKey: resolvePicoPaths(workspace, { picoHome: fixture.picoHome }).workspace.id,
  });
  assert.equal(items.length, 1);
  assert.match(items[0]?.item.content ?? "", /multi-turn-memory/);
  assert.ok(items[0]?.sources.some((source) => source.sessionId.includes(sessionId)));
  atomic.close();
});

test("ordinary startup extracts its own completion without replaying unmarked historical Sessions", async (context) => {
  let startupModelCalls = 0;
  const fixture = await createFixture("terminal-job-gap-recovery", context);
  context.after(async () => {
    // executeAgentRuntime(mode:new) 会把会话留在 globalSessionManager;其
    // SqliteRuntimeEventStore 持有 pico.sqlite 句柄,清理前先删除并关闭。
    const leftover = globalSessionManager.delete("memory-gap-restart-trigger", fixture.workspace, {
      picoHome: fixture.picoHome,
    });
    await leftover?.close();
    await rmRetry(fixture.root);
  });
  const trustStore = await trustFixture(fixture);
  const paths = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome });
  const runtimeStore = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const sessionId = "memory-terminal-job-gap";
  const runId = "run-before-crash";
  const at = "2026-07-22T00:00:00.000Z";
  const { ownerFence } = await initializeRuntimeEventOwner(runtimeStore, {
    sessionId,
    workDir: fixture.workspace,
  });
  await runtimeStore.appendBatch(
    [
      {
        schemaVersion: 2,
        eventId: "started-before-crash",
        sessionId,
        invocationId: "invocation-before-crash",
        runId,
        turnId: "turn-before-crash",
        at,
        partial: false,
        visibility: "internal",
        kind: "run.started",
        data: { workDir: fixture.workspace, agentSwarmAuthorization: "none" },
      },
      {
        schemaVersion: 2,
        eventId: "user-before-crash",
        sessionId,
        invocationId: "invocation-before-crash",
        runId,
        turnId: "turn-before-crash",
        at,
        partial: false,
        visibility: "model",
        kind: "message.committed",
        data: {
          message: {
            role: "user",
            content: "请记住：这个项目固定使用 npm run recovered-gap 。",
          },
        },
      },
      {
        schemaVersion: 2,
        eventId: "assistant-before-crash",
        sessionId,
        invocationId: "invocation-before-crash",
        runId,
        turnId: "turn-before-crash",
        at,
        partial: false,
        visibility: "model",
        kind: "message.committed",
        data: { message: { role: "assistant", content: "foreground complete" } },
      },
      {
        schemaVersion: 2,
        eventId: "terminal-before-crash",
        sessionId,
        invocationId: "invocation-before-crash",
        runId,
        turnId: "turn-before-crash",
        at,
        partial: false,
        visibility: "internal",
        kind: "run.terminal",
        data: { status: "completed" },
      },
    ],
    { ownerFence },
  );
  runtimeStore.close();

  const result = await executeAgentRuntime(
    {
      prompt: "What is 2 + 2?",
      dir: fixture.workspace,
      sessionSelection: { mode: "new", sessionId: "memory-gap-restart-trigger" },
      provider: "openai",
      modelRouteId: "test/test",
    },
    {
      provider: {
        async generate() {
          return { role: "assistant", content: "4" };
        },
      },
      picoHome: fixture.picoHome,
      memoryTrustStore: trustStore,
      atomicMemoryLifecycle: fixture.lifecycle,
      atomicMemoryModelFactory: async () => {
        startupModelCalls++;
        return {
          model: {
            async call() {
              return JSON.stringify({
                status: "complete",
                coverageStatus: "processed",
                requestedStatus: "not_applicable",
                requestedItems: [],
                incidentalItems: [],
              });
            },
          },
        };
      },
    },
  );
  assert.equal(result.finalMessage, "4");

  await drainAutomaticMemory(fixture, "memory-gap-restart-trigger");
  const atomic = new SqliteMemoryItemStore(join(fixture.picoHome, "memory.sqlite"));
  assert.equal((await atomic.listItems({ workspaceKey: paths.workspace.id })).length, 0);
  assert.equal(
    await atomic.readExtractionCursor(memorySessionKey(paths.workspace.id, sessionId)),
    undefined,
    "another Session's legacy terminal is not scheduled",
  );
  atomic.close();
  assert.equal(startupModelCalls, 1);
});

test("ordinary startup processes its new completion without repeating another Session's extracted range", async (context) => {
  let startupModelCalls = 0;
  const fixture = await createFixture("obsolete-debounce", context);
  context.after(() => rmRetry(fixture.root));
  const trustStore = await trustFixture(fixture);
  const sessionId = "memory-obsolete-debounce";
  let foregroundCalls = 0,
    extractionCalls = 0;
  await executeAgentRuntime(
    {
      prompt: "请记住：本项目使用 npm run cache-recovery。",
      dir: fixture.workspace,
      sessionSelection: { mode: "new", sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_extract"],
    },
    {
      picoHome: fixture.picoHome,
      memoryTrustStore: trustStore,
      atomicMemoryLifecycle: fixture.lifecycle,
      atomicMemoryModelFactory: async () => ({
        model: createAtomicModel(fixture, sessionId, false, () => {
          extractionCalls++;
        }),
      }),
      provider: {
        async generate() {
          if (foregroundCalls++ === 0)
            return {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "extract", name: "memory_extract", arguments: "{}" }],
            };
          return { role: "assistant", content: "done" };
        },
      },
    },
  );
  await waitForAtomicCursor(fixture, sessionId);
  assert.equal(extractionCalls, 1);
  await executeAgentRuntime(
    {
      prompt: "What is 3 + 3?",
      dir: fixture.workspace,
      sessionSelection: { mode: "new", sessionId: "ordinary-after-extract" },
      provider: "openai",
      modelRouteId: "test/test",
    },
    {
      picoHome: fixture.picoHome,
      memoryTrustStore: trustStore,
      atomicMemoryLifecycle: fixture.lifecycle,
      provider: {
        async generate() {
          return { role: "assistant", content: "6" };
        },
      },
      atomicMemoryModelFactory: async () => {
        startupModelCalls++;
        return {
          model: {
            async call() {
              return JSON.stringify({
                status: "complete",
                coverageStatus: "processed",
                requestedStatus: "not_applicable",
                requestedItems: [],
                incidentalItems: [],
              });
            },
          },
        };
      },
    },
  );
  await drainAutomaticMemory(fixture, "ordinary-after-extract");
  assert.equal(extractionCalls, 1);
  assert.equal(startupModelCalls, 1);
});

test("manifest pages keep a fixed upper bound and DESC keyset across concurrent mutations", async (context) => {
  const fixture = await createFixture("manifest-keyset", context);
  context.after(() => rmRetry(fixture.root));
  const paths = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome });
  const store = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const originalIds = Array.from(
    { length: 30 },
    (_, index) => `keyset-${String(index).padStart(2, "0")}`,
  );
  for (const [index, sessionId] of originalIds.entries()) {
    await store.initializeSession({
      sessionId,
      workDir: fixture.workspace,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    });
  }
  const upperBound = await store.getSessionManifestScanUpperBound();
  assert.ok(upperBound);
  const first = await store.listSessionManifestsPage({ upperBound, limit: 10 });
  assert.equal(first.length, 10);
  await store.deleteSession(first[0]!.sessionId);
  await store.initializeSession({
    sessionId: "keyset-newer-than-upper-bound",
    workDir: fixture.workspace,
    now: () => new Date("2026-01-02T00:00:00.000Z"),
  });

  const scanned = [...first];
  let before = {
    createdAt: first.at(-1)!.createdAt,
    sessionId: first.at(-1)!.sessionId,
  };
  while (true) {
    const page = await store.listSessionManifestsPage({ upperBound, before, limit: 10 });
    if (page.length === 0) break;
    scanned.push(...page);
    const last = page.at(-1)!;
    before = { createdAt: last.createdAt, sessionId: last.sessionId };
  }
  store.close();
  assert.deepEqual(new Set(scanned.map((manifest) => manifest.sessionId)), new Set(originalIds));
  assert.equal(
    scanned.some((manifest) => manifest.sessionId === "keyset-newer-than-upper-bound"),
    false,
  );
});

test.after(async () => {
  // mode:new Sessions stay process-owned after each foreground Run. Drain the suite's
  // shared manager so OwnerLease heartbeats and SQLite handles cannot survive this file.
  await globalSessionManager.clearAndDrain();
  closeAllOperationalDatabasesForTest();
});

async function createFixture(name: string, context: TestContext) {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const lifecycle = new DrainableMemoryLifecycle();
  context.after(async () => {
    await lifecycle.close();
    context.mock.timers.reset();
  });
  const root = await mkdtemp(join(tmpdir(), `pico-memory-runtime-${name}-`));
  const workspace = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workspace, { recursive: true });
  return {
    root,
    workspace,
    picoHome,
    lifecycle,
    advanceIdle: () => context.mock.timers.tick(30_000),
  };
}

async function trustFixture(fixture: { workspace: string; picoHome: string }) {
  const store = new WorkspaceTrustStore({ userStateDirectory: fixture.picoHome });
  await store.trust(await store.canonicalize(fixture.workspace));
  return store;
}

function createAtomicModel(
  fixture: { workspace: string; picoHome: string },
  sessionId: string,
  requested: boolean,
  onProposal: () => void = () => {},
): MemoryExtractionModel {
  return {
    async call(request) {
      const paths = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome });
      const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
      const entries = await events.readSession(sessionId);
      events.close();
      const user = entries.findLast(
        (event) =>
          event.kind === "message.committed" &&
          event.data.message.role === "user" &&
          !event.data.message.toolCallId,
      );
      assert.ok(user?.kind === "message.committed");
      const content = user.data.message.content;
      const item = {
        content,
        kind: "context",
        statementType: "fact",
        temporalType: "undated",
        scope: "workspace",
        eventStartedAt: null,
        eventEndedAt: null,
        keys: [{ key: "memory", type: "concept" }],
      };
      if (request.stage === "canonicalize")
        return JSON.stringify({
          results: [{ candidateId: "candidate_0", status: "accepted", item }],
        });
      onProposal();
      const proposed = {
        ...item,
        evidence: [{ sourceRef: `event:${user.eventId}`, quote: content }],
      };
      return JSON.stringify({
        status: "complete",
        coverageStatus: "processed",
        requestedStatus: requested ? "resolved" : "not_applicable",
        requestedItems: requested ? [proposed] : [],
        incidentalItems: requested ? [] : [proposed],
      });
    },
  };
}

async function waitForAtomicCursor(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  sessionId: string,
): Promise<void> {
  await drainAutomaticMemory(fixture, sessionId);
  const key = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome }).workspace.id;
  for (let attempt = 0; attempt < 300; attempt++) {
    await waitForImmediate();
    const store = new SqliteMemoryItemStore(join(fixture.picoHome, "memory.sqlite"));
    const cursor = await store.readExtractionCursor(memorySessionKey(key, sessionId));
    store.close();
    if (cursor && cursor.processedOrdinal > 0) return;
  }
  assert.fail(`atomic extraction did not settle for ${sessionId}`);
}

async function drainAutomaticMemory(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  sessionId: string,
): Promise<void> {
  fixture.advanceIdle();
  await fixture.lifecycle.drain();
  const workspaceKey = resolvePicoPaths(fixture.workspace, { picoHome: fixture.picoHome }).workspace
    .id;
  await sessionMemoryLane.run(
    `${fixture.picoHome}:${memorySessionKey(workspaceKey, sessionId)}`,
    "background",
    async () => undefined,
  );
}

function waitForImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
