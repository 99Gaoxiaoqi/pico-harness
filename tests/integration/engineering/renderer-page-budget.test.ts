import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { buildConversationItems } from "../../../apps/desktop/src/renderer/conversation/conversation-page-view.js";
import type {
  ConversationView,
  RunView,
  TimelineItem,
} from "../../../apps/desktop/src/renderer/model.js";

/**
 * GOV-24：ConversationPage 只做路由/布局/域组合。
 *
 * 旧页面（2,133 行、裸 form 控件）必须继续沉淀到 conversation/ 下的 hook 与视图模块；
 * 页面回涨、重新引入未封装的控件或把实时投影搬回页面时此测试失败。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const pagePath = resolve(repositoryRoot, "apps/desktop/src/renderer/pages/ConversationPage.tsx");
const PAGE_LINE_BUDGET = 420;

test("ConversationPage 保持拆分后的行数预算与组合结构", async () => {
  const source = await readFile(pagePath, "utf8");
  const lineCount = source.split(/\r?\n/u).filter((line) => line.length > 0).length;
  assert.ok(
    lineCount <= PAGE_LINE_BUDGET,
    `ConversationPage 现有 ${lineCount} 行，超过预算 ${PAGE_LINE_BUDGET}；请把新增逻辑下沉到 conversation/ hook`,
  );
  for (const hook of [
    "useConversationPageModel",
    "useConversationSubmission",
    "useConversationWorkbar",
    "useConversationItemInspector",
    "useConversationModeControls",
    "useConversationGoalController",
    "useConversationApproval",
  ])
    assert.match(source, new RegExp(`${hook}\\(`, "u"), `${hook} 应由页面组合`);
  for (const section of [
    "ConversationPageHeader",
    "ConversationPageComposer",
    "ConversationPageTranscript",
  ])
    assert.match(source, new RegExp(`<${section}`, "u"), `${section} 应承担页面区域`);
  assert.doesNotMatch(source, /timelineItemToConversationItem|buildConversationItems/u);
  assert.doesNotMatch(source, /pendingToolApprovalFromTranscript/u);
});

test("ConversationPage 不直接渲染裸表单控件，统一走 ui/primitives", async () => {
  const source = await readFile(pagePath, "utf8");
  const rawControl = /<(button|input|select|textarea)\b/u.exec(source);
  assert.equal(
    rawControl?.[0],
    undefined,
    `ConversationPage 使用了裸 <${rawControl?.[1]}>, 请改用 ui/primitives 的 Button/TextField/SelectField`,
  );
});

test("实时 timeline 投影保持 persisted 优先并跳过 thinking 行", () => {
  const run: RunView = {
    id: "run-1",
    workspacePath: "/workspace",
    sessionId: "session-1",
    description: "",
    status: "running",
    startedAt: 1,
    updatedAt: 2,
  };
  const conversation: ConversationView = {
    sessionId: "session-1",
    workspacePath: "/workspace",
    queuedCount: 0,
    items: [{ id: "message-1", kind: "userMessage", text: "继续" }],
  };
  const timeline: readonly TimelineItem[] = [
    {
      id: "thinking-1",
      kind: "message",
      eventType: "assistant.thinking",
      title: "思考",
      runId: "run-1",
      at: 3,
    },
    {
      id: "answer-1",
      kind: "message",
      eventType: "assistant.message",
      title: "回答",
      detail: "结果",
      runId: "run-1",
      at: 4,
    },
  ];
  const items = buildConversationItems({
    conversation,
    activeRun: run,
    timeline,
    approvals: [],
    prompts: [],
    sessionRuns: [run],
    pendingProviderCallId: undefined,
  });
  assert.deepEqual(
    items.map((item) => item.id),
    ["message-1", "answer-1"],
  );
  assert.equal(items[1]?.kind, "assistantMessage");
});
