import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RuntimeCleanupScope } from "@pico/runtime";
import {
  AtomicMemoryContextBuilder,
  type AtomicMemoryContextOptions,
  type AtomicMemoryContextResult,
} from "@pico/runtime/atomic-memory/context-builder";
import type { MemoryItemWrite } from "@pico/core/atomic-memory-contracts";
import type { MemoryAutoRecallScope } from "@pico/core/atomic-memory-runtime-contracts";
import { parseUserConfig } from "@pico/pico-host/config/user-config-store";
import type { Session } from "@pico/pico-host/session";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { AgentMemoryWiring } from "../../../packages/pico-host/src/agent-runtime-memory-wiring.js";

const PROMPT = "How should I build the release?";
const EVENT = "user-event-1";

function memory(content: string, keys: string[], scopeKey: string): MemoryItemWrite {
  return {
    content,
    kind: "knowledge",
    statementType: "fact",
    temporalType: "undated",
    scopeType: "workspace",
    scopeKey,
    observedAt: 1,
    origin: "user_requested",
    keys: keys.map((key) => ({ key, keyType: "concept", keyOrigin: "llm" })),
    sources: [{ sessionId: "source-session", runId: "run", turnId: "turn", eventId: EVENT }],
  };
}

interface BuildCall {
  readonly query: string | undefined;
  readonly options: AtomicMemoryContextOptions;
}

interface RecallTestSeam {
  memoryContextBuilder: AtomicMemoryContextBuilder;
  recallWorkspaceRoots: { assertAllowed(): void };
}

async function fixture(
  t: TestContext,
  overrides: {
    readonly autoRecallScope?: MemoryAutoRecallScope;
    readonly autoMaxItems?: number;
    readonly autoMaxTokens?: number;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pico-memory-recall-lifecycle-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "home");
  await mkdir(workDir);
  await mkdir(picoHome);
  const paths = resolvePicoPaths(workDir, { picoHome });
  const trust = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trust.trust(await trust.canonicalize(workDir));
  const store = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
  await store.applyMutations({
    operationId: "seed",
    mutations: [
      {
        type: "create",
        item: memory("Release builds use pnpm build.", ["build"], paths.workspace.id),
      },
    ],
  });
  const cleanup = new RuntimeCleanupScope(() => {});
  const wiring = await AgentMemoryWiring.create({
    session: { id: "lifecycle-session" } as unknown as Session,
    workDir,
    picoHome,
    runtimeEnv: {},
    initialPrompt: "",
    host: {
      memoryTrustStore: trust,
      configuredSubagentChild: false,
      ...(overrides.autoRecallScope ? { memoryAutoRecallScope: overrides.autoRecallScope } : {}),
      ...(overrides.autoMaxItems !== undefined
        ? { memoryAutoMaxItems: overrides.autoMaxItems }
        : {}),
      ...(overrides.autoMaxTokens !== undefined
        ? { memoryAutoMaxTokens: overrides.autoMaxTokens }
        : {}),
    },
    backgroundPolicy: undefined,
    collaborationMode: () => "agent",
    allowedTools: () => undefined,
    cleanupScope: cleanup,
  });
  // Neither field has a production accessor: register() supplies roots and the
  // builder is created in create(). The test seam is structural and local.
  const seam = wiring as unknown as RecallTestSeam;
  seam.recallWorkspaceRoots = { assertAllowed: () => {} };
  const builds: BuildCall[] = [];
  const originalBuild = AtomicMemoryContextBuilder.prototype.build;
  t.mock.method(
    AtomicMemoryContextBuilder.prototype,
    "build",
    async function (
      this: AtomicMemoryContextBuilder,
      query?: string,
      options: AtomicMemoryContextOptions = {},
    ) {
      builds.push({ query, options });
      return originalBuild.call(this, query, options);
    },
  );
  const automaticBuilds = () => builds.filter((call) => call.options.mode !== "search");
  t.after(async () => {
    await cleanup.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { wiring, seam, store, paths, builds, automaticBuilds };
}

test("automatic recall builds once per user turn and reuses the turn after a new event id", async (t) => {
  const f = await fixture(t);
  const first = await f.wiring.recallForPrompt({
    prompt: PROMPT,
    eventId: EVENT,
    inheritedConversation: false,
  });
  assert.match(first ?? "", /pnpm build/);
  assert.equal(f.automaticBuilds().length, 1);
  for (let turn = 0; turn < 2; turn++) {
    assert.equal(
      await f.wiring.recallForPrompt({
        prompt: PROMPT,
        eventId: EVENT,
        inheritedConversation: false,
      }),
      undefined,
    );
  }
  assert.equal(f.automaticBuilds().length, 1, "later model turns must not rebuild");

  const next = await f.wiring.recallForPrompt({
    prompt: PROMPT,
    eventId: "user-event-2",
    inheritedConversation: false,
  });
  assert.match(next ?? "", /pnpm build/);
  assert.equal(f.automaticBuilds().length, 2, "a new user turn recalls again");
});

test("revision or settings changes invalidate the served user turn", async (t) => {
  const f = await fixture(t);
  await f.wiring.recallForPrompt({ prompt: PROMPT, eventId: EVENT, inheritedConversation: false });
  assert.equal(f.automaticBuilds().length, 1);

  await f.store.applyMutations({
    operationId: "touch-revision",
    mutations: [
      {
        type: "create",
        item: memory(
          "Deployment needs the staging checklist.",
          ["deployment"],
          f.paths.workspace.id,
        ),
      },
    ],
  });
  await f.wiring.recallForPrompt({ prompt: PROMPT, eventId: EVENT, inheritedConversation: false });
  assert.equal(f.automaticBuilds().length, 2, "memory revision changes rebuild once");

  const settings = await f.store.readSettings(f.paths.workspace.id);
  await f.store.updateSettings({
    workspaceKey: f.paths.workspace.id,
    expectedVersion: settings.version,
    recallEnabled: true,
  });
  await f.wiring.recallForPrompt({ prompt: PROMPT, eventId: EVENT, inheritedConversation: false });
  assert.equal(f.automaticBuilds().length, 3, "settings version changes rebuild once");
  assert.equal(
    await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    }),
    undefined,
  );
  assert.equal(f.automaticBuilds().length, 3);
});

test("model_turn scope keeps the legacy per-model-turn recall path", async (t) => {
  const f = await fixture(t, { autoRecallScope: "model_turn" });
  for (let turn = 0; turn < 3; turn++) {
    assert.match(
      (await f.wiring.recallForPrompt({
        prompt: PROMPT,
        eventId: EVENT,
        inheritedConversation: false,
      })) ?? "",
      /pnpm build/,
    );
  }
  assert.equal(f.automaticBuilds().length, 3);
});

test("automatic budget defaults to 4/480 and forwards configured bounds", async (t) => {
  const defaults = await fixture(t);
  await defaults.wiring.recallForPrompt({
    prompt: PROMPT,
    eventId: EVENT,
    inheritedConversation: false,
  });
  assert.equal(defaults.automaticBuilds()[0]?.options.maxItems, 4);
  assert.equal(defaults.automaticBuilds()[0]?.options.maxTokens, 480);

  const small = await fixture(t, { autoMaxItems: 1, autoMaxTokens: 320 });
  await small.wiring.recallForPrompt({
    prompt: PROMPT,
    eventId: EVENT,
    inheritedConversation: false,
  });
  assert.equal(small.automaticBuilds()[0]?.options.maxItems, 1);
  assert.equal(small.automaticBuilds()[0]?.options.maxTokens, 320);

  const large = await fixture(t, { autoMaxItems: 10, autoMaxTokens: 1024 });
  await large.wiring.recallForPrompt({
    prompt: PROMPT,
    eventId: EVENT,
    inheritedConversation: false,
  });
  assert.equal(large.automaticBuilds()[0]?.options.maxItems, 10);
  assert.equal(large.automaticBuilds()[0]?.options.maxTokens, 1024);
});

test("search remains available after automatic recall is skipped", async (t) => {
  const f = await fixture(t);
  assert.match(
    (await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    })) ?? "",
    /pnpm/,
  );
  assert.equal(
    await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    }),
    undefined,
  );
  const builder = f.seam.memoryContextBuilder;
  const search: AtomicMemoryContextResult = await builder.build(PROMPT, {
    mode: "search",
    trace: {},
  });
  assert.match(search.block, /pnpm build/);
  assert.equal(search.trace?.budget.maxItems, 10);
  assert.equal(search.trace?.budget.maxTokens, 5_120);
  assert.equal(search.trace?.budget.maxItemTokens, 480);
});

test("memory defaults parse auto recall scope and reject out-of-range budgets", () => {
  const config = (memory: unknown) => ({ version: 1, providers: {}, defaults: { memory } });
  assert.deepEqual(
    parseUserConfig(
      config({ autoRecallScope: "model_turn", autoMaxItems: 1, autoMaxTokens: 320 }),
      "config.json",
    ).defaults?.memory,
    { autoRecallScope: "model_turn", autoMaxItems: 1, autoMaxTokens: 320 },
  );
  assert.deepEqual(
    parseUserConfig(config({ autoMaxItems: 10, autoMaxTokens: 1024 }), "config.json").defaults
      ?.memory,
    { autoMaxItems: 10, autoMaxTokens: 1024 },
  );
  for (const invalid of [
    { autoRecallScope: "session" },
    { autoMaxItems: 0 },
    { autoMaxItems: 11 },
    { autoMaxTokens: 319 },
    { autoMaxTokens: 1025 },
    { autoMaxTokens: 480.5 },
  ]) {
    assert.throws(() => parseUserConfig(config(invalid), "config.json"), /defaults.memory/);
  }
});
