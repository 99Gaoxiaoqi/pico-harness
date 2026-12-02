import assert from "node:assert/strict";
import test from "node:test";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import { createTypedRuntimeRequest } from "../../../packages/protocol/src/index.js";
import {
  DesktopWorkbarQueryService,
  type DesktopWorkbarQueryContext,
} from "../../../packages/pico-host/src/desktop-workbar-query-service.js";
import type { SqliteSessionWorkbarRepository } from "@pico/storage";

type Calls = string[];

function createHarness() {
  const calls: Calls = [];
  const published: string[] = [];
  const repository = {
    queryTasks: (input: unknown) => {
      calls.push(`queryTasks:${JSON.stringify(input)}`);
      return { revision: 4, tasks: [] };
    },
    createTask: (input: unknown) => {
      calls.push(`createTask:${JSON.stringify(input)}`);
      return { revision: 5, task: { taskId: "task-1" } };
    },
    updateTask: (input: unknown) => {
      calls.push(`updateTask:${JSON.stringify(input)}`);
      return { revision: 6, task: { taskId: "task-1" } };
    },
    queryArtifacts: (input: unknown) => {
      calls.push(`queryArtifacts:${JSON.stringify(input)}`);
      return { revision: 7, artifacts: [] };
    },
    readArtifactChunk: (input: unknown) => {
      calls.push(`readArtifactChunk:${JSON.stringify(input)}`);
      return { data: "chunk" };
    },
    appendArtifactChunk: (input: { content: Buffer }) => {
      calls.push(`appendArtifactChunk:${input.content.toString("utf8")}`);
      return { revision: 8 };
    },
    queryTrace: (input: unknown) => {
      calls.push(`queryTrace:${JSON.stringify(input)}`);
      return { revision: 9, entries: [] };
    },
  } as unknown as SqliteSessionWorkbarRepository;
  const context: DesktopWorkbarQueryContext = {
    picoHome: "/pico-home",
    now: () => 1,
    requireTrustedSession: async () => "/canonical",
    workbarRepository: () => repository,
    withWorkbarErrors: (operation) => operation(),
    publishWorkbarResource: (workspacePath, sessionId, resource, value) =>
      published.push(`${workspacePath}:${sessionId}:${resource}:${value.revision ?? "-"}`),
    peekWorkspaceRun: async () => undefined,
    ensureWorkspaceRuntime: async () => undefined,
    getAgentGraphApplicationService: async () => undefined,
  };
  return { service: new DesktopWorkbarQueryService(context), calls, published };
}

test("task queries and commands route through the workbar repository", async () => {
  const { service, calls, published } = createHarness();
  const queried = await service.querySessionTasks(
    createTypedRuntimeRequest("session.tasks.query", {
      workspacePath: "/workspace",
      sessionId: "s1",
      limit: 5,
    }).params,
  );
  assert.deepEqual(queried, { revision: 4, tasks: [] });

  const created = await service.commandSessionTasks(
    createTypedRuntimeRequest("session.tasks.command", {
      workspacePath: "/workspace",
      sessionId: "s1",
      action: "create",
      title: "Plan",
      expectedRevision: 4,
      idempotencyKey: "create-1",
    }).params,
  );
  assert.deepEqual(created, { revision: 5, task: { taskId: "task-1" } });
  assert.deepEqual(published, ["/canonical:s1:tasks:5"]);
  assert.match(calls[0]!, /queryTasks:.*"sessionId":"s1".*"limit":5/u);
  assert.match(calls[1]!, /createTask:.*"title":"Plan".*"idempotencyKey":"create-1".*$/u);

  await assert.rejects(
    service.commandSessionTasks(
      createTypedRuntimeRequest("session.tasks.command", {
        workspacePath: "/workspace",
        sessionId: "s1",
        action: "update",
        expectedRevision: 5,
        idempotencyKey: "update-1",
      }).params,
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.INVALID_PARAMS,
  );
});

test("artifact chunk reads and canonical base64 writes stay at the query boundary", async () => {
  const { service, calls, published } = createHarness();
  await assert.rejects(
    service.querySessionArtifacts(
      createTypedRuntimeRequest("session.artifacts.query", {
        workspacePath: "/workspace",
        sessionId: "s1",
        action: "read_chunk",
      }).params,
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.INVALID_PARAMS,
  );

  const chunk = await service.querySessionArtifacts(
    createTypedRuntimeRequest("session.artifacts.query", {
      workspacePath: "/workspace",
      sessionId: "s1",
      action: "read_chunk",
      artifactId: "artifact-1",
      offsetBytes: 0,
      limitBytes: 16,
    }).params,
  );
  assert.deepEqual(chunk, { data: "chunk" });

  const appended = await service.commandSessionArtifacts(
    createTypedRuntimeRequest("session.artifacts.command", {
      workspacePath: "/workspace",
      sessionId: "s1",
      action: "append",
      ingestId: "ingest-1",
      offsetBytes: 0,
      contentBase64: Buffer.from("hello").toString("base64"),
    }).params,
  );
  assert.deepEqual(appended, { revision: 8 });
  assert.deepEqual(published, ["/canonical:s1:artifacts:8"]);
  assert.ok(calls.includes("appendArtifactChunk:hello"));

  await assert.rejects(
    service.commandSessionArtifacts(
      createTypedRuntimeRequest("session.artifacts.command", {
        workspacePath: "/workspace",
        sessionId: "s1",
        action: "append",
        ingestId: "ingest-1",
        offsetBytes: 0,
        contentBase64: "aGVsbG8",
      }).params,
    ),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.INVALID_PARAMS,
  );
});

test("trace queries preserve normalization input and workbar error propagation", async () => {
  const { service, calls } = createHarness();
  const trace = await service.querySessionTrace(
    createTypedRuntimeRequest("session.trace.query", {
      workspacePath: "/workspace",
      sessionId: "s1",
      afterSequence: 2,
      limit: 10,
    }).params,
  );
  assert.deepEqual(trace, { revision: 9, entries: [] });
  assert.match(calls[0]!, /"afterSequence":2.*"limit":10/u);

  const failure = new Error("workbar denied");
  const failing = new DesktopWorkbarQueryService({
    picoHome: "/pico-home",
    now: () => 1,
    requireTrustedSession: async () => "/canonical",
    workbarRepository: () =>
      ({
        queryTasks: () => {
          throw failure;
        },
      }) as unknown as SqliteSessionWorkbarRepository,
    withWorkbarErrors: (operation) => operation(),
    publishWorkbarResource: () => undefined,
    peekWorkspaceRun: async () => undefined,
    ensureWorkspaceRuntime: async () => undefined,
    getAgentGraphApplicationService: async () => undefined,
  });
  await assert.rejects(
    failing.querySessionTasks(
      createTypedRuntimeRequest("session.tasks.query", {
        workspacePath: "/workspace",
        sessionId: "s1",
      }).params,
    ),
    (error: unknown) => error === failure,
  );
});
