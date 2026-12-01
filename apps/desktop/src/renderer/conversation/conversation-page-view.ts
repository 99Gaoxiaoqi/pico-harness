import type {
  ApprovalView,
  ConversationView,
  PromptView,
  RunView,
  TimelineItem,
  ToolApprovalView,
} from "../model.js";
import {
  mergeConversationItemGroups,
  omitApprovalAuditItems,
  removeSupersededActiveTools,
} from "./items.js";
import { pendingToolApprovalFromTranscript } from "./runtime-projection.js";
import { timelineItemToConversationItem } from "./timeline-view.js";
import type { ConversationItemView } from "./conversation-types.js";

/**
 * Live Runs arrive as `TimelineItem` rows while persisted transcript entries already use
 * `ConversationItemView`. Keep that merge out of the page container so the page only
 * composes domains and layout.
 */
export function buildConversationItems({
  conversation,
  activeRun,
  timeline,
  approvals,
  prompts,
  sessionRuns,
  pendingProviderCallId,
}: {
  readonly conversation: ConversationView | undefined;
  readonly activeRun: RunView | undefined;
  readonly timeline: readonly TimelineItem[];
  readonly approvals: readonly ApprovalView[];
  readonly prompts: readonly PromptView[];
  readonly sessionRuns: readonly RunView[];
  readonly pendingProviderCallId: string | undefined;
}): readonly ConversationItemView[] {
  const persisted = removeSupersededActiveTools(conversation?.items ?? []).filter(
    (item) =>
      Boolean(activeRun) ||
      !((item.kind === "approval" || item.kind === "prompt") && item.state === "pending"),
  );
  const live = activeRun
    ? timeline
        // The process disclosure and composer already show live Run progress.
        .filter((item) => item.runId === activeRun.id && item.eventType !== "assistant.thinking")
        .map(timelineItemToConversationItem)
    : [];
  const runIds = new Set(sessionRuns.map((run) => run.id));
  const decisions: ConversationItemView[] = [
    ...approvals
      .filter((approval) => runIds.has(approval.runId))
      .map(
        (approval): ConversationItemView => ({
          id: `approval:${approval.id}`,
          kind: "approval",
          title: approval.title,
          detail: approval.detail,
          state: "pending",
        }),
      ),
    ...prompts
      .filter((prompt) => runIds.has(prompt.runId))
      .map(
        (prompt): ConversationItemView => ({
          id: `prompt:${prompt.id}`,
          kind: "prompt",
          question: prompt.question,
          state: "pending",
        }),
      ),
  ];
  const goal =
    conversation?.goalItem && !persisted.some((item) => item.id === conversation.goalItem?.id)
      ? [conversation.goalItem]
      : [];
  const discovery = conversation?.discoveryItem ? [conversation.discoveryItem] : [];
  return omitApprovalAuditItems(
    mergeConversationItemGroups(persisted, goal, discovery, live, decisions),
    pendingProviderCallId,
  );
}

export function pendingToolApprovalView(
  pending: Extract<ConversationItemView, { readonly kind: "approval" }> | undefined,
  activeRun: RunView | undefined,
  sessionId: string | undefined,
): ToolApprovalView | undefined {
  return pending?.toolName && pending.providerCallId && activeRun
    ? {
        id: pending.id.slice("approval:".length),
        runId: activeRun.id,
        sessionId,
        title: pending.title,
        detail: pending.detail,
        risk: pending.risk ?? "medium",
        kind: "tool",
        toolName: pending.toolName,
        providerCallId: pending.providerCallId,
        command: pending.command,
        diff: pending.diff,
        sessionScope: pending.sessionScope,
      }
    : undefined;
}

export function selectPendingApproval({
  approvals,
  runIds,
  persistedApprovalView,
  activeRun,
  sessionId,
}: {
  readonly approvals: readonly ApprovalView[];
  readonly runIds: ReadonlySet<string>;
  readonly persistedApprovalView: ToolApprovalView | undefined;
  readonly activeRun: RunView | undefined;
  readonly sessionId: string | undefined;
}): ApprovalView | undefined {
  return (
    approvals
      .filter(
        (item) => runIds.has(item.runId) && (item.kind === "plan" || item.runId === activeRun?.id),
      )
      .at(-1) ??
    persistedApprovalView ??
    approvals.findLast((item) => item.kind === "plan" && item.sessionId === sessionId)
  );
}

export function readPersistedToolApproval(
  conversation: ConversationView | undefined,
  activeRun: RunView | undefined,
): Extract<ConversationItemView, { readonly kind: "approval" }> | undefined {
  return activeRun
    ? pendingToolApprovalFromTranscript(conversation?.items ?? [], activeRun.id)
    : undefined;
}
