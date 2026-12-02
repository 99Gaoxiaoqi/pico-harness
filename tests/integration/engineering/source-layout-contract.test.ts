import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { scanRootSourceLayout } from "../../../scripts/check-architecture-boundaries.mjs";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

test("root src contains only process entrypoints and consumers use package boundaries", async (t) => {
  assert.deepEqual(scanRootSourceLayout(), []);
  const root = await mkdtemp(join(tmpdir(), "pico-source-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries({
    "src/cli/main.ts": 'import "@pico/cli/main";',
    "src/engine/legacy.ts": 'export * from "@pico/runtime";',
    "tests/consumer.ts": 'export type T = import("../src/engine/legacy.js").T;',
    "scripts/consumer.mjs": 'await import("../src/engine/legacy.js");',
    "tests/worker.ts": 'const worker = join(process.cwd(), "src", "engine", "legacy.ts");',
    "tests/entry.ts": 'const entry = new URL("../src/cli/main.ts", import.meta.url);',
    "packages/runtime/src/consumer.ts": 'import "../../../tests/support.js";',
  })) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  const violations = scanRootSourceLayout({ repositoryRoot: root }) as { rule: string }[];
  assert.deepEqual(violations.map(({ rule }) => rule).sort(), [
    "production-imports-test-support",
    "root-source-import",
    "root-source-import",
    "root-source-not-entrypoint",
    "root-source-path-reference",
  ]);

  // GOV-26：AgentRuntime 只保留构造与 execute；记忆/经验、Graph、审批链、装配与
  // Session 生命周期必须留在 agent-runtime-* 模块。旧的内联实现会让此断言失败。
  const agentRuntime = await readFile(
    join(repositoryRoot, "packages/pico-host/src/agent-runtime.ts"),
    "utf8",
  );
  const lineCount = agentRuntime.split(/\r?\n/u).filter((line) => line.length > 0).length;
  assert.ok(
    lineCount <= 3260,
    `agent-runtime 现有 ${lineCount} 行，超过预算 3260；请把新增装配下沉到 agent-runtime-* 模块`,
  );
  for (const wiring of [
    "AgentMemoryWiring",
    "registerAgentGraphTools",
    "attachGraphBoundPlanExecution",
    "buildPermissionMiddleware",
    "buildForegroundSafetyMiddleware",
    "resolveProviderConfig",
    "buildRegistry",
    "acquireRuntimeSession",
    "reconcileConfiguredChildExecutionBoundary",
    "sameExecutionBoundaryCapability",
  ])
    assert.match(
      agentRuntime,
      new RegExp(`\\b${wiring}\\b`, "u"),
      `${wiring} 应作为拆分边界被组合`,
    );
  for (const inline of [
    "new AtomicMemoryRuntime(",
    "new SqliteMemoryItemStore(",
    "new ExperienceFeedbackRuntime(",
    "new TaskExperienceRuntime(",
    "new ExecutionLearningRuntime(",
    "executionLearningHost(",
    "buildMemoryTriggerTools(",
    "createAgentGraphSupervisorTools(",
    "createAgentOutputTool(",
    "function buildPermissionMiddleware(",
    "function buildForegroundSafetyMiddleware(",
    "function computeHostApprovalDiff(",
    "function buildRegistry(",
    "function prepareBackgroundExecution(",
    "function acquireRuntimeSession(",
    "function reconcileConfiguredChildExecutionBoundary(",
    "function readInheritedRunSwarmAuthorization(",
  ])
    assert.equal(
      agentRuntime.includes(inline),
      false,
      `agent-runtime 不得重新内联 ${inline}；请走 agent-runtime-* 模块`,
    );
});
