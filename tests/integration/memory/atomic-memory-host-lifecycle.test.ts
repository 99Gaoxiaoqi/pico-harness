import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProductionRuntimeServices } from "@pico/pico-host/production-host";
import { globalSessionManager } from "@pico/pico-host/session";
import {
  AgentRuntime,
  type RunAgentCliOptions,
  type RunAgentCliDependencies,
} from "@pico/pico-host/agent-runtime";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { memorySessionKey } from "@pico/core/atomic-memory-runtime-contracts";
import { writeDesktopModelRouting } from "../../fixtures/desktop-model-routing.js";
import {
  createManagedExecutionBoundary,
  createWorkspaceWritePermissionProfile,
} from "@pico/core/permission-profile";

test(
  "production shutdown waits for background memory and disposal after the foreground completes",
  { timeout: 20_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const root = await mkdtemp(join(tmpdir(), "pico-memory-host-"));
    const picoHome = join(root, "home");
    await mkdir(join(root, "workspace"));
    const workspacePath = await realpath(join(root, "workspace"));
    await writeDesktopModelRouting(picoHome);
    const trustStore = new WorkspaceTrustStore({ userStateDirectory: picoHome });
    await trustStore.trust(workspacePath);
    const entered = Promise.withResolvers<void>();
    const modelRelease = Promise.withResolvers<void>();
    const disposing = Promise.withResolvers<void>();
    const disposeRelease = Promise.withResolvers<void>();
    let residencies = 0;
    let acquisitions = 0;
    let modelCalls = 0;
    const services = createProductionRuntimeServices({
      env: { PICO_HOME: picoHome, PICO_TEST_TOKEN: "test-token" },
      trustStore,
      acquireMemoryResidency: () => {
        acquisitions++;
        residencies++;
        return {
          release: () => {
            residencies--;
          },
        };
      },
      agentRuntime: new (class extends AgentRuntime {
        override execute(options: RunAgentCliOptions, dependencies: RunAgentCliDependencies) {
          let calls = 0;
          return super.execute(options, {
            ...dependencies,
            executionLearningWorkerOptions: { idleMs: 60_000, pollMs: 60_000 },
            provider: {
              async generate() {
                return calls++ === 0
                  ? {
                      role: "assistant" as const,
                      content: "",
                      toolCalls: [{ id: "extract", name: "memory_extract", arguments: "{}" }],
                    }
                  : { role: "assistant" as const, content: "收到。" };
              },
            },
            atomicMemoryModelFactory: async () => ({
              model: {
                async call() {
                  modelCalls++;
                  entered.resolve();
                  await modelRelease.promise;
                  return JSON.stringify({
                    status: "complete",
                    coverageStatus: "processed",
                    requestedStatus: "resolved",
                    requestedItems: [],
                    incidentalItems: [],
                  });
                },
              },
              async dispose() {
                disposing.resolve();
                await disposeRelease.promise;
              },
            }),
          });
        }
      })(),
    });
    t.after(async () => {
      modelRelease.resolve();
      disposeRelease.resolve();
      await services.desktopService.close();
      await globalSessionManager.clearAndDrain();
      await rm(root, { recursive: true, force: true });
    });
    assert.deepEqual(
      await services.registrationStore.list(),
      [],
      "empty startup discovery must not acquire a memory residency",
    );
    const sessionId = "memory-host-shutdown";
    const lease = await globalSessionManager.getOrCreatePinned(sessionId, workspacePath, {
      picoHome,
      persistence: true,
      runtimePort: createEngineRuntimePort(),
    });
    lease.session.updateRuntimeState({
      settings: {
        provider: "openai",
        model: "coder",
        modelRouteId: "test/coder",
        orchestrationMode: "default",
        collaborationMode: "agent",
        permissionMode: "ask",
        thinkingEffort: "medium",
        thinkingEffortExplicit: false,
        additionalDirectories: [],
      },
      boundary: createManagedExecutionBoundary(createWorkspaceWritePermissionProfile()),
    });
    lease.release();
    const runtime = await services.service.getWorkspaceRuntime(workspacePath);
    const started = (await services.service.startForegroundRun({
      workspacePath,
      sessionId,
      prompt: "我喜欢简洁的中文回答。",
      execution: { allowedTools: ["memory_extract"] },
    })) as { runId: string };
    const result = await runtime.waitForRun(started.runId);
    assert.equal(result.status, "succeeded", result.error);
    t.mock.timers.tick(30_000);
    await entered.promise;
    assert.equal(residencies, 1);
    let closed = false;
    const closing = services.desktopService.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "host must wait for memory model");
    modelRelease.resolve();
    await disposing.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "host must also wait for model disposal");
    assert.equal(residencies, 1);
    disposeRelease.resolve();
    await closing;
    assert.equal(residencies, 0);
    assert.equal(acquisitions, 2);
    assert.equal(modelCalls, 1);
    const store = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
    try {
      const key = memorySessionKey(
        resolvePicoPaths(workspacePath, { picoHome }).workspace.id,
        sessionId,
      );
      assert.equal(
        await store.readExtractionCursor(key),
        undefined,
        "shutdown leaves coverage retryable",
      );
      assert.equal(
        await store.readPendingExtractionFailure(key),
        undefined,
        "shutdown is not an extraction failure",
      );
    } finally {
      store.close();
    }
  },
);
