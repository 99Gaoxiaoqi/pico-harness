import { createHash } from "node:crypto";
import type { Message } from "@pico/core";
import {
  isSafeSubagentPresetId,
  parseStrictRuntimeParams,
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type RuntimeInputAttachment,
  type RuntimeSkillReference,
  type RuntimeUserDefaults,
  type RuntimeUserInput,
} from "@pico/protocol";
import type { TranscriptEvent } from "@pico/transcript-replica/transcript-event-store";
import { isJsonRecord, requireText } from "./index.js";
import type { Session } from "./session.js";

export function firstSendRequestFingerprint(params: {
  readonly sessionId?: string;
  readonly input: RuntimeUserInput;
  readonly initialSettings?: RuntimeUserDefaults;
  readonly behavior?: "auto" | "steer" | "queue" | "replace";
  readonly expectedRunId?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sessionId: params.sessionId ?? null,
        input: params.input,
        initialSettings: params.initialSettings ?? null,
        behavior: params.behavior ?? "auto",
        expectedRunId: params.expectedRunId ?? null,
      }),
    )
    .digest("hex");
}

export function desktopRunStartIdempotencyKey(
  source: "send" | "queue" | "goal",
  key: string,
): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return `desktop-${source}-run:${digest}`;
}

/** Persist a user-triggered Skill card beside the display-only input message. */
export async function ensureDesktopSkillTranscriptEntry(
  session: Session,
  input: Extract<RuntimeUserInput, { kind: "skill" }>,
  messageId: string,
): Promise<void> {
  const eventId = `desktop-skill:${messageId}`;
  const snapshot = await session.readHydrationSnapshot();
  if (snapshot.transcriptEvents.some((event) => event.eventId === eventId)) return;
  const sequence = (snapshot.transcriptEvents.at(-1)?.sequence ?? 0) + 1;
  const event = {
    eventId,
    sequence,
    createdAt: Date.now(),
    type: "entry.appended",
    entryId: `desktop-skill-entry:${messageId}`,
    entry: {
      kind: "skill",
      name: input.name,
      args: input.args ?? "",
      trigger: "user-slash",
    },
  } satisfies TranscriptEvent;
  await session.recordTranscriptEvent(event, { eventId: `desktop-transcript:${eventId}` });
}

export function normalizeRuntimeUserInput(value: RuntimeUserInput): RuntimeUserInput {
  if (!isJsonRecord(value)) {
    throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, "input 必须是对象");
  }
  // Reuse the exact protocol shape gate for internal callers as well.
  parseStrictRuntimeParams("session.send", {
    workspacePath: "/",
    input: value,
    idempotencyKey: "validate",
  });
  const kind = value["kind"];
  if (kind === "text") {
    const attachments = normalizeInputAttachments(value["attachments"]);
    const mode = value["orchestrationMode"];
    if (mode !== undefined && mode !== "graph" && mode !== "swarm")
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.INVALID_PARAMS,
        "input.orchestrationMode 必须是 graph 或 swarm",
      );
    return {
      kind,
      text:
        (value.skills || attachments?.length) && typeof value["text"] === "string"
          ? value["text"].trim() || (attachments?.length ? "请查看附件" : "")
          : requireText(value["text"], "input.text"),
      ...(attachments ? { attachments } : {}),
      ...(value.skills ? { skills: value.skills as readonly RuntimeSkillReference[] } : {}),
      ...(mode ? { orchestrationMode: mode } : {}),
    };
  }
  if (kind === "skill") {
    const args = value["args"];
    if (args !== undefined && typeof args !== "string") {
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, "input.args 必须是字符串");
    }
    return {
      kind,
      name: requireText(value["name"], "input.name"),
      ...(typeof args === "string" ? { args } : {}),
    };
  }
  if (kind === "agent") {
    const subagentId = value["subagentId"];
    if (subagentId !== undefined && !isSafeSubagentPresetId(subagentId)) {
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, "input.subagentId 无效");
    }
    return {
      kind,
      name: requireText(value["name"], "input.name"),
      task: requireText(value["task"], "input.task"),
      ...(typeof subagentId === "string" ? { subagentId } : {}),
    };
  }
  throw new RuntimeProtocolError(
    RUNTIME_ERROR_CODES.INVALID_PARAMS,
    `input.kind 不支持: ${String(kind)}`,
  );
}

export function runtimeInputForRevisedMessage(
  message: Message | undefined,
  text: string,
): RuntimeUserInput {
  if (!message) return normalizeRuntimeUserInput({ kind: "text", text });
  const providerData = message.providerData;
  const skills = Array.isArray(providerData?.["skills"])
    ? providerData["skills"].flatMap((value): RuntimeSkillReference[] => {
        if (!isJsonRecord(value) || typeof value["name"] !== "string") return [];
        return [
          {
            name: value["name"],
            ...(typeof value["sourceId"] === "string" ? { sourceId: value["sourceId"] } : {}),
            ...(typeof value["sourcePath"] === "string" ? { sourcePath: value["sourcePath"] } : {}),
          },
        ];
      })
    : [];
  const orchestrationMode = providerData?.["picoDesktopOrchestrationMode"];
  return normalizeRuntimeUserInput({
    kind: "text",
    text,
    ...(skills.length > 0 ? { skills } : {}),
    ...(orchestrationMode === "graph" || orchestrationMode === "swarm"
      ? { orchestrationMode }
      : {}),
  });
}

/**
 * text 输入附件的 daemon 侧再校验（协议参数门已是第一道；本函数兜住内部
 * 调用方如队列重放）。合法形状原样保留，缺省返回 undefined，malformed 抛
 * INVALID_PARAMS。引用附件大小、归属与摘要由会话解析器核验。
 */
function normalizeInputAttachments(value: unknown): readonly RuntimeInputAttachment[] | undefined {
  if (value === undefined) return undefined;
  // normalizeRuntimeUserInput has already applied the shared strict protocol gate.
  return (value as readonly RuntimeInputAttachment[]).map((attachment) =>
    attachment.type === "artifact"
      ? { type: "artifact", artifactId: attachment.artifactId, digest: attachment.digest }
      : { type: "image_base64", mimeType: attachment.mimeType, data: attachment.data },
  );
}

export function isRuntimeActivation(input: RuntimeUserInput): boolean {
  return input.kind !== "text" || (input.skills?.length ?? 0) > 0;
}

export function runtimeInputTitle(input: RuntimeUserInput): string {
  if (input.kind === "agent") return input.task;
  if (input.kind === "skill") {
    return [`/${input.name}`, input.args?.trim()].filter(Boolean).join(" ");
  }
  return input.text || input.skills?.map((skill) => `/${skill.name}`).join(" ") || "";
}

export function runtimeInputDisplay(input: RuntimeUserInput): string {
  if (input.kind === "agent") return [`@${input.name}`, input.task.trim()].join(" ");
  if (input.kind === "skill") {
    return [`/${input.name}`, input.args?.trim()].filter(Boolean).join(" ");
  }
  return input.text.trim() || input.skills?.map((skill) => `/${skill.name}`).join(" ") || "";
}

export function isTerminalRunStatus(status: string): boolean {
  return status === "cancelled" || status === "failed" || status === "succeeded";
}
