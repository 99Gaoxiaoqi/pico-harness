import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { LLMProviderRequestOptions, Message } from "@pico/core";
import { AtomicMemoryLifecycle, RuntimeCleanupScope } from "@pico/runtime";
import {
  AtomicMemoryContextBuilder,
  type AtomicMemoryContextOptions,
} from "@pico/runtime/atomic-memory/context-builder";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import type { MemoryItemWrite } from "@pico/core/atomic-memory-contracts";
import type { MemoryAutoRecallScope } from "@pico/core/atomic-memory-runtime-contracts";
import { executeAgentRuntime, type AgentRuntimeDependencies } from "@pico/pico-host/agent-runtime";
import { parseUserConfig } from "@pico/pico-host/config/user-config-store";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import type { Session } from "@pico/pico-host/session";
import { globalSessionManager } from "@pico/pico-host/session";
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
  // register() normally supplies the workspace roots; recall only needs the read gate.
  const wiringSeam = wiring as unknown as { recallWorkspaceRoots: { assertAllowed(): void } };
  wiringSeam.recallWorkspaceRoots = { assertAllowed: () => {} };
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
  return { wiring, store, paths, builds, automaticBuilds };
}

async function runtimeFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pico-memory-recall-runtime-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "home");
  const sessionId = "lifecycle-runtime";
  await mkdir(workDir);
  await mkdir(picoHome);
  const paths = resolvePicoPaths(workDir, { picoHome });
  const trust = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trust.trust(await trust.canonicalize(workDir));
  const seedStore = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
  await seedStore.applyMutations({
    operationId: "seed",
    mutations: [
      {
        type: "create",
        item: memory("Release builds use pnpm build.", ["build"], paths.workspace.id),
      },
    ],
  });
  seedStore.close();
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const lifecycle = new AtomicMemoryLifecycle();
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
  t.after(async () => {
    await lifecycle.close();
    await globalSessionManager.delete(sessionId, workDir, { picoHome })?.close();
    events.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    workDir,
    picoHome,
    sessionId,
    events,
    lifecycle,
    trust,
    automaticBuilds: () => builds.filter((call) => call.options.mode !== "search"),
  };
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

test("search tool still works after a skipped automatic turn and the stale block is unlinked", async (t) => {
  const f = await runtimeFixture(t);
  const observedFacts: Array<NonNullable<LLMProviderRequestOptions["contextFacts"]>> = [];
  const requests: Message[][] = [];
  let calls = 0;
  const dependencies: AgentRuntimeDependencies = {
    picoHome: f.picoHome,
    memoryTrustStore: f.trust,
    atomicMemoryLifecycle: f.lifecycle,
    reporter: new SilentReporter(),
    provider: {
      async generate(messages, _tools, options) {
        requests.push(structuredClone(messages));
        observedFacts.push(structuredClone(options!.contextFacts!));
        if (calls++ === 0)
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "search-build",
                name: "memory_search",
                arguments: JSON.stringify({ query: "build release" }),
              },
            ],
          };
        return { role: "assistant", content: "Done." };
      },
    },
  };
  await executeAgentRuntime(
    {
      prompt: PROMPT,
      dir: f.workDir,
      provider: "openai",
      modelRouteId: "test/test",
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      allowedTools: ["memory_search"],
    },
    dependencies,
  );
  assert.equal(calls, 2, "tool call plus final answer");
  assert.equal(f.automaticBuilds().length, 1, "the second model turn must skip automatic recall");

  const toolResult = requests[1]!.find((message) => message.toolCallId === "search-build");
  assert.ok(toolResult, "search tool result must reach the next provider request");
  assert.match(toolResult.content, /pnpm build/);

  const recalls = (
    await f.events.readSessionEntriesOfKinds(f.sessionId, ["memory.recall.recorded"])
  ).entries.flatMap(({ event }) => (event.kind === "memory.recall.recorded" ? [event] : []));
  const automatic = recalls.filter((event) => event.data.mode === "automatic");
  const search = recalls.find((event) => event.data.mode === "search");
  assert.equal(automatic.length, 1);
  assert.ok(search);
  assert.equal(search.data.queryRef?.toolCallId, "search-build");
  assert.equal(search.data.budget.maxItems, 10);
  assert.equal(search.data.budget.maxTokens, 5_120);
  assert.equal(search.data.budget.maxItemTokens, 480);

  const turn1 = observedFacts[0]!.memoryRecall!;
  const turn2 = observedFacts[1]!.memoryRecall!;
  assert.equal(turn1.coverage, "recorded");
  assert.ok(turn1.recalls.some((recall) => recall.recallEventId === automatic[0]!.eventId));
  assert.equal(turn2.coverage, "recorded");
  assert.ok(
    !turn2.recalls.some((recall) => recall.recallEventId === automatic[0]!.eventId),
    "the skipped request must not claim the previous automatic block",
  );
  assert.ok(turn2.recalls.some((recall) => recall.recallEventId === search.eventId));
});

test("unavailable identity is served once and recovers with exactly one rebuild", async (t) => {
  const f = await fixture(t);
  const seam = f.wiring as unknown as {
    currentAutoRecallIdentity(): Promise<
      { readonly revision: string; readonly settingsVersion: number } | undefined
    >;
  };
  const identity = seam.currentAutoRecallIdentity.bind(f.wiring);
  let unavailable = true;
  seam.currentAutoRecallIdentity = async () => (unavailable ? undefined : identity());

  assert.match(
    (await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    })) ?? "",
    /pnpm build/,
  );
  assert.equal(f.automaticBuilds().length, 1);
  assert.equal(
    await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    }),
    undefined,
  );
  assert.equal(f.automaticBuilds().length, 1, "sentinel marker must skip, not retry");

  unavailable = false;
  assert.match(
    (await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    })) ?? "",
    /pnpm build/,
  );
  assert.equal(f.automaticBuilds().length, 2, "recovered identity rebuilds exactly once");
  assert.equal(
    await f.wiring.recallForPrompt({
      prompt: PROMPT,
      eventId: EVENT,
      inheritedConversation: false,
    }),
    undefined,
  );
  assert.equal(f.automaticBuilds().length, 2);
});

test("isolated headless admits automatic recall once across three model turns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-memory-recall-headless-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "home");
  const sessionId = "lifecycle-headless";
  await mkdir(workDir);
  await mkdir(picoHome);
  await writeFile(join(workDir, "probe.txt"), "probe", "utf8");
  const paths = resolvePicoPaths(workDir, { picoHome });
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const lifecycle = new AtomicMemoryLifecycle();
  t.after(async () => {
    await lifecycle.close();
    await globalSessionManager.delete(sessionId, workDir, { picoHome })?.close();
    events.close();
    await rm(root, { recursive: true, force: true });
  });
  let calls = 0;
  await executeAgentRuntime(
    {
      prompt: PROMPT,
      dir: workDir,
      provider: "openai",
      modelRouteId: "test/test",
      sessionSelection: { mode: "new", sessionId },
      permissionMode: "auto",
      allowedTools: ["read_file"],
    },
    {
      picoHome,
      reporter: new SilentReporter(),
      isolatedHeadless: true,
      atomicMemoryLifecycle: lifecycle,
      provider: {
        async generate() {
          calls += 1;
          if (calls < 4)
            return {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: `read-${calls}`,
                  name: "read_file",
                  arguments: JSON.stringify({ path: join(workDir, "probe.txt") }),
                },
              ],
            };
          return { role: "assistant", content: "done" };
        },
      },
    },
  );
  assert.ok(calls >= 4, "tool turns must keep the same user turn");
  const recalls = (
    await events.readSessionEntriesOfKinds(sessionId, ["memory.recall.recorded"])
  ).entries.flatMap(({ event }) => (event.kind === "memory.recall.recorded" ? [event] : []));
  const automatic = recalls.filter((event) => event.data.mode === "automatic");
  assert.equal(automatic.length, 1, "one admission check and trace per user turn");
  assert.equal(automatic[0]?.data.outcome, "admission_denied");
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
