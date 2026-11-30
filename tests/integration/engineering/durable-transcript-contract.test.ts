import assert from "node:assert/strict";
import test from "node:test";
import type { ToolResultEnvelope, TranscriptEntryData } from "@pico/core";
import { assertDurableTranscriptEvent } from "@pico/core";
import type * as HostTranscriptStore from "@pico/transcript-replica/transcript-event-store";
import {
  isDurableTranscriptEvent,
  type TranscriptEvent,
} from "@pico/transcript-replica/transcript-event-store";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;

/** Single-source gate: core `TranscriptEntryData` owns the semantic kind set. */
type CoreEntryKindInventory = {
  logo: true;
  user: true;
  skill: true;
  system: true;
  error: true;
  assistant: true;
  tool: true;
  plan: true;
  goal: true;
  approval: true;
  prompt: true;
  changes: true;
  "run-boundary": true;
  "subagent-activity": true;
  thinking: true;
};
export type CoreEntryKindsAreCanonical = AssertTrue<
  Equal<keyof CoreEntryKindInventory, TranscriptEntryData["kind"]>
>;

/** Durable whitelist gate: host persists exactly these semantic facts. */
type DurableEventTypeInventory = {
  "entry.appended": true;
  "assistant.stream.started": true;
  "assistant.stream.completed": true;
  "assistant.stream.interrupted": true;
  "assistant.response.suppressed": true;
  "tool.started": true;
  "tool.approval.requested": true;
  "subagent.activity.updated": true;
  "subagent.activity.archived": true;
  "transcript.truncated": true;
};
export type DurableEventTypesAreExplicit = AssertTrue<
  Equal<keyof DurableEventTypeInventory, HostTranscriptStore.DurableTranscriptEvent["type"]>
>;

/** Entry union gate: the host event payload is the core union, not a redeclaration. */
type AppendedEntry = Extract<
  HostTranscriptStore.TranscriptEvent,
  { readonly type: "entry.appended" }
>["entry"];
export type AppendedEntryIsCoreEntryData = AssertTrue<Equal<AppendedEntry, TranscriptEntryData>>;

/** Host must not redeclare the authority types; importing them from core is the only path. */
// @ts-expect-error TranscriptEntryData moved to @pico/core; a host redeclaration is drift.
export type HostMustNotExportEntryData = HostTranscriptStore.TranscriptEntryData;
// @ts-expect-error TranscriptToolCallStatus moved to @pico/core; a host redeclaration is drift.
export type HostMustNotExportToolStatus = HostTranscriptStore.TranscriptToolCallStatus;

function transcriptBase(type: string): Record<string, unknown> {
  return {
    eventId: "transcript:1",
    sequence: 1,
    createdAt: 1,
    type,
  };
}

function durableEntry(entry: TranscriptEntryData): Record<string, unknown> {
  return { ...transcriptBase("entry.appended"), entryId: "entry:1", entry };
}

const CANONICAL_ENTRIES: readonly TranscriptEntryData[] = [
  { kind: "logo", model: "test-model" },
  { kind: "user", content: "hi" },
  { kind: "skill", name: "review", args: "{}", trigger: "user-slash" },
  { kind: "system", content: "boot" },
  { kind: "error", message: "boom" },
  { kind: "assistant", content: "answer" },
  { kind: "tool", name: "read_file", args: '{"path":"a"}', status: "success" },
  { kind: "plan", title: "plan", state: "active" },
  { kind: "goal", title: "goal", state: "active" },
  { kind: "approval", title: "approve", state: "waiting" },
  { kind: "prompt", title: "prompt" },
  { kind: "changes", title: "changes" },
  { kind: "run-boundary", runId: "run", status: "succeeded", startedAt: 1 },
  {
    kind: "subagent-activity",
    task: "audit",
    status: "completed",
    mode: "explore",
    completionPolicy: "required",
  },
  { kind: "thinking", content: "reasoning" },
];

test("Core durable transcript contract accepts canonical facts and rejects live-only facts", () => {
  assert.doesNotThrow(() =>
    assertDurableTranscriptEvent({
      ...transcriptBase("tool.started"),
      entryId: "entry:1",
      toolCallId: "tool:1",
      providerCallId: "call:1",
      name: "read_file",
      args: '{"path":"README.md"}',
    }),
  );

  assert.throws(
    () =>
      assertDurableTranscriptEvent({
        ...transcriptBase("assistant.stream.delta"),
        entryId: "entry:1",
        streamId: "stream:1",
        delta: "partial",
      }),
    /presentation-only/u,
  );

  assert.throws(
    () =>
      assertDurableTranscriptEvent({
        ...transcriptBase("entry.appended"),
        entryId: "entry:1",
        entry: { kind: "thinking", content: "   " },
      }),
    /presentation-only/u,
  );
});

test("Core durable contract accepts every canonical entry kind", () => {
  for (const entry of CANONICAL_ENTRIES) {
    assert.doesNotThrow(
      () => assertDurableTranscriptEvent(durableEntry(entry)),
      `entry kind ${entry.kind}`,
    );
  }
});

test("Core durable contract rejects every live-only event type", () => {
  const liveOnlyTypes = [
    "assistant.stream.delta",
    "tool.output",
    "tool.output.truncated",
    "tool.completed",
    "subagent.trace.recorded",
    "subagent.activity.claimed",
    "transcript.cleared",
    "phase.changed",
  ] as const;
  for (const type of liveOnlyTypes) {
    assert.throws(
      () => assertDurableTranscriptEvent(transcriptBase(type)),
      /presentation-only/u,
      type,
    );
  }
});

test("Host durable whitelist matches the core contract for every event type", () => {
  const durableEvents: TranscriptEvent[] = [
    { ...baseEvent("entry.appended"), entryId: "entry:1", entry: { kind: "user", content: "hi" } },
    {
      ...baseEvent("assistant.stream.started"),
      entryId: "entry:1",
      streamId: "stream:1",
      delta: "x",
      entryKind: "assistant",
    },
    {
      ...baseEvent("assistant.stream.completed"),
      entryId: "entry:1",
      streamId: "stream:1",
    },
    {
      ...baseEvent("assistant.stream.interrupted"),
      entryId: "entry:1",
      streamId: "stream:1",
      reason: "abort",
    },
    {
      ...baseEvent("assistant.response.suppressed"),
      entryId: "entry:1",
      reason: "internal-control",
    },
    {
      ...baseEvent("tool.started"),
      entryId: "entry:1",
      toolCallId: "tool:1",
      providerCallId: "call:1",
      name: "read_file",
      args: "{}",
    },
    { ...baseEvent("tool.approval.requested"), toolCallId: "tool:1", summary: "run?" },
    {
      ...baseEvent("subagent.activity.updated"),
      entryId: "entry:1",
      activityId: "activity:1",
      activity: {
        task: "audit",
        status: "completed",
        mode: "explore",
        completionPolicy: "required",
      },
    },
    { ...baseEvent("subagent.activity.archived"), activityId: "activity:1" },
    { ...baseEvent("transcript.truncated"), entryCount: 0, operationId: "rewind:1" },
  ];
  const liveOnlyEvents: TranscriptEvent[] = [
    {
      ...baseEvent("assistant.stream.delta"),
      entryId: "entry:1",
      streamId: "stream:1",
      delta: "x",
    },
    {
      ...baseEvent("tool.output"),
      toolCallId: "tool:1",
      segment: { content: "x", runs: [{ stream: "stdout", length: 1 }] },
    },
    { ...baseEvent("tool.output.truncated"), toolCallId: "tool:1", droppedChars: 1 },
    {
      ...baseEvent("tool.completed"),
      toolCallId: "tool:1",
      summary: "done",
      result: toolEnvelope(),
    },
    {
      ...baseEvent("subagent.trace.recorded"),
      trace: { activityId: "activity:1", traceId: "trace:1", type: "thinking" },
    },
    { ...baseEvent("subagent.activity.claimed"), activityId: "activity:1" },
    { ...baseEvent("transcript.cleared") },
    { ...baseEvent("phase.changed"), phaseId: "phase:1", mode: "idle" },
  ];

  for (const event of durableEvents) {
    assert.equal(isDurableTranscriptEvent(event), true, event.type);
    assert.doesNotThrow(() => assertDurableTranscriptEvent(event), event.type);
  }
  for (const event of liveOnlyEvents) {
    assert.equal(isDurableTranscriptEvent(event), false, event.type);
    assert.throws(() => assertDurableTranscriptEvent(event), /presentation-only/u, event.type);
  }

  const emptyThinking: TranscriptEvent = {
    ...baseEvent("entry.appended"),
    entryId: "entry:1",
    entry: { kind: "thinking", content: "   " },
  };
  assert.equal(isDurableTranscriptEvent(emptyThinking), false);
  assert.throws(() => assertDurableTranscriptEvent(emptyThinking), /presentation-only/u);

  const logo: TranscriptEvent = {
    ...baseEvent("entry.appended"),
    entryId: "entry:1",
    entry: { kind: "logo", model: "test-model" },
  };
  assert.equal(isDurableTranscriptEvent(logo), true);
  assert.doesNotThrow(() => assertDurableTranscriptEvent(logo));
});

function baseEvent<T extends TranscriptEvent["type"]>(type: T) {
  return { eventId: `event:${type}`, sequence: 1, createdAt: 1, type };
}

function toolEnvelope(): ToolResultEnvelope {
  return {
    version: 1,
    toolCallId: "call:1",
    toolName: "read_file",
    status: "succeeded",
    rawSizeBytes: 2,
    sha256: "0".repeat(64),
    projection: { version: 1, mode: "full", text: "ok", strategy: "inline", truncated: false },
    deliveryTruncated: false,
  };
}
