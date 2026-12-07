import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Message, ToolDefinition } from "@pico/core";
import { AtomicMemoryLifecycle } from "@pico/runtime";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import { executeAgentRuntime, type AgentRuntimeDependencies } from "@pico/pico-host/agent-runtime";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { globalSessionManager } from "@pico/pico-host/session";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";

const SECRET = "sk-live-Zq7Yp3Rt9Wv2Kd8Nc4Mb6";

async function fixture(t: TestContext, sessionId: string) {
  const root = await mkdtemp(join(tmpdir(), "pico-recall-guard-"));
  const workDir = join(root, "workspace"),
    picoHome = join(root, "home");
  await mkdir(workDir);
  const trust = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trust.trust(await trust.canonicalize(workDir));
  const paths = resolvePicoPaths(workDir, { picoHome });
  const store = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const lifecycle = new AtomicMemoryLifecycle();
  t.after(async () => {
    await lifecycle.close();
    await globalSessionManager.delete(sessionId, workDir, { picoHome })?.close();
    events.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const seed = async (content: string, key: string): Promise<string> => {
    const result = await store.applyMutations({
      operationId: `seed-${key}-${Math.random().toString(36).slice(2)}`,
      mutations: [
        {
          type: "create",
          item: {
            content,
            kind: "knowledge",
            statementType: "fact",
            temporalType: "undated",
            scopeType: "workspace",
            scopeKey: paths.workspace.id,
            observedAt: 1,
            origin: "user_requested",
            keys: [{ key, keyType: "concept", keyOrigin: "user" }],
            sources: [],
          },
        },
      ],
    });
    return result.results[0]!.itemId;
  };
  const recallEvents = async () =>
    (await events.readSessionEntriesOfKinds(sessionId, ["memory.recall.recorded"])).entries.flatMap(
      ({ event }) => (event.kind === "memory.recall.recorded" ? [event.data] : []),
    );
  const dependencies = (
    provider: NonNullable<AgentRuntimeDependencies["provider"]>,
  ): AgentRuntimeDependencies => ({
    picoHome,
    memoryTrustStore: trust,
    atomicMemoryLifecycle: lifecycle,
    // These tests cover per-model-turn frequency/admission behavior.
    memoryAutoRecallScope: "model_turn",
    reporter: new SilentReporter(),
    provider,
  });
  return {
    workDir,
    picoHome,
    sessionId,
    paths,
    store,
    events,
    trust,
    lifecycle,
    seed,
    recallEvents,
    dependencies,
  };
}

test("automatic recall redacts credentials before the reference block reaches the model", async (t) => {
  const f = await fixture(t, "guard-redact");
  const itemId = await f.seed(
    `DeployAnchor uses api_key=${SECRET} for production releases.`,
    "DeployAnchor",
  );
  const requests: Message[][] = [];
  await executeAgentRuntime(
    {
      prompt: "DeployAnchor deployment notes",
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate(messages) {
        requests.push(structuredClone(messages));
        return { role: "assistant", content: "Done." };
      },
    }),
  );
  const injected = requests
    .flat()
    .map((message) => message.content)
    .join("\n");
  assert.match(injected, /DeployAnchor/u);
  assert.match(injected, /\[REDACTED\]/u);
  assert.ok(!injected.includes(SECRET));
  const recalls = await f.recallEvents();
  const automatic = recalls.find((trace) => trace.mode === "automatic")!;
  assert.equal(automatic.outcome, "selected");
  assert.equal(automatic.selected[0]?.itemId, itemId);
  assert.ok(!JSON.stringify(recalls).includes(SECRET));
});

test("automatic recall denies credential-shaped prompts before querying the index", async (t) => {
  const f = await fixture(t, "guard-query");
  await f.seed(`DeployAnchor uses api_key=${SECRET} for production releases.`, "DeployAnchor");
  const requests: Message[][] = [];
  await executeAgentRuntime(
    {
      prompt: SECRET,
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate(messages) {
        requests.push(structuredClone(messages));
        return { role: "assistant", content: "Done." };
      },
    }),
  );
  const injected = requests
    .flat()
    .map((message) => message.content)
    .join("\n");
  assert.ok(!injected.includes("<atomic-memory-reference"));
  const automatic = (await f.recallEvents()).find((trace) => trace.mode === "automatic")!;
  assert.equal(automatic.outcome, "admission_denied");
});

test("attachment descriptors do not make an ordinary prompt credential-shaped", async (t) => {
  const f = await fixture(t, "guard-attachment");
  await f.seed("DeployAnchor runbook lives in the release checklist.", "DeployAnchor");
  const requests: Message[][] = [];
  await executeAgentRuntime(
    {
      prompt:
        "DeployAnchor release question\n\n附件文件：\n- budget.xlsx pico://artifact/123e4567-e89b-12d3-a456-426614174000",
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate(messages) {
        requests.push(structuredClone(messages));
        return { role: "assistant", content: "Done." };
      },
    }),
  );
  assert.match(
    requests
      .flat()
      .map((message) => message.content)
      .join("\n"),
    /DeployAnchor/u,
  );
  const automatic = (await f.recallEvents()).find((trace) => trace.mode === "automatic")!;
  assert.equal(automatic.outcome, "selected");
});

test("memory_search denies credential-shaped queries without returning excerpts", async (t) => {
  const f = await fixture(t, "guard-search");
  await f.seed(`DeployAnchor uses api_key=${SECRET} for production releases.`, "DeployAnchor");
  let calls = 0;
  let toolOutput = "";
  let surface: readonly ToolDefinition[] = [];
  await executeAgentRuntime(
    {
      prompt: "look up deployment notes",
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate(messages: Message[], tools?: readonly ToolDefinition[]) {
        if (calls++ === 0) {
          surface = tools ?? [];
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "credential-search",
                name: "memory_search",
                arguments: JSON.stringify({ query: SECRET }),
              },
            ],
          };
        }
        toolOutput = messages
          .filter(({ toolCallId }) => toolCallId === "credential-search")
          .map(({ content }) => content)
          .join("\n");
        return { role: "assistant", content: "Done." };
      },
    }),
  );
  assert.ok(surface.some(({ name }) => name === "memory_search"));
  assert.match(toolOutput, /Memory search unavailable/u);
  assert.ok(!toolOutput.includes(SECRET));
  assert.ok(!toolOutput.includes("DeployAnchor"));
  const search = (await f.recallEvents()).find((trace) => trace.mode === "search")!;
  assert.equal(search.outcome, "admission_denied");
});

test("automatic recall with no hits injects no reference block and records no_hits", async (t) => {
  const f = await fixture(t, "guard-silent");
  const requests: Message[][] = [];
  await executeAgentRuntime(
    {
      prompt: "NoSuchAnchor777 unrelated question",
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate(messages) {
        requests.push(structuredClone(messages));
        return { role: "assistant", content: "Done." };
      },
    }),
  );
  const injected = requests
    .flat()
    .map((message) => message.content)
    .join("\n");
  assert.ok(!injected.includes("<atomic-memory-reference"));
  assert.ok(!injected.includes("No matching active memory"));
  const automatic = (await f.recallEvents()).find((trace) => trace.mode === "automatic")!;
  assert.equal(automatic.outcome, "no_hits");
});

test("three consecutive no_hits skip the next two turns and a later selection resets the counter", async (t) => {
  const f = await fixture(t, "guard-frequency");
  let itemId: string | undefined;
  let archived = false;
  let calls = 0;
  await executeAgentRuntime(
    {
      prompt: "AutoAnchor frequency probe",
      dir: f.workDir,
      sessionSelection: { mode: "new", sessionId: f.sessionId },
      provider: "openai",
      modelRouteId: "test/test",
      allowedTools: ["memory_search"],
    },
    f.dependencies({
      async generate() {
        calls++;
        if (calls === 3 && !itemId)
          itemId = await f.seed("AutoAnchor reference fact for frequency probes.", "AutoAnchor");
        if (calls === 6 && itemId && !archived) {
          archived = true;
          const record = await f.store.readItem(itemId);
          await f.store.applyMutations({
            operationId: "archive-frequencies",
            mutations: [{ type: "archive", itemId, expectedVersion: record!.item.version }],
          });
        }
        if (calls >= 10) return { role: "assistant", content: "Done." };
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `freq-search-${calls}`,
              name: "memory_search",
              arguments: JSON.stringify({ query: "AutoAnchor" }),
            },
          ],
        };
      },
    }),
  );
  const outcomes = (await f.recallEvents())
    .filter((trace) => trace.mode === "automatic")
    .map((trace) => trace.outcome);
  assert.deepEqual(outcomes, [
    "no_hits",
    "no_hits",
    "no_hits",
    "skipped_frequency",
    "skipped_frequency",
    "selected",
    "no_hits",
    "no_hits",
    "no_hits",
    "skipped_frequency",
  ]);
});
