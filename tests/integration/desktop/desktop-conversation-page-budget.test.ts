import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type {
  ConversationView,
  RunView,
  TimelineItem,
} from "../../../apps/desktop/src/renderer/model.js";
import { buildConversationItems } from "../../../apps/desktop/src/renderer/conversation/conversation-page-view.js";

/** GOV-24 baseline: the page is a composition shell; domains live in their hooks. */
const CONVERSATION_PAGE_LINE_BUDGET = 420;

test("conversation page stays a composition container within its line budget", async () => {
  const source = await readFile(
    new URL("../../../apps/desktop/src/renderer/pages/ConversationPage.tsx", import.meta.url),
    "utf8",
  );
  const lines = source.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n").length;
  assert.ok(
    lines <= CONVERSATION_PAGE_LINE_BUDGET,
    `ConversationPage.tsx 现有 ${lines} 行，超出预算 ${CONVERSATION_PAGE_LINE_BUDGET}；请把域逻辑移入 conversation/useConversation*`,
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
  // Streaming/live transcript projection must not grow back into the container.
  assert.doesNotMatch(source, /timelineItemToConversationItem|buildConversationItems/u);
  assert.doesNotMatch(source, /pendingToolApprovalFromTranscript/u);
});

test("live timeline projection stays out of thinking rows and keeps persisted items first", () => {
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
