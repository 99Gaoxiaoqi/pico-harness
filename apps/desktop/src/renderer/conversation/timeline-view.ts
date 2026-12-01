import type { TimelineItem } from "../model.js";
import { modelCommunicationDiagnostic, providerStatusDiagnostic } from "../provider-retry.js";
import { subagentMetadata } from "./subagent-navigation.js";
import type { ConversationItemView } from "./conversation-types.js";

/** Project one live Runtime timeline item into the durable conversation view model. */
export function timelineItemToConversationItem(item: TimelineItem): ConversationItemView {
  if (item.kind === "plan") {
    return {
      id: item.id,
      kind: "plan",
      title: item.title,
      steps: [
        { id: `${item.id}:step`, title: item.detail ?? item.title, state: item.state ?? "active" },
      ],
      at: item.at,
    };
  }
  if (item.kind === "tool") {
    return {
      id: item.id,
      kind: "tool",
      toolName: typeof item.data?.toolName === "string" ? item.data.toolName : item.title,
      toolCallId:
        typeof item.data?.providerCallId === "string" ? item.data.providerCallId : undefined,
      title: item.title,
      detail: item.detail,
      state: item.state ?? "active",
      at: item.at,
    };
  }
  if (item.kind === "agent") {
    return {
      id: item.id,
      kind: "subagent",
      name: typeof item.data?.agentName === "string" ? item.data.agentName : item.title,
      title: item.title,
      ...subagentMetadata(item.data ?? {}),
      detail: item.detail,
      state: item.state ?? "active",
      at: item.at,
    };
  }
  if (item.eventType === "assistant.message") {
    return { id: item.id, kind: "assistantMessage", text: item.detail ?? item.title, at: item.at };
  }
  const modelDiagnostic = modelCommunicationDiagnostic(item.detail ?? item.title);
  const statusDiagnostic = providerStatusDiagnostic(item.detail ?? item.title);
  return {
    id: item.id,
    kind: "status",
    title:
      item.state === "failed" && (modelDiagnostic || statusDiagnostic)
        ? (modelDiagnostic?.title ?? statusDiagnostic?.title ?? item.title)
        : item.title,
    detail:
      item.state === "failed" && (modelDiagnostic || statusDiagnostic) ? undefined : item.detail,
    tone: item.state === "failed" ? "error" : item.state === "done" ? "success" : "neutral",
    at: item.at,
  };
}

export function newTaskGreeting(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 6) return "夜深了，先从一件小事开始。";
  if (hour < 11) return "早上好，今天想推进什么？";
  if (hour < 14) return "中午好，今天想推进什么？";
  if (hour < 18) return "下午好，适合慢慢推进。";
  return "晚上好，想先解决什么？";
}
