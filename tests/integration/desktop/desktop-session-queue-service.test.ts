import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, JsonValue, RuntimeUserInput } from "@pico/protocol";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import { createTypedRuntimeRequest } from "../../../packages/protocol/src/index.js";
import type {
  DesktopConversationStateStoreLike,
  DesktopQueuedInput,
} from "../../../packages/pico-host/src/desktop-conversation-state.js";
import { DesktopSessionQueueService } from "../../../packages/pico-host/src/desktop-session-queue-service.js";
import { SessionAdmissionScheduler } from "../../../packages/pico-host/src/desktop-session-admission.js";

const textInput = (text: string): RuntimeUserInput => ({ kind: "text", text });

function createQueueHarness(options: { readonly activeRun?: JsonObject } = {}) {
  const store = new FakeQueueStore();
  const published: string[] = [];
  const starts: { sessionId: string; inputKey: string; runStartKey: string }[] = [];
  const steers: { workspacePath: string; runId: string; message: string }[] = [];
  const queue = new DesktopSessionQueueService({
    conversationStateStore: store,
    admission: new SessionAdmissionScheduler(),
    isOpen: () => true,
    requireTrustedSession: async () => "/canonical",
    normalizeUserInput: (value) => value,
    validateUserInput: async () => undefined,
    findActiveSessionRun: async () => options.activeRun,
    findActiveWorkspaceRun: async () => undefined,
    startSessionRun: async (_workspacePath, sessionId, _input, identity) => {
      starts.push({ sessionId, ...identity });
      return { runId: "run-started" };
    },
    steerRun: async (workspacePath, runId, message) => {
      steers.push({ workspacePath, runId, message });
      return { runId };
    },
    publishTranscriptUpdate: (workspacePath, sessionId) =>
      published.push(`${workspacePath}:${sessionId}`),
    listSessions: async () => ({ sessions: [] }),
    isGoalSettling: () => false,
    runStartKey: (source, key) => `${source}:${key}`,
  });
  return { queue, store, published, starts, steers };
}

class FakeQueueStore implements DesktopConversationStateStoreLike {
  readonly queued = new Map<string, DesktopQueuedInput[]>();
  readonly receipts = new Map<
    string,
    { requestFingerprint: string; result: { [key: string]: JsonValue } }
  >();
  readonly calls: string[] = [];

  async listWorkspaceQueued(workspacePath: string): Promise<DesktopQueuedInput[]> {
    return [...this.queued.values()].flat().filter((item) => item.workspacePath === workspacePath);
  }
  async listQueued(_workspacePath: string, sessionId: string): Promise<DesktopQueuedInput[]> {
    return this.queued.get(sessionId) ?? [];
  }
  async enqueue(): Promise<DesktopQueuedInput> {
    throw new Error("unused");
  }
  async removeQueued(workspacePath: string, queueId: string): Promise<void> {
    this.calls.push(`remove:${workspacePath}:${queueId}`);
    for (const [sessionId, items] of this.queued) {
      this.queued.set(
        sessionId,
        items.filter((item) => item.queueId !== queueId),
      );
    }
  }
  async updateQueued(
    workspacePath: string,
    sessionId: string,
    queueId: string,
    input: RuntimeUserInput,
  ): Promise<DesktopQueuedInput | undefined> {
    this.calls.push(`update:${workspacePath}:${sessionId}:${queueId}`);
    const items = this.queued.get(sessionId) ?? [];
    const existing = items.find((item) => item.queueId === queueId);
    if (!existing) return undefined;
    return { ...existing, input };
  }
  async removeQueuedForSession(
    workspacePath: string,
    sessionId: string,
    queueId: string,
  ): Promise<boolean> {
    this.calls.push(`remove-session:${workspacePath}:${sessionId}:${queueId}`);
    const items = this.queued.get(sessionId) ?? [];
    const next = items.filter((item) => item.queueId !== queueId);
    this.queued.set(sessionId, next);
    return next.length !== items.length;
  }
  async reorderQueued(
    _workspacePath: string,
    sessionId: string,
    queueIds: readonly string[],
  ): Promise<DesktopQueuedInput[] | undefined> {
    const items = this.queued.get(sessionId) ?? [];
    if (items.length !== queueIds.length) return undefined;
    const ordered = queueIds.map((id) => items.find((item) => item.queueId === id)!);
    this.queued.set(sessionId, ordered);
    return ordered;
  }
  async moveQueuedToNext(
    _workspacePath: string,
    sessionId: string,
    queueId: string,
  ): Promise<DesktopQueuedInput[] | undefined> {
    const items = this.queued.get(sessionId) ?? [];
    const target = items.find((item) => item.queueId === queueId);
    if (!target) return undefined;
    const ordered = [target, ...items.filter((item) => item.queueId !== queueId)];
    this.queued.set(sessionId, ordered);
    return ordered;
  }
  async clearQueued(): Promise<void> {
    this.calls.push("clear");
  }
  async getIdempotent(
    _workspacePath: string,
    key: string,
  ): Promise<{ requestFingerprint: string; result: { [key: string]: JsonValue } } | undefined> {
    return this.receipts.get(key);
  }
  async getFirstSendClaim(): Promise<undefined> {
    return undefined;
  }
  async claimFirstSend(): Promise<never> {
    throw new Error("unused");
  }
  async getRewindClaim(): Promise<undefined> {
    return undefined;
  }
  async claimRewind(): Promise<never> {
    throw new Error("unused");
  }
  async rememberIdempotent(
    _workspacePath: string,
    key: string,
    requestFingerprint: string,
    result: { [key: string]: JsonValue },
  ): Promise<void> {
    this.receipts.set(key, { requestFingerprint, result });
  }
}

function enqueue(
  store: FakeQueueStore,
  sessionId: string,
  queueId: string,
  input: RuntimeUserInput = textInput(queueId),
): DesktopQueuedInput {
  const item: DesktopQueuedInput = {
    queueId,
    workspacePath: "/workspace",
    sessionId,
    input,
    createdAt: store.queued.size + 1,
  };
  store.queued.set(sessionId, [...(store.queued.get(sessionId) ?? []), item]);
  return item;
}

test("queue update/remove/reorder/moveToNext route durable mutations and transcript reloads", async () => {
  const { queue, store, published } = createQueueHarness();
  enqueue(store, "s1", "q1");
  enqueue(store, "s1", "q2");

  const updated = await queue.updateQueuedInput(
    createTypedRuntimeRequest("session.queue.update", {
      workspacePath: "/workspace",
      sessionId: "s1",
      queueId: "q1",
      input: textInput("edited"),
    }).params,
  );
  assert.deepEqual(updated, {
    queuedInput: {
      queueId: "q1",
      sessionId: "s1",
      input: textInput("edited"),
      createdAt: 1,
    },
  });

  const removed = await queue.removeQueuedInput(
    createTypedRuntimeRequest("session.queue.remove", {
      workspacePath: "/workspace",
      sessionId: "s1",
      queueId: "q2",
    }).params,
  );
  assert.deepEqual(removed, { removed: true });
  await assert.rejects(
    queue.removeQueuedInput(
      createTypedRuntimeRequest("session.queue.remove", {
        workspacePath: "/workspace",
        sessionId: "s1",
        queueId: "q2",
      }).params,
    ),
    (error: unknown) => errorCode(error) === RUNTIME_ERROR_CODES.CONFLICT,
  );

  enqueue(store, "s1", "q3");
  const reordered = await queue.reorderQueuedInputs(
    createTypedRuntimeRequest("session.queue.reorder", {
      workspacePath: "/workspace",
      sessionId: "s1",
      queueIds: ["q3", "q1"],
    }).params,
  );
  assert.deepEqual(queuedIds(reordered), ["q3", "q1"]);

  const moved = await queue.moveQueuedInputToNext(
    createTypedRuntimeRequest("session.queue.moveToNext", {
      workspacePath: "/workspace",
      sessionId: "s1",
      queueId: "q1",
    }).params,
  );
  assert.deepEqual(queuedIds(moved), ["q1", "q3"]);
  assert.deepEqual(published, ["/canonical:s1", "/canonical:s1", "/canonical:s1", "/canonical:s1"]);
});

test("queue steer keeps receipts idempotent and rejects stale runs", async () => {
  const { queue, store, steers, published } = createQueueHarness({
    activeRun: { runId: "run-1", status: "running" },
  });
  enqueue(store, "s1", "q1");

  const params = createTypedRuntimeRequest("session.queue.steer", {
    workspacePath: "/workspace",
    sessionId: "s1",
    queueId: "q1",
    expectedRunId: "run-1",
  }).params;
  assert.deepEqual(await queue.steerQueuedInput(params), {
    removed: true,
    run: { runId: "run-1" },
  });
  assert.deepEqual(steers, [{ workspacePath: "/canonical", runId: "run-1", message: "q1" }]);
  assert.equal(store.queued.get("s1")?.length, 0);
  assert.ok(store.receipts.size === 1);

  // Retry reuses the durable receipt without delivering the steer again.
  assert.deepEqual(await queue.steerQueuedInput(params), {
    removed: true,
    run: { runId: "run-1" },
  });
  assert.equal(steers.length, 1);
  assert.equal(published.length, 2);

  const stale = createQueueHarness({ activeRun: { runId: "run-2", status: "running" } });
  enqueue(stale.store, "s2", "q2");
  await assert.rejects(
    stale.queue.steerQueuedInput(
      createTypedRuntimeRequest("session.queue.steer", {
        workspacePath: "/workspace",
        sessionId: "s2",
        queueId: "q2",
        expectedRunId: "run-1",
      }).params,
    ),
    (error: unknown) => errorCode(error) === RUNTIME_ERROR_CODES.CONFLICT,
  );
  assert.equal(stale.store.queued.get("s2")?.length, 1);
});

test("queue consumption starts a Run for the next queued input with a queue identity", async () => {
  const { queue, store, starts } = createQueueHarness();
  enqueue(store, "s1", "q1", textInput("hello"));

  assert.equal(await queue.consumeNextQueued("/workspace", "s1"), true);
  assert.deepEqual(starts, [{ sessionId: "s1", inputKey: "q1", runStartKey: "queue:q1" }]);
  assert.equal(store.queued.get("s1")?.length, 0);
  assert.ok(store.calls.includes("remove:/workspace:q1"));
});

test("queue consumption with an active Run leaves the input queued", async () => {
  const { queue, store, starts } = createQueueHarness({
    activeRun: { runId: "run-1", status: "running" },
  });
  enqueue(store, "s1", "q1");

  assert.equal(await queue.consumeNextQueued("/workspace", "s1"), true);
  assert.equal(starts.length, 0);
  assert.equal(store.queued.get("s1")?.length, 1);
});

test("workspace drain consumes the earliest queued input across Sessions", async () => {
  const { queue, store, starts } = createQueueHarness();
  enqueue(store, "s1", "q1");
  enqueue(store, "s2", "q2");

  assert.equal(await queue.consumeWorkspaceQueued("/workspace"), true);
  assert.deepEqual(starts, [{ sessionId: "s1", inputKey: "q1", runStartKey: "queue:q1" }]);
});

function queuedIds(value: JsonValue): string[] {
  if (typeof value !== "object" || value === null || !("queuedInputs" in value)) {
    throw new TypeError("Expected queuedInputs");
  }
  const items = value.queuedInputs;
  if (!Array.isArray(items)) throw new TypeError("Expected queuedInputs array");
  return items.map((item) => {
    if (typeof item !== "object" || item === null || !("queueId" in item)) {
      throw new TypeError("Expected queueId");
    }
    return String(item.queueId);
  });
}

function errorCode(error: unknown): string | undefined {
  return error instanceof RuntimeProtocolError ? error.code : undefined;
}
