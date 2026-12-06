import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Message } from "@pico/core";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import { AtomicMemoryLifecycle } from "@pico/runtime";
import { executeAgentRuntime, type AgentRuntimeDependencies } from "@pico/pico-host/agent-runtime";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { globalSessionManager } from "@pico/pico-host/session";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { reportFixtureAttempt } from "../../fixtures/native-accounting.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pico-adaptive-trigger-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "home");
  await mkdir(workDir);
  const trust = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trust.trust(await trust.canonicalize(workDir));
  const paths = resolvePicoPaths(workDir, { picoHome });
  const store = new SqliteMemoryItemStore(join(picoHome, "memory.sqlite"));
  const events = new SqliteRuntimeEventStore({ storageRoot: paths.workspace.root });
  const lifecycle = new AtomicMemoryLifecycle();
  const sessionId = "adaptive-trigger";
  t.after(async () => {
    await lifecycle.close();
    await globalSessionManager.delete(sessionId, workDir, { picoHome })?.close();
    events.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const prompts: string[] = [];
  const dependencies: AgentRuntimeDependencies = {
    picoHome,
    memoryTrustStore: trust,
    atomicMemoryLifecycle: lifecycle,
    reporter: new SilentReporter(),
    memoryRecallMode: "lexical",
    memoryRecallTriggerPolicy: "adaptive",
    memoryRecallTriggerNoHits: 5,
    memoryRecallTriggerMaxSkips: 3,
    provider: {
      async generate(messages: Message[], _tools, options) {
        prompts.push(messages.map((message) => message.content).join("\n"));
        await reportFixtureAttempt(options, "openai", "test", {
          promptTokens: 1,
          completionTokens: 1,
        });
        return { role: "assistant", content: "Done." };
      },
    },
  };
  let first = true;
  const run = async (prompt: string) => {
    await executeAgentRuntime(
      {
        prompt,
        dir: workDir,
        sessionSelection: { mode: first ? "new" : "resume", sessionId },
        provider: "openai",
        modelRouteId: "test/test",
        allowedTools: [],
      },
      dependencies,
    );
    first = false;
  };
  const outcomes = async () => {
    const entries = await events.readSessionEntries(sessionId);
    return entries.flatMap(({ event }) =>
      event.kind === "memory.recall.recorded" && event.data.mode === "automatic"
        ? [event.data.outcome]
        : [],
    );
  };
  return { store, run, outcomes, prompts, sessionId, workDir, picoHome };
}

test("adaptive policy skips predictable misses but forces a recall after three skips", async (t) => {
  const f = await fixture(t);
  for (let index = 1; index <= 5; index += 1)
    await f.run(`Unrelated long question number ${index} with no matching memory`);
  assert.deepEqual(await f.outcomes(), [
    "no_hits",
    "no_hits",
    "no_hits",
    "no_hits",
    "no_hits",
  ]);
  for (let index = 0; index < 4; index += 1) await f.run("继续");
  assert.deepEqual(await f.outcomes(), [
    "no_hits",
    "no_hits",
    "no_hits",
    "no_hits",
    "no_hits",
    "skipped_trigger",
    "skipped_trigger",
    "skipped_trigger",
    "no_hits",
  ]);
});
