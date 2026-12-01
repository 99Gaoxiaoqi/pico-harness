import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeNotification } from "@pico/protocol";
import { emptyData, type AppData } from "../../../apps/desktop/src/renderer/model.js";
import {
  applyRuntimeNotification,
  type RuntimeNotificationContext,
} from "../../../apps/desktop/src/renderer/runtime-notification.js";

const workspacePath = "/workspace";
const context: RuntimeNotificationContext = {
  workspacePath,
  isTerminalRun: () => false,
};

function event(
  topic: string,
  payload: Record<string, unknown> = {},
  scope: Record<string, unknown> = { workspacePath, sessionId: "session", runId: "run" },
  at = 1_000,
): RuntimeNotification {
  return { topic, payload, scope, at, eventId: `event-${topic}` } as RuntimeNotification;
}

function state(overrides: Partial<AppData> = {}): AppData {
  return { ...emptyData, ...overrides };
}

const activeRun = {
  id: "run",
  workspacePath,
  sessionId: "session",
  description: "运行",
  status: "running",
  startedAt: 1,
  updatedAt: 1,
};

test("approval events upsert idempotently and ignore terminal runs", () => {
  const approvalEvent = event("approval.requested", {
    approvalId: "approval-1",
    runId: "run",
    request: {
      kind: "tool",
      title: "执行命令",
      detail: "rm -rf build",
      risk: "high",
      toolName: "bash",
      args: '{"command":"rm -rf build"}',
      providerCallId: "call-1",
    },
  });
  const once = applyRuntimeNotification(state(), approvalEvent, context);
  assert.equal(once.data.approvals.length, 1);
  const twice = applyRuntimeNotification(once.data, approvalEvent, context);
  assert.equal(twice.data.approvals.length, 1, "重复重放不得累积审批卡片");

  const terminal = applyRuntimeNotification(state(), approvalEvent, {
    ...context,
    isTerminalRun: (runId) => runId === "run",
  });
  assert.equal(terminal.data.approvals.length, 0, "终态运行的迟到审批不得回填");
});

test("run lifecycle folds streaming output, run state, and hydration effects", () => {
  const data = state({
    runs: [activeRun],
    conversations: {
      session: {
        workspacePath,
        sessionId: "session",
        queuedCount: 0,
        items: [
          { id: "thinking", kind: "thinking", text: "…", streaming: true },
          { id: "answer", kind: "assistantMessage", text: "…", streaming: true },
          { id: "user", kind: "userMessage", text: "继续" },
        ],
      },
    },
  });
  const key = JSON.stringify([workspacePath, "session"]);
  const started = applyRuntimeNotification(
    { ...data, conversations: { [key]: data.conversations["session"]! } },
    event("run.started", { run: { runId: "run", description: "新一轮", status: "running" } }),
    context,
  );
  const conversation = started.data.conversations[key]!;
  assert.deepEqual(
    conversation.items.map((item) => item.kind),
    ["userMessage"],
    "开始新回合时只清除仍处于流式的模型输出",
  );
  assert.equal(started.data.runs[0]?.id, "run");
  assert.deepEqual(started.effects, [
    { kind: "mark-terminal-runs", runs: [started.data.runs[0]] },
    { kind: "hydrate-session", sessionId: "session" },
  ]);

  const finished = applyRuntimeNotification(started.data, event("run.finished"), context);
  assert.deepEqual(finished.effects, [{ kind: "hydrate-session", sessionId: "session" }]);
});

test("config.updated emits capability/provider reloads and a workspace hydrate", () => {
  const base = state();
  const folded = applyRuntimeNotification(
    base,
    event("config.updated", { capabilities: ["skills", "mcp"], providerIds: ["p1"] }),
    context,
  );
  assert.deepEqual(folded.effects, [
    { kind: "reload-capabilities", skills: true, mcp: true },
    { kind: "reload-provider-config" },
    { kind: "hydrate-workspace" },
  ]);
  assert.equal(folded.data, base, "配置通知只调度刷新，不直接改数据");
});

test("memory and batched-session topics map to the same refresh effects as before", () => {
  assert.deepEqual(
    applyRuntimeNotification(state(), event("memory.learning.changed"), context).effects,
    [{ kind: "bump-execution-learning-revision" }, { kind: "refresh-memory" }],
  );
  assert.deepEqual(
    applyRuntimeNotification(state(), event("memory.changed", { entityType: "settings" }), context)
      .effects,
    [{ kind: "reload-user-memory-settings" }],
  );
  assert.deepEqual(applyRuntimeNotification(state(), event("plan.updated"), context).effects, [
    { kind: "hydrate-session", sessionId: "session" },
  ]);
  assert.deepEqual(applyRuntimeNotification(state(), event("unknown.topic"), context).effects, []);
});

test("provider retry only applies while the matching run is active", () => {
  const retryPayload = {
    phase: "scheduled",
    failedAttempt: 1,
    nextAttempt: 2,
    maxAttempts: 3,
    delayMs: 1_000,
    errorCategory: "request_failed",
  };
  const inactive = applyRuntimeNotification(
    state(),
    event("run.providerRetry", retryPayload),
    context,
  );
  assert.equal(Object.keys(inactive.data.providerRetries).length, 0, "无活跃运行时不生成重试态");

  const active = applyRuntimeNotification(
    state({ runs: [activeRun] }),
    event("run.providerRetry", retryPayload),
    context,
  );
  assert.equal(Object.keys(active.data.providerRetries).length, 1);
});
