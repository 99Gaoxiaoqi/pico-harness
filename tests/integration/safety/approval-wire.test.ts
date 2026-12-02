import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalManager, type ApprovalNotice } from "@pico/pico-host/global-approval-manager";
import { buildApprovalRequestedPayload } from "@pico/pico-host";
import { parseApprovalRequestedPayload } from "@pico/protocol";
import { DEFAULT_PERMISSION_MODE } from "@pico/pico-host/config/session-settings";
import { buildPermissionMiddleware } from "@pico/pico-host/agent-runtime";
import { globalSessionPermissionGrants } from "@pico/pico-host/session-permissions";
import { WorkspaceRoots } from "@pico/pico-host/workspace-roots";

/**
 * approval.requested wire 构造单一来源的形状测试（3-D 漏账补齐）。
 *
 * 关键回归面：providerCallId / diff / sessionScope 三字段此前在发射点被
 * 丢弃——TUI 审批面板因此降级（无 diff 预览、仅 2 选项）。构造结果必须能
 * 被 @pico/protocol parseApprovalRequestedPayload 结构化读回（构造与解析
 * 成对锚定，防止 wire 语义漂移）。
 */

function toolNotice(overrides: Partial<ApprovalNotice> = {}): ApprovalNotice {
  return {
    taskId: "approval_1",
    toolName: "edit_file",
    args: JSON.stringify({ path: "a.txt", new_string: "b", old_string: "a" }),
    providerCallId: "call_1",
    message: "需要修改 a.txt",
    preview: { target: "a.txt", summary: "修改 a.txt" },
    ...overrides,
    kind: "tool",
  };
}

function withoutPreview(notice: ApprovalNotice): ApprovalNotice {
  const copy: { -readonly [K in keyof ApprovalNotice]: ApprovalNotice[K] } = { ...notice };
  delete copy.preview;
  return copy;
}

test("buildApprovalRequestedPayload carries providerCallId/diff/sessionScope on the wire", () => {
  const payload = buildApprovalRequestedPayload(
    toolNotice({
      diff: "--- a.txt\n+++ a.txt\n@@\n-a\n+b",
      sessionScope: { type: "file", path: "a.txt", access: "edit" },
    }),
    "run_1",
  );
  const request = payload["request"] as Record<string, unknown>;
  assert.equal(request["providerCallId"], "call_1");
  assert.equal(request["diff"], "--- a.txt\n+++ a.txt\n@@\n-a\n+b");
  const scope = request["sessionScope"] as Record<string, unknown>;
  assert.equal(scope["type"], "file");
  assert.equal(scope["path"], "a.txt");
  assert.equal(scope["access"], "edit");
  // 基础面保持：approvalId/runId 顶层 + title/detail/toolName/args/command/risk。
  assert.equal(payload["approvalId"], "approval_1");
  assert.equal(payload["runId"], "run_1");
  assert.equal(request["command"], "a.txt");
  assert.equal(request["kind"], "tool");
  assert.equal(request["risk"], "high");

  // 构造 → 解析成对：view 读回全部新字段（TUI 消费面同源语义）。
  const view = parseApprovalRequestedPayload(payload);
  assert.ok(view);
  assert.equal(view.providerCallId, "call_1");
  assert.equal(view.diff, "--- a.txt\n+++ a.txt\n@@\n-a\n+b");
  assert.deepEqual(view.sessionScope, { type: "file", path: "a.txt", access: "edit" });
});

test("network session scope survives the approval wire", () => {
  const payload = buildApprovalRequestedPayload(
    toolNotice({ toolName: "hook_network", sessionScope: { type: "network" } }),
    "run_network",
  );
  assert.deepEqual(parseApprovalRequestedPayload(payload)?.sessionScope, { type: "network" });
});

test("buildApprovalRequestedPayload omits absent optionals and never infers Plan from tool name", () => {
  // bash 无 diff/无 sessionScope（引擎 computeApprovalDiff 对非编辑工具返回 undefined）。
  const toolPayload = buildApprovalRequestedPayload(
    withoutPreview(toolNotice({ toolName: "bash" })),
    "run_1",
  );
  const toolRequest = toolPayload["request"] as Record<string, unknown>;
  assert.ok(!("diff" in toolRequest));
  assert.ok(!("sessionScope" in toolRequest));
  assert.ok(!("command" in toolRequest));

  const namedLikeOldPlan = buildApprovalRequestedPayload(
    toolNotice({ toolName: "submit_plan" }),
    "run_1",
  );
  assert.equal((namedLikeOldPlan["request"] as Record<string, unknown>)["kind"], "tool");
});

test("fresh ask mode asks before the first workspace write", async () => {
  const manager = new ApprovalManager(60_000);
  let requested: ApprovalNotice | undefined;
  const middleware = buildPermissionMiddleware(
    (notice) => {
      requested = notice;
      manager.resolveApproval(notice.taskId, false, "test rejection");
    },
    process.cwd(),
    undefined,
    manager,
    { sessionId: "fresh-session", permissionMode: DEFAULT_PERMISSION_MODE },
  );

  const decision = await middleware({
    id: "write-call-1",
    name: "write_file",
    arguments: JSON.stringify({ path: "first-write.txt", content: "blocked" }),
  });

  assert.equal(DEFAULT_PERMISSION_MODE, "ask");
  assert.equal(requested?.toolName, "write_file");
  assert.equal(decision.allowed, false);
});

test("disabled session grants neither inherit nor persist approval scope", async () => {
  const manager = new ApprovalManager(60_000);
  const sessionId = "isolated-graph-operator-session";
  const workDir = process.cwd();
  const workspaceRoots = WorkspaceRoots.createSync(workDir);
  const settings = {
    sessionId,
    permissionMode: DEFAULT_PERMISSION_MODE,
    additionalDirectories: [],
  };
  let requested = 0;
  globalSessionPermissionGrants.add(sessionId, workDir, {
    type: "file",
    path: `${workDir}/operator-write.txt`,
    access: "edit",
  });
  const middleware = buildPermissionMiddleware(
    (notice) => {
      requested += 1;
      manager.resolveApprovalForSession(notice.taskId, "test session approval");
    },
    workDir,
    undefined,
    manager,
    settings,
    workspaceRoots,
    undefined,
    undefined,
    undefined,
    () => "ask",
    { allowSessionGrants: false },
  );
  const call = {
    id: "isolated-write",
    name: "write_file",
    arguments: JSON.stringify({ path: "operator-write.txt", content: "bounded" }),
  };

  try {
    assert.equal((await middleware(call)).allowed, true);
    assert.equal((await middleware({ ...call, id: "isolated-write-again" })).allowed, true);
    assert.equal(requested, 2);
    assert.equal(settings.permissionMode, "ask");
  } finally {
    globalSessionPermissionGrants.clear(sessionId, workDir);
  }
});
