import assert from "node:assert/strict";
import test from "node:test";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import { createTypedRuntimeRequest } from "../../../packages/protocol/src/index.js";
import { createDesktopInteractionRequestHandlers } from "../../../packages/pico-host/src/desktop-interaction-request-handlers.js";

test("interaction handlers fail closed when the host has not wired the capability", async () => {
  const handlers = createDesktopInteractionRequestHandlers({
    wakeWorkspace: () => undefined,
  });
  await assert.rejects(
    Promise.resolve().then(() =>
      handlers["approval.respond"]!(
        createTypedRuntimeRequest("approval.respond", {
          workspacePath: "/workspace",
          approvalId: "a1",
          decision: "allow_once",
        }),
      ),
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      handlers["prompt.respond"]!(
        createTypedRuntimeRequest("prompt.respond", {
          workspacePath: "/workspace",
          promptId: "p1",
          answer: "yes",
        }),
      ),
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      handlers["prompt.cancel"]!(
        createTypedRuntimeRequest("prompt.cancel", {
          workspacePath: "/workspace",
          promptId: "p1",
          reason: "user",
        }),
      ),
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      handlers["plan.respond"]!(
        createTypedRuntimeRequest("plan.respond", {
          workspacePath: "/workspace",
          sessionId: "s1",
          planId: "plan-1",
          action: "execute",
          expectedRevision: 1,
          expectedSessionSequence: 1,
          controlEpoch: "epoch",
        }),
      ),
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
  );
});

test("approval and prompt responses wake Goal continuation after delivery", async () => {
  const wakes: string[] = [];
  const calls: string[] = [];
  const handlers = createDesktopInteractionRequestHandlers({
    interactions: {
      respondApproval: async (input) => {
        calls.push(`approval:${input.approvalId}`);
        return { accepted: true, alreadyResolved: false };
      },
      respondPrompt: async (input) => {
        calls.push(`prompt:${input.promptId}`);
        return { accepted: true, alreadyResolved: false };
      },
      cancelPrompt: (input) => {
        calls.push(`cancel:${input.promptId}`);
        return { cancelled: true };
      },
    },
    wakeWorkspace: (workspacePath) => wakes.push(workspacePath),
  });

  assert.deepEqual(
    await handlers["approval.respond"]!(
      createTypedRuntimeRequest("approval.respond", {
        workspacePath: "/workspace",
        approvalId: "a1",
        decision: "allow_once",
      }),
    ),
    { accepted: true, alreadyResolved: false },
  );
  assert.deepEqual(
    await handlers["prompt.respond"]!(
      createTypedRuntimeRequest("prompt.respond", {
        workspacePath: "/workspace",
        promptId: "p1",
        answer: "yes",
      }),
    ),
    { accepted: true, alreadyResolved: false },
  );
  assert.deepEqual(
    await handlers["prompt.cancel"]!(
      createTypedRuntimeRequest("prompt.cancel", {
        workspacePath: "/workspace",
        promptId: "p2",
        reason: "user",
      }),
    ),
    { cancelled: true },
  );
  assert.deepEqual(calls, ["approval:a1", "prompt:p1", "cancel:p2"]);
  assert.deepEqual(wakes, ["/workspace"]);
});

test("plan responses project the durable result and wake Goal continuation", async () => {
  const wakes: string[] = [];
  const handlers = createDesktopInteractionRequestHandlers({
    planControl: {
      respond: async (input) => ({
        accepted: true,
        projection: {
          sessionId: input.sessionId,
          sessionSequence: input.expectedSessionSequence,
          proposals: [],
        },
        run: { runId: "run-1" },
      }),
    },
    wakeWorkspace: (workspacePath) => wakes.push(workspacePath),
  });

  assert.deepEqual(
    await handlers["plan.respond"]!(
      createTypedRuntimeRequest("plan.respond", {
        workspacePath: "/workspace",
        sessionId: "s1",
        planId: "plan-1",
        action: "execute",
        expectedRevision: 2,
        expectedSessionSequence: 3,
        controlEpoch: "epoch",
      }),
    ),
    {
      accepted: true,
      projection: { sessionId: "s1", sessionSequence: 3, proposals: [] },
      run: { runId: "run-1" },
    },
  );
  assert.deepEqual(wakes, ["/workspace"]);
});
