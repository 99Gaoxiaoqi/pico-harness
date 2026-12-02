import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createRuntimeRequest,
  parseStrictRuntimeParams,
} from "../../../packages/protocol/src/index.js";
import { ConversationInteractionSlot } from "../../../apps/desktop/src/renderer/conversation/ConversationInteractionSlot.js";
import { groupConversationItemsIntoTurns } from "../../../apps/desktop/src/renderer/conversation/ConversationTranscript.js";
import {
  omitApprovalAuditItems,
  removeSupersededActiveTools,
} from "../../../apps/desktop/src/renderer/conversation/items.js";
import { DesktopRuntimeService } from "@pico/pico-host/desktop-runtime-service";
import { WorkspaceRuntimeService } from "@pico/pico-host/workspace-runtime-service";
import { globalSessionManager } from "@pico/pico-host/session";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { writeDesktopModelRouting } from "../../fixtures/desktop-model-routing.js";
import { UserConfigStore } from "@pico/pico-host/config/user-config-store";

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test("new-task send accepts settings that must apply before the first run", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-desktop-new-task-settings-"));
  const workspace = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workspace, { recursive: true });
  await mkdir(picoHome, { recursive: true });
  await writeDesktopModelRouting(picoHome);
  const canonicalWorkspace = await realpath(workspace);
  const env = { PICO_HOME: picoHome, PICO_TEST_TOKEN: "test-token" };
  const trustStore = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trustStore.trust(canonicalWorkspace);
  const runtime = new WorkspaceRuntimeService({ env, execute: async () => ({ ok: true }) });
  const sessionId = "initial-settings-first-send";
  const desktop = new DesktopRuntimeService({
    runtimeService: runtime,
    trustStore,
    env,
    createSessionId: () => sessionId,
  });
  context.after(async () => {
    await desktop.close();
    const session = globalSessionManager.delete(sessionId, canonicalWorkspace, { picoHome });
    await session?.close();
    await rm(root, { recursive: true, force: true });
  });

  const parsed = parseStrictRuntimeParams("session.send", {
    workspacePath: workspace,
    input: { kind: "text", text: "检查项目" },
    initialSettings: {
      modelRouteId: "test/coder",
      collaborationMode: "agent",
      orchestrationMode: "default",
      permissionMode: "auto",
    },
    idempotencyKey: "new-task-settings-1",
  });
  assert.equal(parsed.initialSettings?.permissionMode, "auto");

  const sent = asRecord(await desktop.handle(createRuntimeRequest("session.send", parsed)));
  assert.equal(asRecord(sent.session).sessionId, sessionId);
  const settings = asRecord(
    asRecord(
      await desktop.handle(
        createRuntimeRequest("session.settings.get", { workspacePath: workspace, sessionId }),
      ),
    ).settings,
  );
  assert.equal(settings.modelRouteId, "test/coder");
  assert.equal(settings.permissionMode, "auto");

  await assert.rejects(
    desktop.handle(
      createRuntimeRequest("session.send", {
        workspacePath: workspace,
        sessionId,
        input: { kind: "text", text: "不应覆盖既有会话设置" },
        initialSettings: { permissionMode: "full-access" },
        idempotencyKey: "existing-session-settings-1",
      }),
    ),
    /initialSettings 只允许用于首次发送/u,
  );
});

test("reading session settings does not refresh task recency", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-desktop-settings-read-recency-"));
  const workspace = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  await mkdir(workspace, { recursive: true });
  await mkdir(picoHome, { recursive: true });
  await writeDesktopModelRouting(picoHome);
  const canonicalWorkspace = await realpath(workspace);
  const env = { PICO_HOME: picoHome, PICO_TEST_TOKEN: "test-token" };
  const trustStore = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  await trustStore.trust(canonicalWorkspace);
  const runtime = new WorkspaceRuntimeService({ env, execute: async () => ({ ok: true }) });
  const desktop = new DesktopRuntimeService({
    runtimeService: runtime,
    trustStore,
    env,
  });
  // The teardown must be registered before the session exists; the single later
  // assignment is intentional.
  // eslint-disable-next-line prefer-const -- assigned after teardown registration
  let sessionId: string | undefined;
  context.after(async () => {
    await desktop.close();
    await runtime.close();
    if (sessionId) {
      const session = globalSessionManager.delete(sessionId, canonicalWorkspace, { picoHome });
      await session?.close();
    }
    await rm(root, { recursive: true, force: true });
  });

  const created = asRecord(
    await desktop.handle(createRuntimeRequest("session.create", { workspacePath: workspace })),
  );
  sessionId = String(asRecord(created.session).sessionId);
  const readSessions = async () => {
    const result = asRecord(
      await desktop.handle(createRuntimeRequest("session.list", { workspacePath: workspace })),
    );
    const sessions = result.sessions as Array<Record<string, unknown>>;
    const session = sessions.find((item) => item.sessionId === sessionId);
    assert.ok(session);
    return session.updatedAt;
  };
  const before = await readSessions();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await desktop.handle(
    createRuntimeRequest("session.settings.get", {
      workspacePath: workspace,
      sessionId: sessionId!,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(await readSessions(), before);
});

for (const scenario of [
  { route: "test/coder", thinking: "off", explicit: false, levels: [] },
  { route: "test/reasoner", thinking: "high", explicit: true, levels: ["low", "high"] },
] as const) {
  test(`first send coordinates inherited thinking against ${scenario.route} before persistence`, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pico-first-send-reasoning-"));
    const workspace = join(root, "workspace");
    const picoHome = join(root, "pico-home");
    await mkdir(workspace, { recursive: true });
    await writeDesktopModelRouting(picoHome);
    const store = new UserConfigStore({ picoHome });
    const current = await store.read();
    const provider = current.config.providers.test;
    assert.ok(provider);
    // The user switched to a route without adjustable thinking, retaining their preference.
    await store.write(
      {
        ...current.config,
        defaults: { modelRouteId: "test/coder", thinkingEffort: scenario.thinking },
        providers: {
          test: {
            ...provider,
            models: ["coder", "reasoner"],
            modelCapabilities: {
              reasoner: {
                reasoning: { enabled: true, levels: ["low", "high"], defaultLevel: "low" },
              },
            },
          },
        },
      },
      { expectedRevision: current.revision },
    );
    const canonicalWorkspace = await realpath(workspace);
    const env = { PICO_HOME: picoHome, PICO_TEST_TOKEN: "test-token" };
    const trustStore = new WorkspaceTrustStore({ userStateDirectory: picoHome });
    await trustStore.trust(canonicalWorkspace);
    const runtime = new WorkspaceRuntimeService({ env, execute: async () => ({ ok: true }) });
    const sessionId = "reasoning-first-send";
    let created = 0;
    const desktop = new DesktopRuntimeService({
      runtimeService: runtime,
      trustStore,
      env,
      createSessionId: () => {
        created++;
        return sessionId;
      },
    });
    context.after(async () => {
      await desktop.close();
      await runtime.close();
      const session = globalSessionManager.delete(sessionId, canonicalWorkspace, { picoHome });
      await session?.close();
      await rm(root, { recursive: true, force: true });
    });

    for (const [initialSettings, message] of [
      [{ modelRouteId: "test/coder", thinkingEffort: "off" }, /不支持 thinking=off/u],
      [{ modelRouteId: "test/missing" }, /模型路由.*不可用/u],
      [{}, /至少需要一个设置字段/u],
    ] as const) {
      await assert.rejects(
        desktop.handle(
          createRuntimeRequest("session.send", {
            workspacePath: workspace,
            input: { kind: "text", text: "synthetic reasoning check" },
            initialSettings,
            idempotencyKey: "reasoning-check",
          }),
        ),
        message,
      );
      assert.equal(created, 0, "invalid settings must not claim a session ID");
      assert.deepEqual(
        asRecord(
          await desktop.handle(createRuntimeRequest("session.list", { workspacePath: workspace })),
        ).sessions,
        [],
      );
    }

    const request = createRuntimeRequest("session.send", {
      workspacePath: workspace,
      input: { kind: "text", text: "synthetic reasoning check" },
      initialSettings: { modelRouteId: scenario.route, permissionMode: "ask" },
      idempotencyKey: "reasoning-check",
    });
    const sent = asRecord(await desktop.handle(request));
    assert.equal(asRecord(sent.session).sessionId, sessionId);
    const settings = asRecord(
      asRecord(
        await desktop.handle(
          createRuntimeRequest("session.settings.get", {
            workspacePath: workspace,
            sessionId,
          }),
        ),
      ).settings,
    );
    assert.equal(settings.modelRouteId, scenario.route);
    assert.equal(settings.thinkingEffort, scenario.thinking);
    assert.equal(settings.thinkingEffortExplicit, scenario.explicit);
    assert.deepEqual(settings.reasoningLevels, scenario.levels);
    assert.equal(asRecord(asRecord(await desktop.handle(request)).session).sessionId, sessionId);
    assert.equal(created, 1, "retry must reuse the one successful first-send claim");
  });
}

test("desktop transcript groups execution records under the preceding user turn", () => {
  const turns = groupConversationItemsIntoTurns([
    { id: "user-1", kind: "userMessage", text: "第一问" },
    { id: "thinking-1", kind: "thinking", text: "分析" },
    { id: "tool-1", kind: "tool", toolName: "read", title: "读取", state: "done" },
    { id: "assistant-1", kind: "assistantMessage", text: "第一答" },
    { id: "user-2", kind: "userMessage", text: "第二问" },
    { id: "assistant-2", kind: "assistantMessage", text: "第二答" },
  ]);

  assert.deepEqual(
    turns.map((turn) =>
      turn.items.flatMap((item) =>
        item.kind === "process" ? item.items.map((record) => record.id) : [item.id],
      ),
    ),
    [
      ["user-1", "thinking-1", "tool-1", "assistant-1"],
      ["user-2", "assistant-2"],
    ],
  );
});

test("same-name terminal tools never guess which active invocation they supersede", () => {
  const items = [
    {
      id: "tool-before-approval",
      kind: "tool" as const,
      toolCallId: "call-1",
      toolName: "write_file",
      title: "write_file",
      detail: '{"path":"result.txt"}',
      state: "active" as const,
    },
    {
      id: "approval",
      kind: "approval" as const,
      title: "写入文件",
      detail: "等待确认",
      state: "allowed" as const,
    },
    {
      id: "tool-completed",
      kind: "tool" as const,
      toolCallId: "call-2",
      toolName: "write_file",
      title: "write_file",
      detail: "Tool completed · 55 bytes",
      state: "done" as const,
    },
  ];

  assert.deepEqual(
    removeSupersededActiveTools(items).map((item) => item.id),
    ["tool-before-approval", "approval", "tool-completed"],
  );
  assert.equal(removeSupersededActiveTools(items), items);
});

test("an active tool remains without an explicit terminal run boundary", () => {
  const items = [
    {
      id: "tool-active",
      kind: "tool" as const,
      toolCallId: "call-1",
      toolName: "bash",
      title: "bash",
      state: "active" as const,
    },
    {
      id: "tool-terminal",
      kind: "tool" as const,
      toolCallId: "call-1",
      toolName: "bash",
      title: "bash",
      state: "done" as const,
    },
  ];

  assert.equal(removeSupersededActiveTools(items), items);
});

test("terminal run boundaries clear unresolved tool-start placeholders", () => {
  const items = [
    {
      id: "stale-tool",
      kind: "tool" as const,
      toolName: "bash",
      title: "bash",
      state: "active" as const,
    },
    {
      id: "run-completed",
      kind: "runBoundary" as const,
      status: "completed" as const,
      label: "运行完成",
    },
    { id: "next-user", kind: "userMessage" as const, text: "下一轮" },
    {
      id: "current-tool",
      kind: "tool" as const,
      toolName: "read_file",
      title: "read_file",
      state: "active" as const,
    },
  ];

  assert.deepEqual(
    removeSupersededActiveTools(items).map((item) => item.id),
    ["run-completed", "next-user", "current-tool"],
  );
});

test("approval audit items stay out of the main transcript", () => {
  const visible = omitApprovalAuditItems([
    { id: "answer", kind: "assistantMessage" as const, text: "完成" },
    {
      id: "approval:1",
      kind: "approval" as const,
      title: "Approval granted",
      detail: "Runtime 请求执行受保护操作。",
      state: "allowed" as const,
    },
  ]);

  assert.deepEqual(
    visible.map((item) => item.id),
    ["answer"],
  );
});

test("persisted approvals recover the interaction slot and disappear after terminal runs", async () => {
  const appSource = await readFile(
    new URL(
      "../../../apps/desktop/src/renderer/conversation/useConversationPageModel.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const viewSource = await readFile(
    new URL(
      "../../../apps/desktop/src/renderer/conversation/conversation-page-view.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(appSource, /persistedPendingApproval/u);
  assert.match(viewSource, /omitApprovalAuditItems/u);
  assert.match(
    viewSource,
    /activeRun\s*\?\s*pendingToolApprovalFromTranscript\(conversation\?\.items \?\? \[\], activeRun\.id\)\s*:\s*undefined/u,
  );
  const runtimeSource = await readFile(
    new URL(
      "../../../apps/desktop/src/renderer/conversation/runtime-projection.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const helper = runtimeSource.slice(
    runtimeSource.indexOf("export function pendingToolApprovalFromTranscript"),
    runtimeSource.indexOf(
      "export function",
      runtimeSource.indexOf("export function pendingToolApprovalFromTranscript") + 1,
    ),
  );
  assert.match(helper, /item\.id\.startsWith\("approval:"\)/u);
  assert.match(helper, /item\.state === "pending"/u);
});

test("a recovered continuity replica clears a transient conversation load error", async () => {
  const runtimeSource = await readFile(
    new URL("../../../apps/desktop/src/renderer/useSessionCatalog.ts", import.meta.url),
    "utf8",
  );

  assert.match(
    runtimeSource,
    /loadError:\s*_previousLoadError,[\s\S]*?\.\.\.conversationWithoutRun/u,
  );
});

test("desktop dev refreshes optimized workspace dependencies before continuity opens", async () => {
  const viteConfig = await readFile(
    new URL("../../../apps/desktop/vite.renderer.config.ts", import.meta.url),
    "utf8",
  );

  assert.match(viteConfig, /optimizeDeps:\s*\{[\s\S]*?force:\s*true/u);
});

test("pending question renders in the composer interaction slot instead of a modal", () => {
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(
    React.createElement(ConversationInteractionSlot, {
      prompt: {
        id: "prompt-1",
        runId: "run-1",
        question: "继续执行吗？",
        options: ["继续", "停止"],
      },
      busy: false,
      onApprovalDecision: () => undefined,
      onPromptAnswer: () => undefined,
    }),
  );

  assert.match(html, /conversation-interaction-slot/u);
  assert.match(html, /继续执行吗/u);
  assert.doesNotMatch(html, /role="dialog"/u);
});
