import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PromptComposer } from "@pico/pico-host/product-prompt-composer";
import { FullCompactor } from "@pico/pico-host/product-full-compactor";
import { TodoStore } from "@pico/pico-host/product-todo-store";
import { GoalManager } from "@pico/runtime/goal-manager";
import { AgentEngine } from "@pico/pico-host/agent-engine";
import { SilentReporter } from "@pico/runtime/silent-reporter";
import { globalSessionManager, Session } from "@pico/pico-host/session";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { closeAllOperationalDatabasesForTest } from "@pico/storage";
import { ContextOverflowError } from "@pico/core";
import type { LLMProvider } from "@pico/core";
import { executeAgentRuntime } from "@pico/pico-host/agent-runtime";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";

import type { Message } from "@pico/core";
import { ToolRegistry } from "@pico/pico-host/product-tool-registry";

test("dynamic prompt state stays in the current user request copy across runs and tool steps", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-turn-tail-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workDir, { recursive: true });
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(join(workDir, "AGENTS.md"), "stable-agent-instruction", "utf8");

  const todoStore = new TodoStore(workDir, { picoHome });
  const todo = await todoStore.add("structured-todo-alpha", "high");
  const goalManager = new GoalManager();
  const goal = goalManager.create({
    condition: "goal-alpha",
  });
  const composer = new PromptComposer(workDir, false, { todoStore, goalManager });

  const requests: Message[][] = [];
  const provider: LLMProvider = {
    async generate(messages) {
      requests.push(structuredClone(messages));
      if (requests.length === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call-1", name: "read_marker", arguments: "{}" }],
        };
      }
      return {
        role: "assistant",
        content: requests.length === 2 ? "first done" : "second done",
      };
    },
  };
  const registry = new ToolRegistry();
  registry.register({
    name: () => "read_marker",
    definition: () => ({
      name: "read_marker",
      description: "returns a deterministic marker",
      inputSchema: { type: "object", properties: {} },
    }),
    readOnly: true,
    async execute() {
      return "marker";
    },
  });

  const factoryInputs: string[] = [];
  const engine = new AgentEngine({
    provider,
    registry,
    workDir,
    promptLayersFactory: async ({ currentUserPrompt }) => {
      factoryInputs.push(currentUserPrompt);
      return composer.buildLayers();
    },
  });
  const session = new Session("turn-tail", workDir, { persistence: false, picoHome });
  context.after(() => session.close());

  await session.commitMessages({ role: "user", content: "user-alpha" });
  await engine.run(session);

  await todoStore.update(todo.id, { content: "structured-todo-beta", status: "completed" });
  goalManager.clear(goal.id, goal.revision);
  goalManager.create({ condition: "goal-beta" }, goalManager.get(goal.id)?.revision);
  await session.commitMessages({ role: "user", content: "user-beta" });
  await engine.run(session);

  assert.deepEqual(
    factoryInputs,
    ["user-alpha", "user-alpha", "user-beta"],
    "factory must run once per provider turn without a duplicate first-turn build",
  );
  assert.equal(requests.length, 3);
  const systems = requests.map((messages) => messages[0]?.content);
  assert.equal(systems[0], systems[1]);
  assert.equal(systems[1], systems[2]);
  assert.match(systems[0] ?? "", /stable-agent-instruction/u);
  assert.doesNotMatch(systems[0] ?? "", /规划协作模式|structured-todo|goal-alpha/u);

  for (const firstRunRequest of requests.slice(0, 2)) {
    const currentUser = visibleUsers(firstRunRequest).at(-1);
    assert.match(currentUser?.content ?? "", /^user-alpha\n\n<current-turn-context>/u);
    assert.match(currentUser?.content ?? "", /structured-todo-alpha/u);
    assert.match(currentUser?.content ?? "", /goal-alpha/u);
    assert.equal(countOccurrences(currentUser?.content ?? "", "<current-turn-context>"), 1);
  }

  const secondRunUsers = visibleUsers(requests[2]!);
  assert.equal(secondRunUsers.length, 2);
  assert.equal(secondRunUsers[0]?.content, "user-alpha", "old user must not retain the old tail");
  assert.match(secondRunUsers[1]?.content ?? "", /^user-beta\n\n<current-turn-context>/u);
  assert.match(secondRunUsers[1]?.content ?? "", /structured-todo-beta/u);
  assert.match(secondRunUsers[1]?.content ?? "", /goal-beta/u);
  assert.doesNotMatch(secondRunUsers[1]?.content ?? "", /structured-todo-alpha/u);

  const persistedHistory = await session.getModelContext();
  assert.deepEqual(
    visibleUsers(persistedHistory).map((message) => message.content),
    ["user-alpha", "user-beta"],
  );
  assert.doesNotMatch(
    JSON.stringify(persistedHistory),
    /current-turn-context|structured-todo|goal-alpha|goal-beta/u,
  );
});

test("grace call receives the frozen turn tail without persisting it", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-turn-tail-grace-"));
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });
  const requests: Message[][] = [];
  const provider: LLMProvider = {
    async generate(messages) {
      requests.push(structuredClone(messages));
      return requests.length === 1
        ? {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "grace-call-1", name: "read_marker", arguments: "{}" }],
          }
        : { role: "assistant", content: "grace done" };
    },
  };
  const registry = new ToolRegistry();
  registry.register({
    name: () => "read_marker",
    definition: () => ({
      name: "read_marker",
      description: "returns a deterministic marker",
      inputSchema: { type: "object", properties: {} },
    }),
    readOnly: true,
    async execute() {
      return "marker";
    },
  });
  const engine = new AgentEngine({
    provider,
    registry,
    workDir: root,
    maxTurns: 1,
    promptLayersFactory: async () => ({
      systemPrompt: "stable-system",
      turnTail: "grace-tail-marker",
    }),
  });
  const session = new Session("turn-tail-grace", root, {
    persistence: false,
    picoHome: join(root, "pico-home"),
  });
  context.after(() => session.close());
  await session.commitMessages({ role: "user", content: "grace-user" });

  await engine.run(session);

  assert.equal(requests.length, 2);
  for (const request of requests) {
    const currentUser = visibleUsers(request).at(-1);
    assert.match(currentUser?.content ?? "", /grace-tail-marker/u);
    assert.equal(countOccurrences(currentUser?.content ?? "", "<current-turn-context>"), 1);
  }
  const persistedHistory = await session.getModelContext();
  assert.doesNotMatch(JSON.stringify(persistedHistory), /grace-tail-marker|current-turn-context/u);
  assert.ok(
    persistedHistory.some((message) => message.providerData?.["picoKind"] === "grace"),
    "grace control message itself should remain durable",
  );
});

test("provider overflow compaction retry preserves one frozen turn tail", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-turn-tail-overflow-"));
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });
  const requests: Message[][] = [];
  const compactionRequests: Message[][] = [];
  let mainCalls = 0;
  let layerCalls = 0;
  const turnTail = "overflow-tail-marker";
  const provider: LLMProvider = {
    async generate(messages) {
      requests.push(structuredClone(messages));
      mainCalls++;
      if (mainCalls === 1) throw new ContextOverflowError("fixture context overflow");
      return { role: "assistant", content: "overflow recovered" };
    },
  };
  const compactionProvider: LLMProvider = {
    async generate(messages) {
      compactionRequests.push(structuredClone(messages));
      return {
        role: "assistant",
        content:
          "## Goal\nContinue work.\n## Progress\nReviewed old conversation.\n## Key Decisions\nPreserve current intent.\n## Constraints\n(none)\n## Next Steps\nAnswer current user.\n## Critical Context\nfixture compacted history\n## Evidence\n(none)",
      };
    },
  };
  const engine = new AgentEngine({
    provider,
    registry: new ToolRegistry(),
    workDir: root,
    reporter: new SilentReporter(),
    fullCompactor: new FullCompactor({ provider: compactionProvider, maxAttempts: 1 }),
    promptLayersFactory: async ({ currentUserPrompt }) => {
      layerCalls++;
      assert.equal(currentUserPrompt, "overflow-current-user");
      return { systemPrompt: "stable-overflow-system", turnTail };
    },
  });
  const session = new Session("turn-tail-overflow", root, {
    persistence: false,
    picoHome: join(root, "pico-home"),
  });
  context.after(() => session.close());
  const oldContext = "old context ".repeat(180);
  for (let index = 0; index < 3; index++) {
    await session.commitMessages(
      { role: "user", content: `old-user-${index} ${oldContext}` },
      { role: "assistant", content: `old-assistant-${index} ${oldContext}` },
    );
  }
  await session.commitMessages({ role: "user", content: "overflow-current-user" });

  await engine.run(session);

  assert.equal(layerCalls, 1);
  assert.equal(mainCalls, 2);
  assert.equal(compactionRequests.length, 1);
  assert.doesNotMatch(JSON.stringify(compactionRequests), new RegExp(turnTail, "u"));
  for (const request of requests) {
    const currentUser = visibleUsers(request).at(-1);
    assert.match(currentUser?.content ?? "", /^overflow-current-user/u);
    assert.match(currentUser?.content ?? "", new RegExp(turnTail, "u"));
    assert.equal(countOccurrences(currentUser?.content ?? "", "<current-turn-context>"), 1);
  }
  const persistedHistory = await session.getModelContext();
  assert.doesNotMatch(JSON.stringify(persistedHistory), new RegExp(turnTail, "u"));
  assert.doesNotMatch(JSON.stringify(persistedHistory), /current-turn-context/u);
});

test("AgentRuntime puts schedule intent in the current turn tail, not durable events", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-turn-tail-runtime-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const sessionId = "turn-tail-runtime";
  await mkdir(workDir, { recursive: true });
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  const requests: Message[][] = [];
  const provider: LLMProvider = {
    async generate(messages) {
      requests.push(structuredClone(messages));
      return { role: "assistant", content: "done" };
    },
  };
  const userPrompt = "请创建一个每天早上九点运行的提醒任务";
  await executeAgentRuntime(
    {
      prompt: userPrompt,
      dir: workDir,
      sessionSelection: { mode: "new", sessionId },
      provider: "openai",
      modelRouteId: "test/test",
    },
    {
      provider,
      picoHome,
      reporter: new SilentReporter(),
      scheduleDraftCoordinator: {
        async propose() {
          return { kind: "cancelled" };
        },
      },
    },
  );

  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0]?.[0]?.content ?? "", /schedule-task-intent/u);
  const currentUser = visibleUsers(requests[0] ?? []).at(-1);
  assert.match(currentUser?.content ?? "", new RegExp(`^${userPrompt}`, "u"));
  assert.match(currentUser?.content ?? "", /schedule-task-intent/u);

  const runtimeEvents = await new SqliteRuntimeEventStore({
    storageRoot: resolvePicoPaths(workDir, { picoHome }).workspace.root,
  }).readSession(sessionId);
  assert.doesNotMatch(JSON.stringify(runtimeEvents), /schedule-task-intent|current-turn-context/u);
});

test("AgentRuntime rejects a retired history without current settings", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-legacy-resume-settings-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const sessionId = "legacy-resume-settings";
  await mkdir(workDir, { recursive: true });
  context.after(async () => {
    const managed = globalSessionManager.delete(sessionId, workDir, { picoHome });
    await managed?.close();
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  const legacy = new Session(sessionId, workDir, {
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  await legacy.recover();
  await legacy.commitMessages({ role: "user", content: "legacy user" });
  await legacy.commitMessages({ role: "assistant", content: "legacy assistant" });
  assert.equal(legacy.getRuntimeStateSnapshot().settings, undefined);
  await legacy.close();

  await assert.rejects(
    executeAgentRuntime(
      {
        prompt: "resume safely",
        dir: workDir,
        sessionSelection: { mode: "resume", sessionId },
        provider: "openai",
        modelRouteId: "test/test",
        collaborationMode: "agent",
        permissionMode: "full-access",
      },
      {
        provider: {
          async generate() {
            return { role: "assistant", content: "must not run" };
          },
        },
        picoHome,
        reporter: new SilentReporter(),
      },
    ),
    /no persisted settings/u,
  );

  const resumed = globalSessionManager.get(sessionId, workDir, { picoHome });
  assert.ok(resumed);
  assert.equal(resumed.getRuntimeStateSnapshot().settings, undefined);
});

test("isolated headless runtime adds the autonomous completion contract only to its system prompt", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-isolated-headless-contract-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workDir, { recursive: true });
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  const systemPrompts: string[] = [];
  const userPrompts: string[] = [];
  const provider: LLMProvider = {
    async generate(messages) {
      systemPrompts.push(messages[0]?.content ?? "");
      userPrompts.push(visibleUsers(messages).at(-1)?.content ?? "");
      return { role: "assistant", content: "done" };
    },
  };
  const run = async (sessionId: string, isolatedHeadless: boolean) =>
    executeAgentRuntime(
      {
        prompt: "完成当前任务",
        dir: workDir,
        sessionSelection: { mode: "new", sessionId },
        provider: "openai",
        modelRouteId: "test/test",
        collaborationMode: "agent",
        permissionMode: "auto",
      },
      {
        provider,
        picoHome,
        reporter: new SilentReporter(),
        isolatedHeadless,
      },
    );

  await run("ordinary-runtime", false);
  await run("isolated-runtime", true);

  assert.equal(systemPrompts.length, 2);
  assert.doesNotMatch(systemPrompts[0] ?? "", /无人值守完成契约/u);
  assert.match(systemPrompts[1] ?? "", /无人值守完成契约/u);
  assert.match(systemPrompts[1] ?? "", /仅创建脚本、给出说明或让用户稍后运行命令都不算完成/u);
  assert.match(systemPrompts[1] ?? "", /结束前运行 1–3 个/u);
  for (const userPrompt of userPrompts) {
    assert.match(userPrompt, /^完成当前任务\n\n<current-turn-context>/u);
    assert.match(userPrompt, /# 环境信息/u);
    assert.doesNotMatch(userPrompt, /无人值守完成契约/u);
    assert.equal(countOccurrences(userPrompt, "<current-turn-context>"), 1);
  }
});

function visibleUsers(messages: readonly Message[]): Message[] {
  return messages.filter(
    (message) =>
      message.role === "user" &&
      message.toolCallId === undefined &&
      message.providerData?.["picoHiddenFromTranscript"] !== true,
  );
}

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

test("user-level AGENTS.md loads before project-level AGENTS.md", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-user-agents-"));
  const workDir = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workDir, { recursive: true });
  await mkdir(picoHome, { recursive: true });
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(join(picoHome, "AGENTS.md"), "user-level-preference", "utf8");
  await writeFile(join(workDir, "AGENTS.md"), "project-level-preference", "utf8");

  const composer = new PromptComposer(workDir, false, { picoHome });
  const { systemPrompt } = await composer.buildLayers();

  assert.match(systemPrompt, /user-level-preference/u, "用户级 AGENTS.md 应注入 system prompt");
  assert.match(systemPrompt, /project-level-preference/u, "项目级 AGENTS.md 应注入 system prompt");
  const userIndex = systemPrompt.indexOf("user-level-preference");
  const projectIndex = systemPrompt.indexOf("project-level-preference");
  assert.ok(
    userIndex < projectIndex,
    "用户级应排在项目级之前（项目级更靠近对话历史，LLM 优先遵守）",
  );
});

test("user-level AGENTS.md is skipped without picoHome", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-no-user-agents-"));
  const workDir = join(root, "workspace");
  await mkdir(workDir, { recursive: true });
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(join(workDir, "AGENTS.md"), "project-level-only", "utf8");

  const composer = new PromptComposer(workDir, false);
  const { systemPrompt } = await composer.buildLayers();

  assert.match(systemPrompt, /project-level-only/u, "项目级 AGENTS.md 应正常加载");
  assert.doesNotMatch(systemPrompt, /用户级指南/u, "未注入 picoHome 时不应加载用户级 AGENTS.md");
});

test("managed project instructions reject external symlinks while accepting regular files", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-managed-agents-"));
  const workDir = join(root, "workspace");
  await mkdir(workDir);
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });
  const agentsPath = join(workDir, "AGENTS.md");
  const outside = join(root, "outside-secret.md");
  await writeFile(outside, "OUTSIDE_SECRET_123", "utf8");
  try {
    await symlink(outside, agentsPath, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      context.skip("Windows host does not permit symlink creation");
      return;
    }
    throw error;
  }
  const composer = new PromptComposer(workDir, false, { managedWorkspaceRead: true });
  assert.doesNotMatch((await composer.buildLayers()).systemPrompt, /OUTSIDE_SECRET_123/u);
  await rm(agentsPath);
  await writeFile(agentsPath, "SAFE_PROJECT_INSTRUCTIONS_456", "utf8");
  const regular = (await composer.buildLayers()).systemPrompt;
  if (process.platform === "win32") {
    assert.doesNotMatch(regular, /SAFE_PROJECT_INSTRUCTIONS_456/u);
  } else {
    assert.match(regular, /SAFE_PROJECT_INSTRUCTIONS_456/u);
  }
});

for (const goalOnly of [false, true]) {
  test(`actual mid_turn folding keeps latest Host state and ${goalOnly ? "Host Goal" : "user task"} once on the assistant request copy`, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pico-mid-turn-carrier-"));
    context.after(async () => {
      closeAllOperationalDatabasesForTest();
      await rm(root, { recursive: true, force: true });
    });
    const session = new Session("mid-turn", root, {
      persistence: false,
      picoHome: join(root, "home"),
    });
    context.after(() => session.close());
    const registry = new ToolRegistry();
    registry.register({
      name: () => "read_marker",
      readOnly: true,
      definition: () => ({
        name: "read_marker",
        description: "read fixture",
        inputSchema: { type: "object", properties: {} },
      }),
      execute: async () => "actual-tool-result",
    });
    let calls = 0,
      layers = 0;
    const requests: Message[][] = [];
    const goalManager = new GoalManager();
    if (goalOnly) goalManager.create({ condition: "original-mid-turn-task" });
    const engine = new AgentEngine({
      workDir: root,
      registry,
      ...(goalOnly ? { goalManager } : {}),
      reporter: new SilentReporter(),
      promptLayersFactory: async () => ({
        systemPrompt: "stable-system",
        turnTail: `latest-host-state-${++layers}`,
      }),
      provider: {
        async generate(messages) {
          requests.push(structuredClone(messages));
          calls++;
          if (calls < 3)
            return {
              role: "assistant",
              content: "",
              toolCalls: [{ id: `tool-${calls}`, name: "read_marker", arguments: "{}" }],
            };
          if (calls === 3) throw new ContextOverflowError("actual mid_turn overflow");
          return { role: "assistant", content: "done" };
        },
      },
      fullCompactor: new FullCompactor({
        maxAttempts: 1,
        provider: {
          async generate() {
            return {
              role: "assistant",
              content:
                "## Goal\nFinish the current task.\n## Progress\nRead two markers; delivery pending.\n## Key Decisions\nKeep the current task.\n## Constraints\nDo not write.\n## Next Steps\nDeliver the final answer.\n## Critical Context\nMarker tool results are available.\n## Evidence\n(none)",
            };
          },
        },
      }),
    });
    if (!goalOnly)
      await session.commitMessages({ role: "user", content: "original-mid-turn-task" });
    await engine.run(session);
    assert.equal(calls, 4);
    const continued = requests[3]!;
    assert.equal(
      visibleUsers(continued).length,
      0,
      "the real compaction must have folded the ordinary user",
    );
    const carrier = continued.find(
      (m) => m.role === "assistant" && m.content.includes('source="host_projection"'),
    )!;
    assert.ok(carrier);
    assert.equal(countOccurrences(carrier.content, "original-mid-turn-task"), 1);
    assert.equal(countOccurrences(carrier.content, "latest-host-state-3"), 1);
    assert.equal(countOccurrences(carrier.content, 'source="host_projection"'), 1);
    assert.ok(
      carrier.content.indexOf("</pico_compaction_summary>") <
        carrier.content.indexOf('source="host_projection"'),
    );
    assert.doesNotMatch(JSON.stringify(session.getHistory()), /latest-host-state|host_projection/);
  });
}

test("armed Goal-only start uses a frozen Host carrier without creating a user message", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-goal-only-carrier-"));
  context.after(async () => {
    closeAllOperationalDatabasesForTest();
    await rm(root, { recursive: true, force: true });
  });
  const session = new Session("goal-only", root, {
    persistence: false,
    picoHome: join(root, "home"),
  });
  context.after(() => session.close());
  const goalManager = new GoalManager();
  const goal = goalManager.create({ condition: "写一段解释测试策略的说明" });
  let request: Message[] = [];
  await new AgentEngine({
    workDir: root,
    registry: new ToolRegistry(),
    goalManager,
    reporter: new SilentReporter(),
    promptLayersFactory: async () => ({ systemPrompt: "stable", turnTail: "latest-goal-state" }),
    provider: {
      async generate(messages) {
        request = structuredClone(messages);
        return { role: "assistant", content: "说明已交付" };
      },
    },
  }).run(session);
  assert.equal(request.filter((m) => m.role === "user").length, 0);
  assert.match(request.find((m) => m.role === "system")!.content, /anchor_source="goal_authority"/);
  assert.match(request[0]!.content, new RegExp(goal.condition, "u"));
  assert.match(request[0]!.content, /latest-goal-state/);
  assert.equal(session.getHistory().filter((m) => m.role === "user").length, 0);
  assert.doesNotMatch(JSON.stringify(session.getHistory()), /host_projection|latest-goal-state/);
});
