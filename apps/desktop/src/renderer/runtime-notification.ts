import { isTerminalRunStatus, type RuntimeNotification } from "@pico/protocol";
import { isRecord } from "@pico/core/json";
import type { AppData } from "./model.js";
import { workspaceSessionKey } from "./workspace-session.js";
import { parseDesktopToolApproval } from "./runtime-projections/approval.js";
import { resolveApprovalState, resolvePromptState } from "./conversation/runtime-projection.js";
import { stringValue, numberValue } from "./runtime-projections/projection-values.js";
import { applyProviderRetryNotification } from "./provider-retry.js";
import { applyTimelineNotification } from "./timeline.js";

export function isMemoryNotificationTopic(topic: string): boolean {
  return (
    topic === "memory.changed" || topic === "memory.deleted" || topic === "memory.learning.changed"
  );
}

export function shouldBatchHydrateRuntimeNotification(topic: string): boolean {
  return (
    topic === "plan.updated" ||
    topic === "discovery.updated" ||
    topic.startsWith("session.") ||
    (topic.startsWith("run.") && topic !== "run.started" && topic !== "run.timeline")
  );
}

/** Follow-up work a folded notification schedules; the stream hook executes it. */
export type RuntimeNotificationEffect =
  | { readonly kind: "hydrate-session"; readonly sessionId?: string | undefined }
  | { readonly kind: "hydrate-workspace" }
  | { readonly kind: "refresh-memory" }
  | { readonly kind: "reload-user-memory-settings" }
  | { readonly kind: "bump-execution-learning-revision" }
  | {
      readonly kind: "reload-capabilities";
      readonly skills: boolean;
      readonly mcp: boolean;
    }
  | { readonly kind: "reload-provider-config" }
  | {
      readonly kind: "mark-terminal-runs";
      readonly runs: readonly AppData["runs"][number][];
    };

export interface RuntimeNotificationContext {
  readonly workspacePath: string;
  /** Reads terminal-run state recorded by earlier folds; scoped to the workspace. */
  readonly isTerminalRun: (runId: string) => boolean;
}

export interface FoldedRuntimeNotification {
  readonly data: AppData;
  readonly effects: readonly RuntimeNotificationEffect[];
}

/**
 * Pure fold for one subscription event: scope filtering and event-id
 * deduplication stay in the stream hook; everything here is data only.
 */
export function applyRuntimeNotification(
  data: AppData,
  event: RuntimeNotification,
  context: RuntimeNotificationContext,
): FoldedRuntimeNotification {
  const { workspacePath } = context;
  const payload = isRecord(event.payload) ? event.payload : {};
  const topic = stringValue(event.topic);
  const effects: RuntimeNotificationEffect[] = [];

  if (topic === "run.providerRetry") {
    const runId = stringValue(event.scope.runId);
    const sessionId = stringValue(event.scope.sessionId);
    const run = data.runs.find(
      (candidate) =>
        candidate.workspacePath === workspacePath &&
        candidate.id === runId &&
        candidate.sessionId === sessionId &&
        !isTerminalRunStatus(candidate.status),
    );
    if (!run) return { data, effects };
    const providerRetries = applyProviderRetryNotification(data.providerRetries, event);
    return {
      data: providerRetries === data.providerRetries ? data : { ...data, providerRetries },
      effects,
    };
  }

  if (isMemoryNotificationTopic(topic)) {
    if (topic === "memory.learning.changed") {
      effects.push({ kind: "bump-execution-learning-revision" }, { kind: "refresh-memory" });
    } else if (topic === "memory.changed" && payload.entityType === "settings") {
      effects.push({ kind: "reload-user-memory-settings" });
    } else {
      effects.push({ kind: "refresh-memory" });
    }
    return { data, effects };
  }

  if (topic === "approval.requested") {
    // wire 语义读取经 @pico/protocol parseApprovalRequestedPayload（与 TUI
    // 客户端同源；planId 不回退 approvalId 的兜底语义由此回流）。
    const approval = parseDesktopToolApproval(payload, {
      runId: stringValue(event.scope.runId),
      sessionId: stringValue(event.scope.sessionId) || undefined,
    });
    // Plan cards are recovery-capable controls, so only the durable PlanControl
    // snapshot/projection may create them. Generic approval replay remains display
    // authority for non-Plan approvals only.
    if (!approval || context.isTerminalRun(approval.runId)) return { data, effects };
    return {
      data: {
        ...data,
        approvals: [...data.approvals.filter((item) => item.id !== approval.id), { ...approval }],
      },
      effects,
    };
  }

  if (topic === "prompt.requested") {
    const runId = stringValue(payload.runId ?? event.scope.runId);
    if (context.isTerminalRun(runId)) return { data, effects };
    const prompt = isRecord(payload.prompt) ? payload.prompt : {};
    const options = Array.isArray(prompt.options)
      ? prompt.options.map((item) => (isRecord(item) ? stringValue(item.label) : stringValue(item)))
      : [];
    return {
      data: {
        ...data,
        prompts: [
          ...data.prompts.filter((item) => item.id !== stringValue(payload.promptId)),
          {
            id: stringValue(payload.promptId),
            runId,
            question: stringValue(prompt.question ?? prompt.message, "Pico 需要你的选择"),
            options,
          },
        ],
      },
      effects,
    };
  }

  if (topic === "approval.resolved") {
    return {
      data: resolveApprovalState(data, {
        approvalId: stringValue(payload.approvalId),
        decision: stringValue(payload.decision),
        workspacePath,
        sessionId: stringValue(event.scope.sessionId),
        runId: stringValue(event.scope.runId ?? payload.runId),
      }),
      effects,
    };
  }

  if (topic === "prompt.resolved") {
    return {
      data: resolvePromptState(data, {
        promptId: stringValue(payload.promptId),
        workspacePath,
        sessionId: stringValue(event.scope.sessionId),
        runId: stringValue(event.scope.runId ?? payload.runId),
      }),
      effects,
    };
  }

  if (topic === "run.started") {
    const run = isRecord(payload.run) ? payload.run : {};
    const runId = stringValue(event.scope.runId ?? run.runId);
    const sessionId = stringValue(event.scope.sessionId ?? run.sessionId);
    const conversationKey = sessionId
      ? workspaceSessionKey({ workspacePath, sessionId })
      : undefined;
    let next = data;
    if (runId) {
      const startedRun = {
        id: runId,
        workspacePath,
        ...(sessionId ? { sessionId } : {}),
        description: stringValue(run.description, "会话运行"),
        status: stringValue(run.status, "running"),
        ...(typeof run.version === "number" ? { version: run.version } : {}),
        startedAt: numberValue(run.startedAt, event.at),
        updatedAt: numberValue(run.updatedAt, event.at),
      };
      effects.push({ kind: "mark-terminal-runs", runs: [startedRun] });
      next = {
        ...data,
        runs: [
          startedRun,
          ...data.runs.filter(
            (candidate) => candidate.workspacePath !== workspacePath || candidate.id !== runId,
          ),
        ],
        ...(sessionId && conversationKey
          ? {
              conversations: {
                ...data.conversations,
                [conversationKey]: {
                  ...(data.conversations[conversationKey] ?? {
                    workspacePath,
                    sessionId,
                    items: [],
                    queuedCount: 0,
                  }),
                  runId,
                  items: (data.conversations[conversationKey]?.items ?? []).filter(
                    (candidate) =>
                      (candidate.kind !== "thinking" && candidate.kind !== "assistantMessage") ||
                      candidate.streaming !== true,
                  ),
                },
              },
            }
          : {}),
      };
    }
    effects.push({ kind: "hydrate-session", sessionId: sessionId || undefined });
    return { data: next, effects };
  }

  if (topic === "run.timeline") {
    return {
      data: {
        ...data,
        timeline: applyTimelineNotification(data.timeline, event),
        providerRetries: applyProviderRetryNotification(data.providerRetries, event),
      },
      effects,
    };
  }

  if (topic === "run.finished") {
    effects.push({
      kind: "hydrate-session",
      sessionId: stringValue(event.scope.sessionId) || undefined,
    });
    return {
      data: {
        ...data,
        providerRetries: applyProviderRetryNotification(data.providerRetries, event),
      },
      effects,
    };
  }

  if (topic === "config.updated") {
    const changedCapabilities = Array.isArray(payload.capabilities)
      ? payload.capabilities.map((item) => stringValue(item))
      : [];
    const providerChanged = Array.isArray(payload.providerIds);
    if (
      changedCapabilities.includes("skills") ||
      changedCapabilities.includes("mcp") ||
      changedCapabilities.includes("subagents")
    )
      effects.push({
        kind: "reload-capabilities",
        skills: changedCapabilities.includes("skills"),
        mcp: changedCapabilities.includes("mcp"),
      });
    if (providerChanged) effects.push({ kind: "reload-provider-config" });
    effects.push({ kind: "hydrate-workspace" });
    return { data, effects };
  }

  if (shouldBatchHydrateRuntimeNotification(topic)) {
    effects.push({
      kind: "hydrate-session",
      sessionId: stringValue(event.scope.sessionId) || undefined,
    });
  }
  return { data, effects };
}
