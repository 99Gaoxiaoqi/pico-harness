import { createHookManagementCommands } from "@pico/commands/hook-management-commands";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeIntelligenceManager as HostCodeIntelligenceManager } from "@pico/pico-host/code-intelligence";
import { CodeIntelligenceManager } from "@pico/pico-host/code-intelligence";
import { Session } from "@pico/pico-host/session";
import { createSessionRuntime } from "@pico/pico-host/session-runtime";

test("Code Intelligence 包入口与旧入口共享 class identity", () => {
  assert.equal(HostCodeIntelligenceManager, CodeIntelligenceManager);
});

test("SessionRuntime atomically detaches scratch before asynchronous cleanup", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-session-sandbox-cleanup-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const sessionId = "sandbox-cleanup";
  const scratchRoot = join(picoHome, "sandboxes", sessionId);
  await mkdir(workDir);
  await mkdir(scratchRoot, { recursive: true });
  await writeFile(join(scratchRoot, "old-cache"), "old");
  const session = new Session(sessionId, workDir, { persistence: false, picoHome });
  const runtime = await createSessionRuntime({
    hookCommandFactory: createHookManagementCommands,
    session,
    sessionLease: { session, release: () => undefined },
    hooks: false,
    lspServers: [],
    processSandbox: { scratchRoot, workspaceRoots: [workDir] },
  });
  context.after(async () => {
    await runtime.dispose().catch(() => undefined);
    await session.close();
    await rm(root, { recursive: true, force: true });
  });

  await runtime.dispose();
  await assert.rejects(access(scratchRoot));
  await mkdir(scratchRoot, { recursive: true });
  const freshMarker = join(scratchRoot, "fresh-cache");
  await writeFile(freshMarker, "fresh");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await readFile(freshMarker, "utf8"), "fresh");
});

test("SessionRuntime reaches a terminal released state after owned cleanup fails", async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), "pico-session-runtime-dispose-"));
  const session = new Session("runtime-dispose-retry", workDir, { persistence: false });
  let releases = 0;
  const runtime = await createSessionRuntime({
    hookCommandFactory: createHookManagementCommands,
    session,
    sessionLease: {
      session,
      release: () => {
        releases++;
      },
    },
    hooks: false,
    lspServers: [],
    processSandbox: { profile: "danger-full-access", bypass: true, generation: 1 },
  });
  context.after(async () => {
    await runtime.dispose().catch(() => undefined);
    await session.close();
    await rm(workDir, { recursive: true, force: true });
  });
  const originalClose = runtime.codeIntelligenceManager.close.bind(runtime.codeIntelligenceManager);
  let closes = 0;
  runtime.codeIntelligenceManager.close = async () => {
    closes++;
    if (closes === 1) throw new Error("fixture close failure");
    await originalClose();
  };

  await assert.rejects(runtime.dispose(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors.map(String).join("\n"), /fixture close failure/u);
    return true;
  });
  assert.equal(releases, 1);
  assert.equal(runtime.hookRewakeQueue.enqueue("closed after terminal dispose"), false);
  await assert.rejects(runtime.dispose(), /cleanup failed/u);
  assert.equal(closes, 1);
  assert.equal(releases, 1);
});

test("SessionRuntime code intelligence policy remains disabled until an Agent Run restores it", async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), "pico-session-runtime-code-isolation-"));
  const session = new Session("runtime-code-isolation", workDir, { persistence: false });
  const runtime = await createSessionRuntime({
    hookCommandFactory: createHookManagementCommands,
    session,
    sessionLease: { session, release: () => undefined },
    hooks: false,
    lspEnabled: true,
    lspServers: [],
    processSandbox: { profile: "danger-full-access", bypass: true, generation: 1 },
  });
  context.after(async () => {
    await runtime.dispose();
    await session.close();
    await rm(workDir, { recursive: true, force: true });
  });
  const manager = runtime.codeIntelligenceManager;
  const originalClose = manager.close.bind(manager);
  const originalStart = manager.start.bind(manager);
  let closes = 0;
  let starts = 0;
  manager.close = async () => {
    closes++;
    await originalClose();
  };
  manager.start = async () => {
    starts++;
    return await originalStart();
  };

  await runtime.setCodeIntelligenceEnabled(false);
  await runtime.setCodeIntelligenceEnabled(false);
  assert.equal(closes, 1);
  assert.equal(starts, 1);
  assert.match(runtime.codeIntelligenceManager.status().reason, /运行时策略禁用/u);
  assert.equal(runtime.codeIntelligence.backend, "repo-map");
  await runtime.setCodeIntelligenceEnabled(true);
  await runtime.setCodeIntelligenceEnabled(true);
  assert.equal(closes, 2);
  assert.equal(starts, 2);
  assert.equal(runtime.codeIntelligence.backend, "repo-map");
});

test("managed boundary keeps code intelligence in the current read-only worker", async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), "pico-session-managed-lsp-"));
  const session = new Session("runtime-managed-lsp", workDir, { persistence: false });
  const runtime = await createSessionRuntime({
    session,
    sessionLease: { session, release: () => undefined },
    hooks: false,
    lspEnabled: true,
    lspServers: [],
    processSandbox: { profile: "workspace-write", bypass: false, generation: 1 },
  });
  context.after(async () => {
    await runtime.dispose();
    await session.close();
    await rm(workDir, { recursive: true, force: true });
  });
  assert.equal(runtime.codeIntelligenceManager.canRunManagedReads(1), true);
  assert.match(runtime.codeIntelligenceManager.status().reason, /Repo Map/u);
  await runtime.setCodeIntelligenceEnabled(true);
  assert.equal(runtime.codeIntelligenceManager.canRunManagedReads(1), true);
  await runtime.refreshProcessSandbox({
    profile: "danger-full-access",
    bypass: true,
    generation: 2,
  });
  await runtime.setCodeIntelligenceEnabled(true);
  assert.doesNotMatch(runtime.codeIntelligenceManager.status().reason, /运行时策略禁用/u);
  await runtime.refreshProcessSandbox({ profile: "workspace-write", bypass: false, generation: 3 });
  assert.equal(runtime.codeIntelligenceManager.canRunManagedReads(1), false);
  assert.equal(runtime.codeIntelligenceManager.canRunManagedReads(3), true);
});

test("disabled LSP policy skips configured process discovery and spawn", async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), "pico-disabled-lsp-"));
  const spawnedMarker = join(workDir, "lsp-spawned");
  context.after(() => rm(workDir, { recursive: true, force: true }));
  const manager = new CodeIntelligenceManager({
    rootDir: workDir,
    lspEnabled: false,
    lspServers: [
      {
        id: "must-not-spawn",
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(spawnedMarker)}, "spawned")`,
        ],
        startupTimeoutMs: 100,
      },
    ],
  });
  context.after(() => manager.close());

  const status = await manager.start();
  assert.equal(status.backend, "repo-map");
  assert.match(status.reason, /运行时策略禁用/u);
  assert.equal(manager.lspClient(), undefined);
  await assert.rejects(access(spawnedMarker));
});

test("persisted Plan collaboration disables LSP before SessionRuntime startup", async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), "pico-persisted-plan-lsp-"));
  const spawnedMarker = join(workDir, "lsp-spawned");
  const session = new Session("persisted-plan-lsp", workDir, { persistence: false });
  session.updateRuntimeState({
    settings: {
      provider: "openai",
      model: "test",
      modelRouteId: "test/test",
      collaborationMode: "plan",
      permissionMode: "auto",
      orchestrationMode: "default",
      thinkingEffort: "medium",
      thinkingEffortExplicit: false,
      additionalDirectories: [],
    },
  });
  const runtime = await createSessionRuntime({
    hookCommandFactory: createHookManagementCommands,
    session,
    sessionLease: { session, release: () => undefined },
    hooks: false,
    lspServers: [
      {
        id: "must-not-spawn",
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(spawnedMarker)}, "spawned")`,
        ],
        startupTimeoutMs: 100,
      },
    ],
  });
  context.after(async () => {
    await runtime.dispose();
    await session.close();
    await rm(workDir, { recursive: true, force: true });
  });

  assert.match(runtime.codeIntelligenceManager.status().reason, /运行时策略禁用/u);
  await assert.rejects(access(spawnedMarker));
  await runtime.setCodeIntelligenceEnabled(true);
  // Persisted Plan/managed boundary never starts an LSP, even if a caller requests it.
  await assert.rejects(access(spawnedMarker));
  assert.match(runtime.codeIntelligenceManager.status().reason, /运行时策略禁用/u);
});
