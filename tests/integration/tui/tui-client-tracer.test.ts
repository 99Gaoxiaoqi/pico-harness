import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeNotification,
  TRANSCRIPT_PROJECTOR_VERSION,
  type RuntimeNotification,
  type RuntimeNotificationMap,
  type RuntimeNotificationTopic,
  type RuntimeSessionSubscriptionFrame,
} from "@pico/protocol";
import { TranscriptEventStore } from "@pico/transcript-replica/transcript-event-store";
import { DaemonEventReporter } from "@pico/cli/tui/daemon-event-reporter";
import { transcriptEventsFromRuntimeItems } from "@pico/cli/tui/transcript-item-hydration";
import {
  ClientSessionRuntime,
  type DaemonSessionClient,
} from "@pico/cli/tui/client-session-runtime";
import { TuiReporter } from "@pico/cli/tui/tui-reporter";
import type { ApprovalNotice } from "@pico/pico-host/global-approval-manager";
import type { PlanControlNotice } from "@pico/cli/tui/plan-control-notice";
import { resolveApprovalActionVia, resolvePlanControlAction } from "@pico/cli/tui/approval-dialogs";
import { FilePendingSendStore } from "@pico/cli/tui/pending-send-store";

/**
 * 3-D Phase 2 TUI 客户端 tracer：驱动组件层之下（无 Ink）——
 * DaemonEventReporter（通知→TuiReporter 投影）、transcript 转换器、
 * ClientSessionRuntime 客户端环（fake client 全链路）。
 */

function notification(
  topic: RuntimeNotificationTopic,
  scope: Record<string, string>,
  payload: Record<string, unknown>,
  runId = "run_1",
): RuntimeNotification {
  return createRuntimeNotification({
    topic,
    scope: { workspacePath: "C:\\ws", runId, ...scope },
    resourceVersion: 1,
    at: 1,
    payload: payload as Parameters<typeof createRuntimeNotification>[0]["payload"],
  }) as RuntimeNotification;
}

test("daemon event reporter: durable run lifecycle drives TuiReporter", () => {
  const reporter = new TuiReporter();
  let runningChanges = 0;
  const adapter = new DaemonEventReporter({
    reporter,
    onRunStateChanged: () => {
      runningChanges += 1;
    },
  });

  adapter.handleNotification(
    notification("run.started", {}, { run: { runId: "run_1", status: "running" } }),
  );
  assert.equal(adapter.running, true);
  adapter.handleNotification(
    notification("run.finished", {}, { run: { runId: "run_1", status: "succeeded" } }),
  );
  assert.equal(adapter.running, false);
  assert.ok(runningChanges >= 2, "running 状态变化应透传");
});

test("daemon event reporter: cancelled run drives onInterrupted; approval events pass through", () => {
  const reporter = new TuiReporter();
  const approvals: RuntimeNotificationMap["approval.requested"][] = [];
  const adapter = new DaemonEventReporter({
    reporter,
    onApprovalRequested: (payload) => {
      approvals.push(payload);
    },
  });
  adapter.handleNotification(
    notification("run.started", {}, { run: { runId: "run_9", status: "running" } }, "run_9"),
  );
  adapter.handleNotification(
    notification("run.finished", {}, { run: { runId: "run_9", status: "cancelled" } }, "run_9"),
  );
  assert.equal(adapter.running, false, "取消也应结束活跃态");

  adapter.handleNotification(
    notification(
      "approval.requested",
      {},
      {
        approvalId: "ap_1",
        runId: "run_9",
        request: { toolName: "bash", args: "rm -rf", title: "高危命令" },
      },
      "run_9",
    ),
  );
  assert.equal(approvals.length, 1);
});

test("daemon event reporter: an older terminal cannot clear a newer overlapping run", () => {
  // wake 触发的 run 经订阅以普通 run.started 到达（daemon 侧协调器已随会话宿主），
  // 客户端只需按生命周期渲染——排队链可能先看到 B.started，
  // 再看到 A.finished；此时 A 的旧终态不能收口 B。
  const reporter = new TuiReporter();
  const runningStates: boolean[] = [];
  const adapter = new DaemonEventReporter({
    reporter,
    onRunStateChanged: (running) => runningStates.push(running),
  });

  const started = (runId: string): RuntimeNotification =>
    notification("run.started", {}, { run: { runId, status: "running" } }, runId);
  const finished = (runId: string): RuntimeNotification =>
    notification("run.finished", {}, { run: { runId, status: "succeeded" } }, runId);

  adapter.handleNotification(started("run_a"));
  // 重叠 started（排队链 B 先于 A 终态启动）：跟踪最新 runId——/interrupt 打对
  // 目标（对抗评审 P2 修复后的新语义，此前忽略导致 B 全程失跟踪）。
  adapter.handleNotification(started("run_b"));
  assert.equal(adapter.running, true);
  assert.equal(adapter.activeRunId, "run_b", "重叠 started 应跟踪最新 run");

  adapter.handleNotification(finished("run_a"));
  assert.equal(adapter.running, true, "A 的旧终态不得清掉 B");
  assert.equal(adapter.activeRunId, "run_b");

  adapter.handleNotification(finished("run_b"));
  assert.equal(adapter.running, false);

  // wake 触发的新 run（无用户输入，daemon 侧发起）。
  adapter.handleNotification(started("run_c"));
  assert.equal(adapter.running, true, "背靠背新 run 应重新进入活跃态");
  assert.equal(adapter.activeRunId, "run_c");
  adapter.handleNotification(finished("run_c"));

  // true→false→true→false 两轮完整生命周期。
  assert.deepEqual(
    runningStates,
    [true, false, true, false],
    "每个 run 的起止都应驱动 running 相位",
  );
});

test("transcript item hydration: RPC items convert into a projectable transcript", () => {
  const events = transcriptEventsFromRuntimeItems(
    [
      { id: "i1", kind: "userMessage", content: "帮我跑测试" },
      { id: "i2", kind: "assistantMessage", content: "好的" },
      {
        id: "i3",
        kind: "tool",
        name: "bash",
        args: "npm test",
        status: "success",
        summary: "exit 0",
        data: {
          toolCallId: "tool-call-i3",
          providerCallId: "provider-call-i3",
          entryId: "i3",
        },
        result: {
          version: 1,
          toolCallId: "tool-call-i3",
          toolName: "bash",
          status: "succeeded",
          rawSizeBytes: 6,
          sha256: "a".repeat(64),
          deliveryTruncated: false,
          projection: {
            version: 1,
            mode: "full",
            text: "exit 0",
            strategy: "complete",
            truncated: false,
          },
        },
      },
      {
        id: "i4",
        kind: "runBoundary",
        runId: "run-i4",
        status: "succeeded",
        startedAt: 1,
        finishedAt: 2,
      },
      { id: "i5", kind: "subagent", title: "扫描模块", state: "done" },
      {
        id: "goal-terminal:g1",
        kind: "goal",
        title: "登录测试通过",
        state: "achieved",
        detail: "集成验证通过",
        data: {
          goalId: "g1",
          iterations: 2,
          maxIterations: 50,
          tokensUsed: 1200,
          tokenBudget: 3000,
        },
      },
    ],
    "s1",
  );
  assert.equal(events.length, 7, "终态 Goal 保留，终态工具水化为起止两个事件");
  const store = new TranscriptEventStore({ initialEvents: events });
  const goal = store.getProjection().entries.find(({ entry }) => entry.kind === "goal")?.entry;
  assert.ok(goal && goal.kind === "goal");
  assert.equal(goal.title, "登录测试通过");
  assert.equal(goal.state, "achieved");
  assert.equal(goal.data?.tokensUsed, 1200);
  const kinds = store.getProjection().entries.map(({ entry }) => entry.kind);
  assert.deepEqual([...new Set(kinds)].sort(), [
    "assistant",
    "goal",
    "run-boundary",
    "subagent-activity",
    "tool",
    "user",
  ]);
});

test("transcript item hydration: tool evidence and subagent identity survive RPC hydration", () => {
  const events = transcriptEventsFromRuntimeItems(
    [
      {
        id: "tool-entry",
        kind: "tool",
        name: "read_file",
        args: '{"path":"README.md"}',
        status: "success",
        summary: "bounded preview",
        data: {
          toolCallId: "provider-call",
          providerCallId: "provider-call",
          entryId: "tool-entry",
        },
        result: {
          version: 1,
          toolCallId: "provider-call",
          toolName: "read_file",
          status: "succeeded",
          rawSizeBytes: 99,
          sha256: "a".repeat(64),
          deliveryTruncated: true,
          projection: {
            version: 1,
            mode: "preview",
            text: "bounded preview",
            strategy: "head-tail",
            truncated: true,
          },
          evidence: {
            uri: "evidence://session/tool-call",
            ref: {
              schemaVersion: 2,
              contentHash: "b".repeat(64),
              sessionId: "s1",
              kind: "tool-exchange",
            },
          },
        },
      },
      {
        id: "subagent-entry",
        kind: "subagent",
        name: "Explore",
        title: "检查分页边界",
        detail: "已完成",
        state: "done",
        data: { activityId: "activity-1", mode: "explore" },
      },
    ],
    "s1",
  );
  const store = new TranscriptEventStore({ initialEvents: events });
  const projection = store.getProjection();
  const tool = Object.values(projection.toolCalls)[0];
  assert.equal(tool?.resultAvailability, "evidence");
  assert.equal(tool?.resultEnvelope?.evidence?.uri, "evidence://session/tool-call");
  assert.equal(projection.subagents["activity-1"]?.activity.agentName, "Explore");
  assert.equal(projection.subagents["activity-1"]?.activity.mode, "explore");
  assert.equal(projection.subagents["activity-1"]?.activity.status, "completed");
});

interface FakeClientHarness {
  readonly client: DaemonSessionClient;
  readonly requests: { method: string; params: Record<string, unknown> }[];
  emit(notification: RuntimeNotification): void;
  setTranscriptItems(items: unknown[]): void;
  setTranscriptPages(pages: readonly Record<string, unknown>[]): void;
  failNextSubscription(message: string): void;
  setPlanControl(control: Record<string, unknown> | undefined): void;
  setActiveRun(run: Record<string, unknown> | undefined): void;
  deferNextSubscription(): void;
  releaseNextSubscription(): void;
  disconnect(): void;
  failNextSendResponse(error: Error): void;
  sendExecutions(): number;
}

function createFakeClient(): FakeClientHarness {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let listener: ((notification: RuntimeNotification) => void) | undefined;
  let transcriptItems: unknown[] = [];
  let transcriptPages: Record<string, unknown>[] = [];
  let nextSubscriptionError: Error | undefined;
  let planControl: Record<string, unknown> | undefined;
  let activeRun: Record<string, unknown> | undefined;
  let nextSubscriptionWait: Promise<void> | undefined;
  let releaseNextSubscription: (() => void) | undefined;
  let disconnectListener: (() => void) | undefined;
  let nextSendResponseError: Error | undefined;
  let sendExecutionCount = 0;
  const sendResults = new Map<string, Record<string, unknown>>();
  const session = {
    sessionId: "s1",
    workspacePath: "C:\\ws",
    title: "t",
    status: "active",
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
  const watermark = {
    historyEpoch: "history-test",
    projectorVersion: TRANSCRIPT_PROJECTOR_VERSION,
    throughSequence: 2,
  } as const;
  const records = (items: unknown[], positionStart = 1) =>
    items.map((item, index) => ({
      itemId: (item as { id: string }).id,
      itemRevision: 1,
      positionSequence: positionStart + index,
      positionOrdinal: 0,
      item,
    }));
  const client = {
    connect: async () => undefined,
    subscribeSessionFrames: (_listener: unknown, onDisconnect?: () => void) => {
      disconnectListener = onDisconnect;
      return { dispose: () => (disconnectListener = undefined) };
    },
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "session.send") {
        const key = String(params["idempotencyKey"]);
        const previous = sendResults.get(key);
        if (params["replayOnly"] === true) {
          if (!previous)
            throw Object.assign(new Error("not found"), { code: "SEND_RECOVERY_UNAVAILABLE" });
          return previous;
        }
        if (previous) return previous;
        const result = {
          session,
          run: { runId: "run_1", status: "running" },
          disposition: "started",
        };
        sendResults.set(key, result);
        sendExecutionCount += 1;
        if (nextSendResponseError) {
          const error = nextSendResponseError;
          nextSendResponseError = undefined;
          throw error;
        }
        return result;
      }
      if (method === "runtime.ping") {
        return {
          pong: true,
          capabilities: ["session-send-replay-v1"],
        };
      }
      if (method === "session.subscription.open") {
        if (nextSubscriptionWait) {
          const wait = nextSubscriptionWait;
          nextSubscriptionWait = undefined;
          await wait;
        }
        if (nextSubscriptionError) {
          const error = nextSubscriptionError;
          nextSubscriptionError = undefined;
          throw error;
        }
        const queuedPage = transcriptPages.shift();
        const items =
          queuedPage && Array.isArray(queuedPage.items) ? queuedPage.items : transcriptItems;
        return {
          session: { ...session, sessionId: String(params.sessionId) },
          hostEpoch: "host-test",
          subscriptionId: "subscription-test",
          nextSequence: 1,
          watermark,
          durableTail: records(items, transcriptPages.length + 1),
          activeOverlay: [],
          queuedInputs: [],
          ...(activeRun ? { activeRun } : {}),
          ...(planControl ? { planControl } : {}),
          ...(transcriptPages.length > 0
            ? {
                olderCursor: {
                  ...watermark,
                  positionSequence: 1,
                  positionOrdinal: 0,
                  byteOffset: 0,
                },
              }
            : {}),
        };
      }
      if (method === "session.transcript.page") {
        const queuedPage = transcriptPages.shift();
        const items = queuedPage && Array.isArray(queuedPage.items) ? queuedPage.items : [];
        return { watermark, items: records(items, transcriptPages.length + 1) };
      }
      if (method === "session.subscription.close") return { closed: true };
      if (method === "approval.respond") {
        return { accepted: true, alreadyResolved: false };
      }
      if (method === "run.cancel") {
        return { run: { runId: "run_1", status: "cancelling" } };
      }
      if (method === "plan.respond") {
        return { accepted: true };
      }
      if (method === "config.effective.get") {
        // 真实 wire 形状：config 才是 RuntimeEffectiveConfig（嵌套，对抗评审 P0）。
        return {
          config: {
            defaultModelRouteId: "p1/m1",
            providers: [
              {
                id: "p1",
                protocol: "openai",
                baseURL: "http://x",
                apiKeyEnv: "K",
                models: ["m1", "m2"],
                discoverModels: false,
              },
            ],
            sources: {},
            revisions: { user: "1", project: "1" },
          },
        };
      }
      if (method === "session.settings.update") {
        return { settings: {} };
      }
      return {};
    },
    subscribe: async (
      _params: unknown,
      notificationListener: (notification: RuntimeNotification) => void,
    ) => {
      listener = notificationListener;
      return {
        replay: { subscribed: true, events: [], hasMore: false },
        dispose: () => {
          listener = undefined;
        },
      };
    },
  };
  return {
    client: client as unknown as DaemonSessionClient,
    requests,
    emit: (event) => listener?.(event),
    setTranscriptItems: (items) => {
      transcriptItems = items;
    },
    setTranscriptPages: (pages) => {
      transcriptPages = [...pages];
    },
    failNextSubscription: (message) => {
      nextSubscriptionError = new Error(message);
    },
    setPlanControl: (control) => {
      planControl = control;
    },
    setActiveRun: (run) => {
      activeRun = run;
    },
    deferNextSubscription: () => {
      nextSubscriptionWait = new Promise<void>((resolve) => {
        releaseNextSubscription = resolve;
      });
    },
    releaseNextSubscription: () => {
      releaseNextSubscription?.();
      releaseNextSubscription = undefined;
    },
    disconnect: () => disconnectListener?.(),
    failNextSendResponse: (error) => {
      nextSendResponseError = error;
    },
    sendExecutions: () => sendExecutionCount,
  };
}

test("client session runtime: lost first-send response survives restart and replays only the original result", async () => {
  const picoHome = await mkdtemp(join(tmpdir(), "pico-tui-pending-send-"));
  const workspacePath = join(picoHome, "workspace");
  const harness = createFakeClient();
  harness.failNextSendResponse(new Error("response lost"));

  try {
    const firstRuntime = new ClientSessionRuntime({
      client: harness.client,
      workspacePath,
      reporter: new TuiReporter(),
      pendingSendStore: new FilePendingSendStore({ picoHome, workspacePath }),
    });
    await firstRuntime.start();
    assert.equal(await firstRuntime.sendText("first request"), false);
    const original = harness.requests.find((entry) => entry.method === "session.send");
    assert.ok(original);
    const key = original.params["idempotencyKey"];
    assert.equal(typeof key, "string");
    assert.equal(original.params["replayOnly"], undefined);
    assert.equal(harness.sendExecutions(), 1);
    firstRuntime.dispose();

    const secondStore = new FilePendingSendStore({ picoHome, workspacePath });
    const secondRuntime = new ClientSessionRuntime({
      client: harness.client,
      workspacePath,
      reporter: new TuiReporter(),
      pendingSendStore: secondStore,
    });
    await secondRuntime.start();
    assert.equal(secondRuntime.activeSessionId, "s1");
    const sends = harness.requests.filter((entry) => entry.method === "session.send");
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[1]?.params, { ...original.params, replayOnly: true });
    assert.equal(harness.sendExecutions(), 1, "恢复必须只读回原结果，不得再次接纳输入");
    assert.equal(await secondStore.load(), undefined, "确认后应清除待恢复记录");
    secondRuntime.dispose();
  } finally {
    await rm(picoHome, { recursive: true, force: true });
  }
});

test("pending-send file mutations serialize across store instances and never clear a replacement", async () => {
  const picoHome = await mkdtemp(join(tmpdir(), "pico-tui-pending-race-"));
  const workspacePath = join(picoHome, "workspace");
  const first = new FilePendingSendStore({ picoHome, workspacePath });
  const second = new FilePendingSendStore({ picoHome, workspacePath });
  const original = {
    workspacePath,
    input: { kind: "text" as const, text: "original" },
    behavior: "auto" as const,
    idempotencyKey: "original-key",
  };
  const replacement = {
    ...original,
    input: { kind: "text" as const, text: "replacement" },
    idempotencyKey: "replacement-key",
  };

  try {
    for (let index = 0; index < 20; index++) {
      await first.save(original);
      const [clearOne, clearTwo, saveReplacement] = await Promise.allSettled([
        first.clear(original.idempotencyKey),
        second.clear(original.idempotencyKey),
        first.save(replacement),
      ]);
      const stored = await second.load();
      if (saveReplacement.status === "fulfilled") {
        assert.equal(stored?.params.idempotencyKey, replacement.idempotencyKey);
      }
      if (clearOne.status === "rejected") throw clearOne.reason;
      if (clearTwo.status === "rejected") throw clearTwo.reason;
      if (saveReplacement.status === "rejected") {
        assert.match(String(saveReplacement.reason), /已有发送结果待确认/u);
      }
      if (stored) await second.clear(stored.params.idempotencyKey);
    }
  } finally {
    await rm(picoHome, { recursive: true, force: true });
  }
});

test("explicitly abandoning an unavailable send recovery returns the original draft", async () => {
  const picoHome = await mkdtemp(join(tmpdir(), "pico-tui-pending-abandon-"));
  const workspacePath = join(picoHome, "workspace");
  const store = new FilePendingSendStore({ picoHome, workspacePath });
  await store.save({
    workspacePath,
    input: { kind: "text", text: "original draft" },
    behavior: "auto",
    idempotencyKey: "unavailable-key",
  });
  const harness = createFakeClient();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath,
    reporter: new TuiReporter(),
    pendingSendStore: store,
  });

  try {
    await runtime.start();
    assert.equal(harness.sendExecutions(), 0, "不可用结果不能当作未执行或重新发送");
    assert.deepEqual(await runtime.abandonPendingSend(), { text: "original draft" });
    assert.equal(await store.load(), undefined);
  } finally {
    runtime.dispose();
    await rm(picoHome, { recursive: true, force: true });
  }
});

test("abandoning a pending send with unsupported attachments keeps the recovery record", async () => {
  const picoHome = await mkdtemp(join(tmpdir(), "pico-tui-pending-abandon-artifact-"));
  const workspacePath = join(picoHome, "workspace");
  const store = new FilePendingSendStore({ picoHome, workspacePath });
  await store.save({
    workspacePath,
    input: {
      kind: "text",
      text: "review this artifact",
      attachments: [{ type: "artifact", artifactId: "artifact-1", digest: "a".repeat(64) }],
    },
    behavior: "auto",
    idempotencyKey: "unavailable-artifact-key",
  });
  const harness = createFakeClient();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath,
    reporter: new TuiReporter(),
    pendingSendStore: store,
  });

  try {
    await runtime.start();
    await assert.rejects(runtime.abandonPendingSend(), /无法还原的附件；记录仍保留/u);
    assert.equal((await store.load())?.params.idempotencyKey, "unavailable-artifact-key");
  } finally {
    runtime.dispose();
    await rm(picoHome, { recursive: true, force: true });
  }
});

test("abandoning unavailable send recovery preserves inline image attachments", async () => {
  const picoHome = await mkdtemp(join(tmpdir(), "pico-tui-pending-abandon-image-"));
  const workspacePath = join(picoHome, "workspace");
  const store = new FilePendingSendStore({ picoHome, workspacePath });
  const attachments = [
    {
      type: "image_base64" as const,
      mimeType: "image/png",
      data: "aW1hZ2U=",
    },
  ];
  await store.save({
    workspacePath,
    input: { kind: "text", text: "describe this", attachments },
    behavior: "auto",
    idempotencyKey: "unavailable-image-key",
  });
  const harness = createFakeClient();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath,
    reporter: new TuiReporter(),
    pendingSendStore: store,
  });

  try {
    await runtime.start();
    assert.deepEqual(await runtime.abandonPendingSend(), {
      text: "describe this",
      attachments,
    });
    assert.equal(await store.load(), undefined);
  } finally {
    runtime.dispose();
    await rm(picoHome, { recursive: true, force: true });
  }
});

test("approval dialog: keep panel open until async approval succeeds and show retry reason", async () => {
  const closed: string[] = [];
  const messages: string[] = [];
  let rejectApproval: ((error: Error) => void) | undefined;
  const pending = resolveApprovalActionVia(
    () => new Promise<boolean>((_resolve, reject) => (rejectApproval = reject)),
    "approve",
    "approval-1",
    {
      reporter: { pushSystemMessage: (message) => messages.push(message) },
      closeDialog: (id) => closed.push(id),
    },
  );
  assert.ok(pending instanceof Promise);
  assert.deepEqual(closed, []);
  assert.ok(messages.some((message) => message.includes("提交审批")));

  rejectApproval?.(new Error("connection reset"));
  assert.equal(await pending, false);
  assert.deepEqual(closed, []);
  assert.ok(messages.some((message) => message.includes("connection reset")));
  assert.ok(!messages.some((message) => message.includes("已失效")));

  let resolveApproval: ((accepted: boolean) => void) | undefined;
  const successfulClosures: string[] = [];
  const accepted = resolveApprovalActionVia(
    () => new Promise<boolean>((resolve) => (resolveApproval = resolve)),
    "approve",
    "approval-2",
    {
      reporter: { pushSystemMessage: (message) => messages.push(message) },
      closeDialog: (id) => successfulClosures.push(id),
    },
  );
  assert.ok(accepted instanceof Promise);
  assert.deepEqual(closed, []);
  resolveApproval?.(true);
  assert.equal(await accepted, true);
  assert.deepEqual(successfulClosures, ["approval:pending:approval-2"]);

  const expiredClosures: string[] = [];
  const expired = resolveApprovalActionVia(
    async () => {
      throw Object.assign(new Error("审批不存在或已过期"), { code: "NOT_FOUND" });
    },
    "approve",
    "approval-expired",
    {
      reporter: { pushSystemMessage: (message) => messages.push(message) },
      closeDialog: (id) => expiredClosures.push(id),
    },
  );
  assert.ok(expired instanceof Promise);
  assert.equal(await expired, false);
  assert.deepEqual(expiredClosures, ["approval:pending:approval-expired"]);
  assert.ok(messages.some((message) => message.includes("已失效或过期")));
});

test("client session runtime: hydrates every fixed-watermark transcript page", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  harness.setTranscriptPages([
    {
      items: [{ id: "new", kind: "assistantMessage", content: "new" }],
    },
    {
      items: [{ id: "old", kind: "userMessage", content: "old" }],
    },
  ]);
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
  });
  await runtime.start();

  const transcriptRequests = harness.requests.filter(
    (request) =>
      request.method === "session.subscription.open" ||
      request.method === "session.transcript.page",
  );
  assert.equal(transcriptRequests.length, 2, "TUI 不得在首页 200 items 处停止");
  assert.equal(transcriptRequests[1]?.method, "session.transcript.page");
  assert.deepEqual(
    reporter.getProjection().entries.map(({ entry }) => entry.kind),
    ["user", "assistant"],
  );
  runtime.dispose();
});

test("client session runtime: durable PlanControl snapshot owns restart and reconnect cards", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const approvals: ApprovalNotice[] = [];
  const planControls: PlanControlNotice[] = [];
  const resolvedPlanControls: string[] = [];
  const projection = (revision: number, sessionSequence: number) => ({
    sessionId: "s1",
    sessionSequence,
    controlEpoch: `plan:revision:${revision}`,
    proposals: [],
    pendingProposal: {
      planId: "plan-1",
      revision,
      title: `Plan ${revision}`,
      steps: [],
      status: "pending",
      proposedAt: "2026-08-27T00:00:00.000Z",
    },
  });
  harness.setPlanControl({
    version: 1,
    availability: "ready",
    state: "pending_review",
    projection: projection(1, 7),
  });
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
    onApproval: (notice) => approvals.push(notice),
    onPlanControl: (notice) => planControls.push(notice),
    onPlanControlResolved: (id) => resolvedPlanControls.push(id),
  });
  await runtime.start();
  assert.equal(planControls.at(-1)?.controlId, "review:plan-1:plan:revision:1");
  assert.equal(approvals.length, 0, "PlanControl must not enter the tool approval channel");

  harness.setPlanControl({
    version: 1,
    availability: "ready",
    state: "terminal",
    projection: { ...projection(1, 9), pendingProposal: undefined },
  });
  harness.disconnect();
  assert.equal(
    resolvedPlanControls.at(-1),
    "review:plan-1:plan:revision:1",
    "disconnect immediately removes executable control",
  );
  const planRequestsBeforeDisconnectClick = harness.requests.filter(
    (request) => request.method === "plan.respond",
  ).length;
  await assert.rejects(
    runtime.createPlanControl().respond({
      sessionId: "s1",
      planId: "plan-1",
      action: "execute",
      expectedRevision: 1,
      expectedSessionSequence: 7,
      controlEpoch: "plan:revision:1",
    }),
    /disconnected/u,
  );
  assert.equal(
    harness.requests.filter((request) => request.method === "plan.respond").length,
    planRequestsBeforeDisconnectClick,
    "a disconnected card must emit zero Plan RPCs",
  );
  await new Promise<void>((resolve) => setImmediate(resolve));

  harness.emit(
    notification(
      "approval.requested",
      { sessionId: "s1" },
      {
        approvalId: "plan-1",
        runId: "old-run",
        request: { kind: "plan", planId: "plan-1", expectedRevision: 1 },
      },
    ),
  );
  assert.equal(
    planControls.length,
    1,
    "terminal snapshot must dominate replayed historical approval.requested",
  );
  runtime.dispose();
});

test("client session runtime: dedicated session frames drive replica advance", async () => {
  const requests: string[] = [];
  let frameListener: ((frame: RuntimeSessionSubscriptionFrame) => void) | undefined;
  const watermark = (throughSequence: number) => ({
    historyEpoch: "history-1",
    projectorVersion: TRANSCRIPT_PROJECTOR_VERSION,
    throughSequence,
  });
  const session = {
    sessionId: "s1",
    workspacePath: "C:\\ws",
    title: "t",
    status: "active",
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  } as const;
  const client = {
    connect: async () => undefined,
    subscribeSessionFrames(listener: (frame: RuntimeSessionSubscriptionFrame) => void) {
      frameListener = listener;
      return { dispose: () => (frameListener = undefined) };
    },
    request: async (method: string) => {
      requests.push(method);
      if (method === "session.subscription.open") {
        frameListener?.({
          hostEpoch: "host-1",
          subscriptionId: "subscription-1",
          sessionId: "s1",
          sequence: 1,
          type: "subscription.session_delta",
          runId: "run-1",
          turnId: "turn-1",
          itemId: "live",
          streamId: "stream-1",
          kind: "text",
          startOffsetBytes: 0,
          text: "早到帧",
        });
        return {
          session,
          hostEpoch: "host-1",
          subscriptionId: "subscription-1",
          nextSequence: 1,
          watermark: watermark(1),
          durableTail: [
            {
              itemId: "history",
              itemRevision: 1,
              positionSequence: 1,
              positionOrdinal: 0,
              item: { id: "history", kind: "userMessage", content: "历史" },
            },
          ],
          activeOverlay: [],
          queuedInputs: [],
        };
      }
      if (method === "session.transcript.advance") {
        return {
          after: watermark(1),
          through: watermark(2),
          changes: [
            {
              op: "upsert",
              record: {
                itemId: "live",
                itemRevision: 1,
                positionSequence: 2,
                positionOrdinal: 0,
                item: { id: "live", kind: "assistantMessage", content: "已持久化" },
              },
            },
          ],
        };
      }
      if (method === "session.subscription.close") return { closed: true };
      return {};
    },
    subscribe: async () => ({
      replay: { subscribed: true, events: [], hasMore: false },
      dispose: () => undefined,
    }),
  } as unknown as DaemonSessionClient;
  const reporter = new TuiReporter();
  const runtime = new ClientSessionRuntime({
    client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
  });

  await runtime.start();
  assert.equal(requests.includes("session.transcript"), false, "v2 不应回退全量 RPC");
  assert.deepEqual(
    reporter
      .getProjection()
      .entries.map(({ entry }) =>
        entry.kind === "user" || entry.kind === "assistant" ? entry.content : entry.kind,
      ),
    ["历史", "早到帧"],
  );

  frameListener?.({
    hostEpoch: "host-1",
    subscriptionId: "subscription-1",
    sessionId: "s1",
    sequence: 2,
    type: "subscription.transcript_advanced",
    watermark: watermark(2),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(requests.includes("session.transcript.advance"));
  assert.deepEqual(
    reporter
      .getProjection()
      .entries.map(({ entry }) =>
        entry.kind === "user" || entry.kind === "assistant" ? entry.content : entry.kind,
      ),
    ["历史", "已持久化"],
  );
  runtime.dispose();
});

test("client session runtime: an in-flight stale open cannot erase a newer live cancel target", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const run = (runId: string) => ({
    runId,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    description: runId,
    status: "running",
    startedAt: 1,
    updatedAt: 1,
    version: 1,
  });
  harness.setActiveRun(run("run_a"));
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
  });
  await runtime.start();
  assert.equal(runtime.running, true);

  // open 发出时快照仍是 A；请求在途期间通知流已进入 B。
  // 迟到的 A 快照必须被 open 起点后的 run observation 高水位压住。
  harness.deferNextSubscription();
  harness.disconnect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    harness.requests.filter((entry) => entry.method === "session.subscription.open").length,
    2,
    "live B 必须在第二次 open 请求已发出后到达",
  );
  harness.emit(notification("run.started", {}, { run: run("run_b") }, "run_b"));
  harness.releaseNextSubscription();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.interrupt();
  assert.equal(
    harness.requests.filter((entry) => entry.method === "run.cancel").at(-1)?.params.runId,
    "run_b",
    "落后的 A 快照不得覆盖 live B",
  );

  // 下一次 open 的 activeRun 短暂缺失也不是 B 的终态事实。
  harness.setActiveRun(undefined);
  harness.disconnect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.interrupt();
  assert.equal(
    harness.requests.filter((entry) => entry.method === "run.cancel").at(-1)?.params.runId,
    "run_b",
    "暂缺 activeRun 不得丢失 Ctrl+C 目标",
  );

  // 后到的 A 终态同样不得清掉 B；Ctrl+C 仍精确发往 run.cancel(B)。
  harness.emit(
    notification("run.finished", {}, { run: { ...run("run_a"), status: "succeeded" } }, "run_a"),
  );
  await runtime.interrupt();
  assert.equal(
    harness.requests.filter((entry) => entry.method === "run.cancel").at(-1)?.params.runId,
    "run_b",
  );

  harness.emit(
    notification("run.finished", {}, { run: { ...run("run_b"), status: "cancelled" } }, "run_b"),
  );
  assert.equal(runtime.running, false);
  runtime.dispose();
});

test("client session runtime: a new open generation advances a stale local cancel target", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const run = (runId: string) => ({
    runId,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    description: runId,
    status: "running",
    startedAt: 1,
    updatedAt: 1,
    version: 1,
  });
  harness.setActiveRun(run("run_a"));
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
  });
  await runtime.start();

  // 断线期间 daemon 已从 A 进入 B，且没有 live 通知越过本次
  // open 起点；因此新 generation 的 B 是权威快照，必须推进旧本地 A。
  harness.setActiveRun(run("run_b"));
  harness.disconnect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.interrupt();
  assert.equal(
    harness.requests.filter((entry) => entry.method === "run.cancel").at(-1)?.params.runId,
    "run_b",
    "新 open generation 应把 Ctrl+C target 从旧 A 推进到权威 B",
  );
  runtime.dispose();
});

test("client session runtime: start opens replica and send maps to session.send", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
  });
  harness.setTranscriptItems([{ id: "i1", kind: "userMessage", content: "历史消息" }]);
  await runtime.start();
  assert.ok(
    harness.requests.some(
      (entry) => entry.method === "session.subscription.open" && entry.params.sessionId === "s1",
    ),
    "显式 sessionId 启动应先水化 transcript",
  );
  assert.ok(
    reporter.getProjection().entries.some(({ entry }) => entry.kind === "user"),
    "历史消息应入投影",
  );

  // 斜杠分派归 processClientInput（对抗评审 P2：sendText 的核心层守卫已删——
  // 命令语法知识只在命令层）；直接调用 sendText 时按普通文本上送。
  assert.equal(await runtime.sendText("/help"), true, "sendText 不再拦截斜杠（分派在上层）");
  assert.ok(
    harness.requests.some((entry) => entry.method === "session.send"),
    "直接 sendText 按文本上送",
  );

  // 正常文本 → session.send 参数形状（取最后一条——前一步的 /help 直发也在记录里）。
  assert.equal(await runtime.sendText("跑一下构建"), true);
  const send = harness.requests.filter((entry) => entry.method === "session.send").at(-1);
  assert.ok(send, "应发出 session.send");
  const sendInput = send?.params.input as Record<string, unknown>;
  assert.equal(sendInput.kind, "text");
  assert.deepEqual({ ...sendInput }.text, "跑一下构建");
  assert.equal(typeof send?.params.idempotencyKey, "string");
  assert.equal(send?.params.behavior, "auto");
  assert.equal(runtime.activeSessionId, "s1");

  // 图片附件（3-D 漏账补齐）：sendText 第三参 → input.attachments 原样上送；
  // 无附件时不携带字段。
  const attachment = { type: "image_base64" as const, mimeType: "image/png", data: "aGl=" };
  assert.equal(await runtime.sendText("看这张图", "auto", [attachment]), true);
  const sendWithImage = harness.requests.filter((entry) => entry.method === "session.send").at(-1);
  assert.deepEqual(
    (sendWithImage?.params.input as Record<string, unknown>).attachments,
    [attachment],
    "附件应随 input 上送",
  );
  assert.equal(await runtime.sendText("纯文本"), true);
  const sendPlain = harness.requests.filter((entry) => entry.method === "session.send").at(-1);
  assert.ok(
    !("attachments" in (sendPlain?.params.input as object)),
    "无附件时不应携带 attachments 字段",
  );

  // 中断：无 run 时静默；有 run 时 run.cancel。
  const before = harness.requests.length;
  await runtime.interrupt();
  assert.equal(harness.requests.length, before, "无活跃 run 不应发 run.cancel");
  harness.emit(notification("run.started", {}, { run: { runId: "run_1", status: "running" } }));
  await runtime.interrupt();
  assert.ok(harness.requests.some((entry) => entry.method === "run.cancel"));

  runtime.dispose();
});

test("client session runtime: approvals map to approval.respond and dialog callbacks", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const approvals: ApprovalNotice[] = [];
  const planControls: PlanControlNotice[] = [];
  const resolved: string[] = [];
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s1",
    reporter,
    onApproval: (notice) => {
      approvals.push(notice);
    },
    onPlanControl: (notice) => {
      planControls.push(notice);
    },
    onApprovalResolved: (approvalId) => {
      resolved.push(approvalId);
    },
  });
  await runtime.start();

  harness.emit(
    notification(
      "approval.requested",
      {},
      {
        approvalId: "ap_1",
        runId: "run_1",
        request: {
          kind: "tool",
          toolName: "bash",
          args: "rm -rf /tmp/x",
          title: "高危命令审批",
          detail: "执行高危命令",
          risk: "high",
          providerCallId: "call_1",
          sessionScope: { type: "bash-command", command: "rm -rf /tmp/", match: "prefix" },
        },
      },
    ),
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.taskId, "ap_1");
  assert.equal(approvals[0]?.toolName, "bash");
  assert.equal(approvals[0]?.message, "高危命令审批");
  // 3-D 漏账补齐：providerCallId/diff/sessionScope 透传（面板据此渲染 diff
  // 预览与"本会话内允许"第三选项）。
  assert.equal(approvals[0]?.providerCallId, "call_1");
  assert.equal(approvals[0]?.diff, undefined);
  assert.deepEqual(approvals[0]?.sessionScope, {
    type: "bash-command",
    command: "rm -rf /tmp/",
    match: "prefix",
  });

  // 编辑类审批带 diff：notice 原样携带（面板 formatDiffPreview 消费）。
  harness.emit(
    notification(
      "approval.requested",
      {},
      {
        approvalId: "ap_diff",
        runId: "run_1",
        request: {
          kind: "tool",
          toolName: "edit_file",
          args: JSON.stringify({ path: "a.txt" }),
          title: "修改 a.txt",
          detail: "修改 a.txt",
          risk: "high",
          providerCallId: "call_2",
          diff: "--- a.txt\n+++ a.txt\n@@\n-a\n+b",
          sessionScope: { type: "file", path: "a.txt", access: "edit" },
        },
      },
    ),
  );
  const editNotice = approvals.at(-1);
  assert.equal(editNotice?.taskId, "ap_diff");
  assert.equal(editNotice?.providerCallId, "call_2");
  assert.equal(editNotice?.diff, "--- a.txt\n+++ a.txt\n@@\n-a\n+b");
  assert.deepEqual(editNotice?.sessionScope, { type: "file", path: "a.txt", access: "edit" });

  assert.equal(await runtime.resolvePlain("approve", "ap_1"), true);
  const respond = harness.requests.find((entry) => entry.method === "approval.respond");
  assert.ok(respond, "应发出 approval.respond");
  assert.equal(respond?.params.approvalId, "ap_1");
  assert.equal(respond?.params.decision, "allow_once");

  assert.equal(await runtime.resolvePlain("reject", "ap_1"), true);
  assert.equal(
    harness.requests.filter((entry) => entry.method === "approval.respond").at(-1)?.params.decision,
    "deny",
  );

  harness.emit(notification("approval.resolved", {}, { approvalId: "ap_1", decision: "deny" }));
  assert.deepEqual(resolved, ["ap_1"], "对端解析应回调清理对话框");

  // Plan 控制只从 durable projection 生成；历史 approval.requested 不再是恢复事实源。
  harness.emit(
    notification(
      "plan.updated",
      { sessionId: "s1" },
      {
        sessionId: "s1",
        operation: "proposed",
        projection: {
          sessionId: "s1",
          sessionSequence: 7,
          controlEpoch: "plan:proposal:3",
          proposals: [],
          pendingProposal: {
            planId: "plan_42",
            revision: 3,
            title: "计划待审",
            steps: [],
            status: "pending",
            proposedAt: "2026-08-27T00:00:00.000Z",
          },
        },
      },
    ),
  );
  const planNotice = planControls.at(-1);
  assert.ok(planNotice);
  assert.equal(planNotice.kind, "plan-control");
  assert.equal(planNotice.mode, "review");
  assert.equal(planNotice.controlId, "review:plan_42:plan:proposal:3");
  assert.equal(planNotice.sessionId, "s1");
  assert.equal(planNotice.planId, "plan_42");
  assert.equal(planNotice.expectedRevision, 3);
  assert.equal(planNotice.expectedSessionSequence, 7);
  assert.equal(planNotice.controlEpoch, "plan:proposal:3");
  assert.equal(approvals.at(-1)?.taskId, "ap_diff", "PlanControl must not replace tool approval");

  assert.equal(
    await resolvePlanControlAction(planNotice, "execute", undefined, {
      planControl: runtime.createPlanControl(),
      reporter,
    }),
    true,
  );
  const planRespond = harness.requests.find((entry) => entry.method === "plan.respond");
  assert.deepEqual(planRespond?.params, {
    workspacePath: "C:\\ws",
    sessionId: "s1",
    planId: "plan_42",
    action: "execute",
    expectedRevision: 3,
    expectedSessionSequence: 7,
    controlEpoch: "plan:proposal:3",
  });

  runtime.dispose();
});

test("client session runtime: session scope filtering isolates foreign-session events", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const runningStates: boolean[] = [];
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s_mine",
    reporter,
    onRunStateChanged: (running) => runningStates.push(running),
  });
  harness.setTranscriptItems([{ id: "m1", kind: "userMessage", content: "我的会话" }]);
  await runtime.start();

  // 他会话（wake/cron/另一客户端）的 run 事件不得驱动本会话。
  harness.emit(
    notification(
      "run.started",
      { sessionId: "s_other" },
      { run: { runId: "r_other", status: "running" } },
    ),
  );
  assert.equal(runtime.running, false, "他会话 run.started 不得驱动 running");

  // 本会话事件照常。
  harness.emit(
    notification(
      "run.started",
      { sessionId: "s_mine" },
      { run: { runId: "r_mine", status: "running" } },
    ),
  );
  assert.equal(runtime.running, true);

  // 切换：run 跟踪复位 + 水化替换 + 切换后旧会话事件被过滤。
  harness.setTranscriptItems([{ id: "m2", kind: "userMessage", content: "切换后的历史" }]);
  await runtime.switchSession("s_new");
  assert.equal(runtime.running, false, "切换应复位 run 跟踪");
  assert.ok(
    !reporter
      .getProjection()
      .entries.some(({ entry }) => entry.kind === "user" && entry.content === "我的会话"),
    "切换后投影应被新会话水化替换",
  );
  harness.emit(
    notification(
      "run.started",
      { sessionId: "s_mine" },
      { run: { runId: "r_mine2", status: "running" } },
    ),
  );
  assert.equal(runtime.running, false, "切换后旧会话事件应被过滤");

  // 新会话事件照常进入。
  harness.emit(
    notification(
      "run.started",
      { sessionId: "s_new" },
      { run: { runId: "r_new", status: "running" } },
    ),
  );
  assert.equal(runtime.running, true);

  // /new（sessionId=undefined）：由下一次 session.send 的原子响应确立会话。
  await runtime.switchSession(undefined);
  assert.equal(runtime.activeSessionId, undefined);

  runtime.dispose();
});

test("client session runtime: failed hydration rolls Session switching back atomically", async () => {
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    sessionId: "s_source",
    reporter,
  });
  harness.setTranscriptItems([{ id: "source", kind: "userMessage", content: "source history" }]);
  await runtime.start();

  harness.failNextSubscription("injected target hydration failure");
  await assert.rejects(runtime.switchSession("s_target"), /injected target hydration failure/u);
  assert.equal(runtime.activeSessionId, "s_source");
  assert.ok(
    reporter
      .getProjection()
      .entries.some(({ entry }) => entry.kind === "user" && entry.content === "source history"),
  );
  runtime.dispose();
});

test("client session runtime: BYOK overrides apply once via session.settings.update", async () => {
  // 用例 1：--model m2（裸模型名）→ 解析为路由 p1/m2，sessionId 确立后应用一次。
  const harness = createFakeClient();
  const reporter = new TuiReporter();
  const runtime = new ClientSessionRuntime({
    client: harness.client,
    workspacePath: "C:\\ws",
    reporter,
    modelOverride: "m2",
    thinkingOverride: "high",
  });
  await runtime.start();
  harness.setTranscriptItems([]);
  await runtime.sendText("跑起来");
  const update = harness.requests.find((entry) => entry.method === "session.settings.update");
  assert.ok(update, "覆盖应在 sessionId 确立后发出 session.settings.update");
  assert.equal(update.params.modelRouteId, "p1/m2");
  assert.equal(update.params.thinkingEffort, "high");
  assert.equal(
    harness.requests.filter((entry) => entry.method === "session.settings.update").length,
    1,
    "覆盖只应用一次（sendText 与事件采纳双入口不重复）",
  );
  runtime.dispose();

  // 用例 2：无覆盖 → 零调用。
  const bare = createFakeClient();
  const bareRuntime = new ClientSessionRuntime({
    client: bare.client,
    workspacePath: "C:\\ws",
    reporter: new TuiReporter(),
  });
  await bareRuntime.start();
  await bareRuntime.sendText("hi");
  assert.ok(
    !bare.requests.some((entry) => entry.method === "session.settings.update"),
    "无覆盖不应发 settings.update",
  );
  bareRuntime.dispose();

  // 用例 3：模型不存在 → 错误提示 + 不发 update + 不阻断。
  const missing = createFakeClient();
  const missingReporter = new TuiReporter();
  const missingRuntime = new ClientSessionRuntime({
    client: missing.client,
    workspacePath: "C:\\ws",
    reporter: missingReporter,
    modelOverride: "no-such-model",
  });
  await missingRuntime.start();
  assert.ok(
    missingReporter.getProjection().entries.some(({ entry }) => entry.kind === "error"),
    "解析失败应以错误条目提示",
  );
  await missingRuntime.sendText("仍可发送");
  assert.ok(
    !missing.requests.some((entry) => entry.method === "session.settings.update"),
    "解析失败不应发 settings.update",
  );
  missingRuntime.dispose();
});
