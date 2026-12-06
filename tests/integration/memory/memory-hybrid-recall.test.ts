import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import type { MemoryRecallTrace, MemoryModelRequest, Message } from "@pico/core";
import { AtomicMemoryLifecycle } from "@pico/runtime";
import { FullCompactor } from "@pico/runtime/full-compactor";
import { AtomicMemoryContextBuilder } from "@pico/runtime/atomic-memory/context-builder";
import { executeAgentRuntime, type AgentRuntimeDependencies } from "@pico/pico-host/agent-runtime";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { globalSessionManager } from "@pico/pico-host/session";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { reportFixtureAttempt } from "../../fixtures/native-accounting.js";

const BODIES = ["Alpha memory body.", "Beta memory body.", "Gamma memory body."];

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pico-hybrid-recall-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "home");
  await mkdir(workDir);
  const trust = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trust.trust(await trust.canonicalize(workDir));
  const paths = resolvePicoPaths(workDir, { picoHome });
  const store = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const lifecycle = new AtomicMemoryLifecycle();
  const sessionIds: string[] = [];
  t.after(async () => {
    await lifecycle.close();
    for (const sessionId of sessionIds)
      await globalSessionManager.delete(sessionId, workDir, { picoHome })?.close();
    events.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const seeded = await store.applyMutations({
    operationId: "seed-hybrid",
    mutations: BODIES.map((content) => ({
      type: "create" as const,
      item: {
        content,
        kind: "knowledge" as const,
        statementType: "fact" as const,
        temporalType: "undated" as const,
        scopeType: "workspace" as const,
        scopeKey: paths.workspace.id,
        observedAt: 1,
        origin: "user_requested" as const,
        keys: [{ key: "HybridAnchor", keyType: "concept" as const, keyOrigin: "user" as const }],
        sources: [
          {
            sessionId: "source-session",
            runId: "source-run",
            turnId: "source-turn",
            eventId: "source-user",
          },
        ],
      },
    })),
  });
  await store.updateSettings({
    workspaceKey: paths.workspace.id,
    expectedVersion: 1,
    autoExtract: false,
  });
  const itemIds = seeded.results.map((result) => result.itemId);
  return { root, workDir, picoHome, trust, paths, store, events, lifecycle, itemIds, sessionIds };
}

async function runPrompt(
  f: Awaited<ReturnType<typeof fixture>>,
  input: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly memoryRecallMode?: "lexical" | "selector" | "hybrid";
    readonly memoryRecallShadow?: boolean;
    readonly selector: (request: MemoryModelRequest) => Promise<string>;
    readonly prompts: string[];
  },
) {
  f.sessionIds.push(input.sessionId);
  const selectorPrompts: string[] = [];
  const dependencies: AgentRuntimeDependencies = {
    picoHome: f.picoHome,
    memoryTrustStore: f.trust,
    atomicMemoryLifecycle: f.lifecycle,
    reporter: new SilentReporter(),
    ...(input.memoryRecallMode ? { memoryRecallMode: input.memoryRecallMode } : {}),
    ...(input.memoryRecallShadow !== undefined
      ? { memoryRecallShadow: input.memoryRecallShadow }
      : {}),
    atomicMemoryModelFactory: async () => ({
      model: {
        async call(request: MemoryModelRequest) {
          selectorPrompts.push(request.prompt);
          return input.selector(request);
        },
      },
    }),
    provider: {
      async generate(messages, _tools, options) {
        input.prompts.push(messages.map((message) => message.content).join("\n"));
        await new Promise((resolve) => setTimeout(resolve, 25));
        await reportFixtureAttempt(options, "openai", "test", {
          promptTokens: 1,
          completionTokens: 1,
        });
        return { role: "assistant", content: "Done." };
      },
    },
  };
  await executeAgentRuntime(
    {
      prompt: input.prompt,
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: input.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: [],
    },
    dependencies,
  );
  const entries = await f.events.readSessionEntries(input.sessionId);
  const traces = entries.flatMap(({ event }) =>
    event.kind === "memory.recall.recorded" ? [event.data as MemoryRecallTrace] : [],
  );
  return { traces, selectorPrompts };
}

function memoryBlock(prompt: string): string {
  return /<atomic-memory-reference[\s\S]*<\/atomic-memory-reference>/u.exec(prompt)?.[0] ?? "";
}

test("hybrid recall only injects the selector-approved item", async (t) => {
  const f = await fixture(t);
  const prompts: string[] = [];
  const selected = f.itemIds[1]!;
  const { traces, selectorPrompts } = await runPrompt(f, {
    sessionId: "hybrid",
    prompt: "HybridAnchor please",
    memoryRecallMode: "hybrid",
    selector: async () => JSON.stringify({ selected: [selected] }),
    prompts,
  });
  assert.equal(selectorPrompts.length, 1);
  assert.match(selectorPrompts[0]!, /Select memories relevant to: HybridAnchor please/u);
  for (const itemId of f.itemIds) assert.match(selectorPrompts[0]!, new RegExp(itemId, "u"));
  const block = memoryBlock(prompts[0] ?? "");
  assert.match(block, /Beta memory body/u);
  assert.doesNotMatch(block, /Alpha memory body|Gamma memory body/u);
  const trace = traces.find((candidate) => candidate.mode === "selector")!;
  assert.equal(trace.outcome, "selected");
  assert.deepEqual(
    trace.selected.map((item) => item.itemId),
    [selected],
  );
});

test("selector mode can inject a candidate outside the lexical candidate set", async (t) => {
  const f = await fixture(t);
  const prompts: string[] = [];
  const selected = f.itemIds[0]!;
  const { traces, selectorPrompts } = await runPrompt(f, {
    sessionId: "selector",
    prompt: "Unrelated request without lexical overlap",
    memoryRecallMode: "selector",
    selector: async () => JSON.stringify({ selected: [selected] }),
    prompts,
  });
  assert.equal(selectorPrompts.length, 1);
  for (const itemId of f.itemIds) assert.match(selectorPrompts[0]!, new RegExp(itemId, "u"));
  assert.match(memoryBlock(prompts[0] ?? ""), /Alpha memory body/u);
  const trace = traces.find((candidate) => candidate.mode === "selector")!;
  assert.equal(trace.outcome, "selected");
  assert.deepEqual(
    trace.selected.map((item) => item.itemId),
    [selected],
  );
});

test("hybrid selector failure falls back to the lexical block", async (t) => {
  const f = await fixture(t);
  const prompts: string[] = [];
  const { traces } = await runPrompt(f, {
    sessionId: "hybrid-fallback",
    prompt: "HybridAnchor please",
    memoryRecallMode: "hybrid",
    selector: async () => {
      throw new Error("selector down");
    },
    prompts,
  });
  const block = memoryBlock(prompts[0] ?? "");
  assert.match(block, /Alpha memory body/u);
  assert.match(block, /Beta memory body/u);
  assert.match(block, /Gamma memory body/u);
  const trace = traces.find((candidate) => candidate.mode === "automatic")!;
  assert.equal(trace.outcome, "fallback");
});

test("shadow selection records ids without changing the lexical injection", async (t) => {
  const f = await fixture(t);
  const shadowPrompts: string[] = [];
  const shadowSelected = f.itemIds[2]!;
  const shadow = await runPrompt(f, {
    sessionId: "shadow",
    prompt: "HybridAnchor please",
    memoryRecallShadow: true,
    selector: async () => JSON.stringify({ selected: [shadowSelected] }),
    prompts: shadowPrompts,
  });
  const shadowTrace = shadow.traces.find((trace) => trace.mode === "selector_shadow")!;
  assert.ok(shadowTrace, "shadow trace must be durable");
  assert.deepEqual(shadowTrace.shadowSelected, [shadowSelected]);
  assert.equal(shadowTrace.outcome, "selected");

  const controlPrompts: string[] = [];
  await runPrompt(f, {
    sessionId: "shadow-control",
    prompt: "HybridAnchor please",
    selector: async () => JSON.stringify({ selected: [shadowSelected] }),
    prompts: controlPrompts,
  });
  assert.equal(memoryBlock(shadowPrompts[0] ?? ""), memoryBlock(controlPrompts[0] ?? ""));
  assert.match(memoryBlock(shadowPrompts[0] ?? ""), /Alpha memory body/u);
});

test("surfaced item ids are excluded from the next selector candidate pool", async (t) => {
  const f = await fixture(t);
  const builder = new AtomicMemoryContextBuilder(f.store, f.paths.workspace.id);
  const first = await builder.build("HybridAnchor");
  assert.equal(first.items.length, 3);
  const second = await builder.build("HybridAnchor", {
    excludeItemIds: new Set(first.items.map((record) => record.item.itemId)),
  });
  assert.deepEqual(second.items, []);
});

test("ephemeral recall projection never enters persisted history or compaction input", async (t) => {
  const f = await fixture(t);
  const prompts: string[] = [];
  await runPrompt(f, {
    sessionId: "compaction-hygiene",
    prompt: "HybridAnchor please",
    selector: async () => JSON.stringify({ selected: [f.itemIds[0]!] }),
    prompts,
  });
  assert.match(memoryBlock(prompts[0] ?? ""), /<atomic-memory-reference/u);
  const session = globalSessionManager.get("compaction-hygiene", f.workDir, {
    picoHome: f.picoHome,
  })!;
  assert.ok(session);
  assert.doesNotMatch(JSON.stringify(session.getHistory()), /atomic-memory-reference/u);
  await session.commitMessages({ role: "assistant", content: "filler one" });
  await session.commitMessages({ role: "assistant", content: "filler two" });
  const compactionPrompts: Message[][] = [];
  const summary = `## Goal
保留当前任务。
## Progress
### Done
已读取若干无关中继消息。${"细节。".repeat(300)}
## Key Decisions
保持当前任务。
## Constraints
当前任务仍需核对。
## Next Steps
1. 继续当前任务。
## Critical Context
无。
## Evidence
(none)`;
  const compactor = new FullCompactor({
    maxAttempts: 1,
    provider: {
      async generate(messages) {
        compactionPrompts.push(structuredClone(messages));
        return { role: "assistant", content: summary };
      },
    },
  });
  await compactor.preview(
    { id: session.id },
    session.getHistory(),
    { trigger: "manual", inputBudgetTokens: 16000 },
  );
  assert.ok(compactionPrompts.length > 0);
  assert.doesNotMatch(JSON.stringify(compactionPrompts), /atomic-memory-reference/u);
  assert.doesNotMatch(JSON.stringify(session.getHistory()), /atomic-memory-reference/u);
});
