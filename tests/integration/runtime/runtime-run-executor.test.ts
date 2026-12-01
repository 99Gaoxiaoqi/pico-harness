import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelCommunicationError } from "@pico/core";
import type { AgentEngine } from "@pico/pico-host/agent-engine";
import { Session } from "@pico/pico-host/session";
import type { HookOutput } from "@pico/pico-host/hooks/hook-types";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import type { RuntimeLifecycleEvent, RuntimeRunOptions } from "@pico/runtime/runtime-contract";
import {
  RuntimeRunExecutor,
  emitRuntimeLifecycleEvent,
} from "@pico/pico-host/product-runtime-run-executor";
import { RuntimeRun } from "@pico/pico-host/product-runtime-run";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";
import type { PhysicalAttemptRecord } from "@pico/storage/runtime-control-types";
import type { SessionRuntime } from "@pico/pico-host/session-runtime";

test("RuntimeRunExecutor executes one assembled turn without owning its resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-runtime-run-executor-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const session = new Session("runtime-run-executor", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  const ledger = new SqliteRuntimeControlStore({ storageRoot: session.runtimeStorageRoot });
  try {
    await session.recover();
    const hookEvents: string[] = [];
    const runtimeState = {
      dispatchHook: async (event: string): Promise<HookOutput> => {
        hookEvents.push(event);
        return { decision: "allow" };
      },
    } as unknown as SessionRuntime;
    const engine = {
      run: async (target: Session) => {
        const attempt: PhysicalAttemptRecord = {
          physicalAttemptId: "executor-physical",
          revision: 0,
          attempt: 0,
          provider: "openai",
          model: "test",
          startedAt: new Date().toISOString(),
          status: "prepared",
          usageBasis: "missing",
          accountingVersion: 1,
          accountingSource: "physical",
          providerCallId: "executor-call",
          logicalCallId: "executor-logical",
          ownerId: ledger.beginPhysicalAttemptOwner(),
          sessionId: target.id,
          purpose: "main",
          retryAttempt: 0,
          costStatus: "unknown",
          pricingVersion: "test-v1",
        };
        ledger.recordPhysicalAttempt(attempt);
        ledger.recordPhysicalAttempt({
          ...attempt,
          revision: 1,
          status: "succeeded",
          usageBasis: "reported",
          usage: { promptTokens: 12, completionTokens: 4 },
          costCNY: 0.02,
          costStatus: "estimated",
        });
        await target.commitMessages({ role: "assistant", content: "answer" });
        return target.getHistory();
      },
    } as unknown as AgentEngine;
    const lifecycle: string[] = [];
    const runtimeOptions: RuntimeRunOptions = {};
    const lifecycleEvents: RuntimeLifecycleEvent[] = [];
    const result = await new RuntimeRunExecutor({
      session,
      runtimeState,
      engine,
      sessionSelection: { mode: "new", sessionId: session.id },
      workDir,
      picoHome,
      prompt: "hello",
      resumeExistingSession: false,
      agentSwarmAuthorization: "none",
      traceEnabled: false,
      options: runtimeOptions,
      onEvent: (event) => {
        lifecycleEvents.push(event);
        lifecycle.push(event.type);
      },
    }).execute();

    assert.equal(result.finalMessage, "answer");
    assert.equal(
      session.totalPromptTokens,
      0,
      "legacy in-memory counter did not receive the physical revision",
    );
    assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 4, costCNY: 0.02 });
    assert.deepEqual(hookEvents, ["UserPromptSubmit", "UserPromptExpansion"]);
    assert.deepEqual(lifecycle, ["run.started", "run.finished"]);
    assert.equal(lifecycleEvents[0]?.sessionId, session.id);
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(session.runtimeEventStore?.storageRoot !== undefined, true);
  } finally {
    ledger.close();
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Run headers persist authorization for small turns without a graph across Session restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-run-authorization-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const openSession = () =>
    new Session("run-authorization", workDir, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
  let session = openSession();
  try {
    await session.recover();
    for (const authorization of ["none", "session_mode", "turn_override"] as const) {
      await new RuntimeRunExecutor({
        session,
        runtimeState: {
          dispatchHook: async () => ({ decision: "allow" }),
        } as unknown as SessionRuntime,
        engine: {
          run: async (target: Session) => {
            await target.commitMessages({ role: "assistant", content: "small answer" });
            return target.getHistory();
          },
        } as unknown as AgentEngine,
        sessionSelection: { mode: "resume", sessionId: session.id },
        workDir,
        picoHome,
        prompt: "simple question",
        resumeExistingSession: false,
        agentSwarmAuthorization: authorization,
        traceEnabled: false,
        options: {},
      }).execute();
    }
    await session.close();
    session = openSession();
    await session.recover();
    const events = await session.runtimeEventStore!.readSession(session.id);
    const starts = events.filter((event) => event.kind === "run.started");
    assert.deepEqual(
      starts.map((event) => event.data.agentSwarmAuthorization),
      ["none", "session_mode", "turn_override"],
    );
    assert.equal(events.filter((event) => event.kind === "run.terminal").length, 3);
    assert.equal(
      events.some((event) => event.kind.startsWith("agent.")),
      false,
    );
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("prestarted Runs reject missing or mismatched durable authorization before dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-prestarted-authorization-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const session = new Session("prestarted-authorization", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  let dispatches = 0;
  try {
    await session.recover();
    const execute = (prestartedRun: {
      runId: string;
      turnId: string;
      invocationId: string;
      runStartedEventId: string;
      runStartedAt: string;
      agentSwarmAuthorization: "none";
    }) =>
      new RuntimeRunExecutor({
        session,
        runtimeState: {
          dispatchHook: async (): Promise<HookOutput> => ({ decision: "allow" }),
        } as unknown as SessionRuntime,
        engine: {
          run: async () => {
            dispatches += 1;
            return [];
          },
        } as unknown as AgentEngine,
        sessionSelection: { mode: "resume", sessionId: session.id },
        workDir,
        picoHome,
        prompt: "prestarted prompt",
        resumeExistingSession: false,
        agentSwarmAuthorization: "none",
        prestartedRun,
        prestartedUserInput: { messageId: `input:${prestartedRun.runId}` },
        traceEnabled: false,
        options: {},
      }).execute();

    const missing = {
      runId: "missing-prestarted-run",
      turnId: "missing-prestarted-turn",
      invocationId: "missing-prestarted-invocation",
      runStartedEventId: "missing-prestarted-start",
      runStartedAt: "2026-01-01T00:00:00.000Z",
      agentSwarmAuthorization: "none" as const,
    };
    await assert.rejects(execute(missing), /not a safely attachable admission/u);

    const admitted = await RuntimeRun.admitExact({
      capability: session.runtimeEventCapability!,
      runId: "mismatched-prestarted-run",
      turnId: "mismatched-prestarted-turn",
      invocationId: "mismatched-prestarted-invocation",
      runStartedEventId: "mismatched-prestarted-start",
      startedAt: "2026-01-01T00:00:01.000Z",
      agentSwarmAuthorization: "turn_override",
    });
    await assert.rejects(
      execute({
        runId: admitted.startEvent.runId,
        turnId: admitted.startEvent.turnId,
        invocationId: admitted.startEvent.invocationId,
        runStartedEventId: admitted.startEvent.eventId,
        runStartedAt: admitted.startEvent.at,
        agentSwarmAuthorization: "none",
      }),
      /does not match its persisted run.started fact/u,
    );
    assert.equal(dispatches, 0);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("RuntimeRunExecutor fails the canonical Run when its host completion guard rejects", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-runtime-run-completion-guard-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const session = new Session("runtime-run-completion-guard", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await session.recover();
    await assert.rejects(
      new RuntimeRunExecutor({
        session,
        runtimeState: {
          dispatchHook: async (): Promise<HookOutput> => ({ decision: "allow" }),
        } as unknown as SessionRuntime,
        engine: {
          run: async (target: Session) => {
            await target.commitMessages({ role: "assistant", content: "premature" });
            return target.getHistory();
          },
        } as unknown as AgentEngine,
        sessionSelection: { mode: "new", sessionId: session.id },
        workDir,
        picoHome,
        prompt: "start graph",
        resumeExistingSession: false,
        agentSwarmAuthorization: "none",
        traceEnabled: false,
        options: {},
        completionGuard: () => {
          throw new Error("graph remains open");
        },
      }).execute(),
      /graph remains open/u,
    );
    const events = await session.runtimeEventStore!.readSession(session.id);
    assert.equal(
      events.some((event) => event.kind === "run.terminal" && event.data.status === "failed"),
      true,
    );
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("RuntimeRunExecutor isolates lifecycle observer failures from canonical run success", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-runtime-run-observer-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const session = new Session("runtime-run-observer", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await session.recover();
    const runtimeState = {
      dispatchHook: async (): Promise<HookOutput> => ({ decision: "allow" }),
    } as unknown as SessionRuntime;
    const engine = {
      run: async (target: Session) => {
        await target.commitMessages({ role: "assistant", content: "observer-safe" });
        return target.getHistory();
      },
    } as unknown as AgentEngine;

    const result = await new RuntimeRunExecutor({
      session,
      runtimeState,
      engine,
      sessionSelection: { mode: "new", sessionId: session.id },
      workDir,
      picoHome,
      prompt: "hello",
      resumeExistingSession: false,
      agentSwarmAuthorization: "none",
      traceEnabled: false,
      options: {},
      onEvent: () => {
        throw new Error("observer unavailable");
      },
    }).execute();

    assert.equal(result.finalMessage, "observer-safe");
    const runEvents = await session.runtimeEventStore!.readSession(session.id);
    assert.equal(
      runEvents.some((event) => event.kind === "run.terminal" && event.data.status === "completed"),
      true,
    );
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("run.failed lifecycle observers cannot replace the original Runtime failure", () => {
  assert.doesNotThrow(() =>
    emitRuntimeLifecycleEvent(
      () => {
        throw new Error("observer unavailable");
      },
      {
        type: "run.failed",
        sessionId: "failed-session",
        workDir: "/workspace",
        at: 1,
        detail: "original failure",
      },
    ),
  );
});

test("commitMessageOnce remains idempotent inside an active RuntimeRun", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-runtime-message-once-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const session = new Session("runtime-message-once", workDir, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await session.recover();
    const idleMessage = { role: "user" as const, content: "precommitted" };
    const idle = await session.commitMessageOnce("message-once:idle", idleMessage);
    const run = await RuntimeRun.start({
      capability: session.runtimeEventCapability!,
      agentSwarmAuthorization: "none",
    });
    const receipts = await run.run(async () => {
      const idleRetry = await session.commitMessageOnce("message-once:idle", idleMessage);
      const activeMessage = { role: "user" as const, content: "active" };
      const active = await session.commitMessageOnce("message-once:active", activeMessage);
      const activeRetry = await session.commitMessageOnce("message-once:active", activeMessage);
      return { idleRetry, active, activeRetry };
    });
    await run.finish("completed");

    assert.equal(receipts.idleRetry.inserted, false);
    assert.deepEqual(receipts.idleRetry.cursor, idle.cursor);
    assert.equal(receipts.active.inserted, true);
    assert.equal(receipts.activeRetry.inserted, false);
    assert.deepEqual(receipts.activeRetry.cursor, receipts.active.cursor);
    assert.equal(
      (await session.runtimeEventStore!.readSession(session.id)).some(
        (event) =>
          event.kind === "run.terminal" &&
          event.runId === run.runId &&
          event.data.status === "completed",
      ),
      true,
    );
    await session.commitMessages({ role: "assistant", content: "still writable" });
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("RuntimeRun terminal preserves local provider detail alongside diagnostic identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-runtime-model-failure-"));
  const session = new Session("runtime-model-failure", join(root, "workspace"), {
    persistence: true,
    picoHome: join(root, "pico-home"),
    runtimePort: createEngineRuntimePort(),
  });
  try {
    await session.recover();
    const run = await RuntimeRun.start({
      capability: session.runtimeEventCapability!,
      agentSwarmAuthorization: "none",
    });
    await assert.rejects(
      run.run(async () => {
        throw new ModelCommunicationError(
          "stream_error",
          {
            diagnosticId: "safe-terminal",
            durationMs: 10,
            transportCode: "ECONNRESET",
          },
          {
            message: "Model not supported; api_key=sk-local-example123",
            code: "model_not_supported",
          },
        );
      }),
      ModelCommunicationError,
    );
    const terminal = (await session.runtimeEventStore!.readSession(session.id)).find(
      (event) => event.kind === "run.terminal" && event.runId === run.runId,
    );
    assert.equal(
      terminal?.kind === "run.terminal" ? terminal.data.reason : undefined,
      'ModelCommunicationError category=stream_error diagnosticId=safe-terminal; detail omitted\nProvider detail: {"message":"Model not supported; api_key=sk-local-example123","code":"model_not_supported"}',
    );
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});
