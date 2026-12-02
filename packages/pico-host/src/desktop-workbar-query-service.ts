import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonValue, RuntimeRequest } from "@pico/protocol";
import { SqliteDeepResearchStore } from "@pico/storage";
import { join } from "node:path";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import type { SqliteSessionWorkbarRepository } from "@pico/storage";
import { SqliteAgentGraphControlStore } from "@pico/storage/sqlite/agent-graph-control-store";
import { SqliteRuntimeEventStore } from "@pico/storage/sqlite/sqlite-runtime-event-store";
import { projectDeepResearchProgress } from "@pico/core/deep-research";
import { AgentGraphReadOnlyQueryService } from "@pico/runtime";
import { querySessionExecution, querySessionExecutionSummary } from "./session-execution-query.js";
import { createSqliteAgentGraphRuntimeEventQueryPort } from "./product-agent-graph-query-service.js";
import {
  agentGraphLaunchStateFromWorkspaceRun,
  type WorkspaceRunLaunchSnapshot,
} from "./agent-graph-launch-state.js";
import { logger } from "./logger.js";
import { requireJsonRecord, toJsonValue } from "./desktop-protocol-values.js";

/**
 * Workbar projection dependencies. The service owns trust resolution, workbar
 * error mapping, resource notifications and Graph lifecycle hooks.
 */
export interface DesktopWorkbarQueryContext {
  readonly picoHome: string;
  readonly now: () => number;
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly workbarRepository: (workspacePath: string) => SqliteSessionWorkbarRepository;
  readonly withWorkbarErrors: <Result>(operation: () => Result) => Result;
  readonly publishWorkbarResource: (
    workspacePath: string,
    sessionId: string,
    resource: "tasks" | "artifacts",
    value: { readonly revision?: number },
  ) => void;
  readonly peekWorkspaceRun: (
    workspacePath: string,
    runId: string,
  ) => Promise<WorkspaceRunLaunchSnapshot | undefined>;
  readonly ensureWorkspaceRuntime: (workspacePath: string) => Promise<void>;
  readonly getAgentGraphApplicationService: (
    workspacePath: string,
  ) => Promise<{ retryRootWake(wakeId: string): Promise<boolean> } | undefined>;
  readonly stopAgentGraph?: (
    workspacePath: string,
    rootSessionId: string,
    graph: { readonly graphId: string; readonly epoch: number },
  ) => Promise<boolean>;
}

/**
 * Read/write projections behind the session workbar: tasks, artifacts, deep
 * research progress, execution/trace inspection and Graph supervision queries.
 */
export class DesktopWorkbarQueryService {
  constructor(private readonly context: DesktopWorkbarQueryContext) {}

  async querySessionTasks(
    params: RuntimeRequest<"session.tasks.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    return this.context.withWorkbarErrors(() =>
      toJsonValue(
        this.context.workbarRepository(canonical).queryTasks({
          sessionId: params.sessionId,
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.revision !== undefined ? { revision: params.revision } : {}),
        }),
      ),
    );
  }

  async commandSessionTasks(
    params: RuntimeRequest<"session.tasks.command">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const result = this.context.withWorkbarErrors(() => {
      const repository = this.context.workbarRepository(canonical);
      if (params.action === "create") {
        if (!params.title || params.detail === null) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.INVALID_PARAMS,
            "task create 需要 title，detail 不能为 null",
          );
        }
        return repository.createTask({
          sessionId: params.sessionId,
          title: params.title,
          ...(params.detail ? { detail: params.detail } : {}),
          expectedRevision: params.expectedRevision,
          idempotencyKey: params.idempotencyKey,
          ...(params.taskId ? { taskId: params.taskId } : {}),
        });
      }
      if (
        !params.taskId ||
        (params.title === undefined && params.detail === undefined && params.status === undefined)
      ) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INVALID_PARAMS,
          "task update 需要 taskId 和至少一个更新字段",
        );
      }
      return repository.updateTask({
        sessionId: params.sessionId,
        taskId: params.taskId,
        expectedRevision: params.expectedRevision,
        idempotencyKey: params.idempotencyKey,
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.detail !== undefined ? { detail: params.detail } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}),
      });
    });
    this.context.publishWorkbarResource(canonical, params.sessionId, "tasks", {
      revision: result.revision,
    });
    return toJsonValue(result);
  }

  async querySessionResearch(
    params: RuntimeRequest<"session.research.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const store = new SqliteDeepResearchStore({
      storageRoot: resolvePicoPaths(canonical, { picoHome: this.context.picoHome }).workspace.root,
    });
    const run = store.read(params.sessionId);
    return toJsonValue({ run: run ? projectDeepResearchProgress(run) : null });
  }

  async querySessionArtifacts(
    params: RuntimeRequest<"session.artifacts.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    return this.context.withWorkbarErrors(() => {
      const repository = this.context.workbarRepository(canonical);
      if (params.action === "read_chunk") {
        if (!params.artifactId) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.INVALID_PARAMS,
            "read_chunk 需要 artifactId",
          );
        }
        return toJsonValue(
          repository.readArtifactChunk({
            sessionId: params.sessionId,
            artifactId: params.artifactId,
            ...(params.offsetBytes !== undefined ? { offsetBytes: params.offsetBytes } : {}),
            ...(params.limitBytes !== undefined ? { limitBytes: params.limitBytes } : {}),
          }),
        );
      }
      if (params.action === "get" && !params.artifactId) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INVALID_PARAMS,
          "artifact get 需要 artifactId",
        );
      }
      return toJsonValue(
        repository.queryArtifacts({
          sessionId: params.sessionId,
          ...(params.artifactId ? { artifactId: params.artifactId } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.revision !== undefined ? { revision: params.revision } : {}),
        }),
      );
    });
  }

  async commandSessionArtifacts(
    params: RuntimeRequest<"session.artifacts.command">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const repository = this.context.workbarRepository(canonical);
    const requiredRevision = (): number => {
      if (params.expectedRevision === undefined) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INVALID_PARAMS,
          `${params.action} 需要 expectedRevision`,
        );
      }
      return params.expectedRevision;
    };
    const requiredKey = (): string => {
      if (!params.idempotencyKey) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INVALID_PARAMS,
          `${params.action} 需要 idempotencyKey`,
        );
      }
      return params.idempotencyKey;
    };
    const result = this.context.withWorkbarErrors(() => {
      switch (params.action) {
        case "begin":
          if (!params.title || !params.mimeType) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "begin 需要 title 和 mimeType",
            );
          }
          return repository.beginArtifact({
            sessionId: params.sessionId,
            title: params.title,
            mimeType: params.mimeType,
            expectedRevision: requiredRevision(),
            idempotencyKey: requiredKey(),
            ...(params.artifactId ? { artifactId: params.artifactId } : {}),
          });
        case "append":
          if (!params.ingestId || params.offsetBytes === undefined || !params.contentBase64) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "append 需要 ingestId、offsetBytes 和 contentBase64",
            );
          }
          return repository.appendArtifactChunk({
            sessionId: params.sessionId,
            ingestId: params.ingestId,
            offsetBytes: params.offsetBytes,
            content: decodeCanonicalBase64(params.contentBase64),
          });
        case "commit":
          if (!params.ingestId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "commit 需要 ingestId",
            );
          }
          return repository.commitArtifact({
            sessionId: params.sessionId,
            ingestId: params.ingestId,
            expectedRevision: requiredRevision(),
            idempotencyKey: requiredKey(),
            ...(params.expectedDigest ? { expectedDigest: params.expectedDigest } : {}),
            ...(params.expectedSizeBytes !== undefined
              ? { expectedSizeBytes: params.expectedSizeBytes }
              : {}),
          });
        case "abort":
          if (!params.ingestId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "abort 需要 ingestId",
            );
          }
          return repository.abortArtifact({
            sessionId: params.sessionId,
            ingestId: params.ingestId,
          });
        case "delete":
          if (!params.artifactId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "delete 需要 artifactId",
            );
          }
          return repository.deleteArtifact({
            sessionId: params.sessionId,
            artifactId: params.artifactId,
            expectedRevision: requiredRevision(),
            idempotencyKey: requiredKey(),
          });
      }
    });
    if ("revision" in result) {
      this.context.publishWorkbarResource(
        canonical,
        params.sessionId,
        "artifacts",
        typeof result.revision === "number" ? { revision: result.revision } : {},
      );
    }
    return toJsonValue(result);
  }

  async querySessionExecutionSummary(
    params: RuntimeRequest<"session.execution.summary">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const storageRoot = resolvePicoPaths(canonical, {
      picoHome: this.context.picoHome,
    }).workspace.root;
    return this.context.withWorkbarErrors(() =>
      toJsonValue(querySessionExecutionSummary(storageRoot, { sessionId: params.sessionId })),
    );
  }

  async querySessionExecution(
    params: RuntimeRequest<"session.execution.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const paths = resolvePicoPaths(canonical, { picoHome: this.context.picoHome });
    return this.context.withWorkbarErrors(() => {
      const page = querySessionExecution(
        paths.workspace.root,
        {
          sessionId: params.sessionId,
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
          ...(params.runId === undefined ? {} : { runId: params.runId }),
        },
        {
          memoryDatabasePath: join(this.context.picoHome, "memory.sqlite"),
          workspaceKey: paths.workspace.id,
        },
      );
      if (params.learningVersion === 2 || params.learningVersion === 3) return toJsonValue(page);
      // Old trace decoders cannot represent the new provenance enum. Omit only its detail.
      return toJsonValue({
        ...page,
        runs: page.runs.map((run) => ({
          ...run,
          steps: run.steps.map((step) => {
            if (!step.memory?.trace.selected.some((item) => item.source === "reviewed-reference"))
              return step;
            const { memory: _unsupported, ...legacy } = step;
            return { ...legacy, truncated: true };
          }),
        })),
      });
    });
  }

  async querySessionTrace(
    params: RuntimeRequest<"session.trace.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    return this.context.withWorkbarErrors(() =>
      toJsonValue(
        this.context.workbarRepository(canonical).queryTrace({
          sessionId: params.sessionId,
          ...(params.throughSequence !== undefined
            ? { throughSequence: params.throughSequence }
            : {}),
          ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        }),
      ),
    );
  }

  async querySessionGraph(
    params: RuntimeRequest<"session.graph.query">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const storageRoot = resolvePicoPaths(canonical, {
      picoHome: this.context.picoHome,
    }).workspace.root;
    const store = new SqliteAgentGraphControlStore({
      storageRoot,
      now: this.context.now,
    });
    const runtimeStore = new SqliteRuntimeEventStore({ warningLogger: logger, storageRoot });
    try {
      const query = new AgentGraphReadOnlyQueryService(store);
      const result = query.query({
        rootSessionId: params.sessionId,
        action: params.action,
        ...(params.graphId === undefined ? {} : { graphId: params.graphId }),
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
      });
      if (params.action !== "get" || !params.graphId) return toJsonValue(result);
      return toJsonValue({
        ...requireJsonRecord(result, "Graph detail"),
        ...(await query.queryRuntimeFacts(
          params.graphId,
          createSqliteAgentGraphRuntimeEventQueryPort(runtimeStore),
          {
            inspect: async ({ sessionId, runId }) =>
              agentGraphLaunchStateFromWorkspaceRun(
                await this.context.peekWorkspaceRun(canonical, runId),
                sessionId,
              ),
          },
        )),
      });
    } catch (error) {
      throw new RuntimeProtocolError(
        error instanceof Error && /does not belong/u.test(error.message)
          ? RUNTIME_ERROR_CODES.NOT_FOUND
          : RUNTIME_ERROR_CODES.INVALID_PARAMS,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      runtimeStore.close();
      store.close();
    }
  }

  async stopSessionGraph(
    params: RuntimeRequest<"session.graph.stop">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const store = new SqliteAgentGraphControlStore({
      storageRoot: resolvePicoPaths(canonical, {
        picoHome: this.context.picoHome,
      }).workspace.root,
      now: this.context.now,
    });
    let graph;
    try {
      graph = store.getGraph(params.graphId);
      if (!graph || graph.rootSessionId !== params.sessionId) {
        throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.NOT_FOUND, "Graph 不属于当前任务");
      }
    } finally {
      store.close();
    }
    if (!this.context.stopAgentGraph) {
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "Graph 停止服务尚未就绪");
    }
    await this.context.ensureWorkspaceRuntime(canonical);
    return {
      stopped: await this.context.stopAgentGraph(canonical, params.sessionId, {
        graphId: graph.graphId,
        epoch: graph.epoch,
      }),
    };
  }

  async retrySessionGraphWake(
    params: RuntimeRequest<"session.graph.retryWake">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const storageRoot = resolvePicoPaths(canonical, {
      picoHome: this.context.picoHome,
    }).workspace.root;
    const store = new SqliteAgentGraphControlStore({ storageRoot, now: this.context.now });
    try {
      const graph = store.getGraph(params.graphId);
      const wake = store.getSupervisorWake(params.wakeId);
      if (
        !graph ||
        graph.rootSessionId !== params.sessionId ||
        !wake ||
        wake.graphId !== graph.graphId
      ) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.NOT_FOUND,
          "Graph 或根唤醒不存在，或不属于当前 Session",
        );
      }
      if (graph.phase !== "open") {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "Graph 已完成，不能重试根唤醒",
        );
      }
    } finally {
      store.close();
    }
    await this.context.ensureWorkspaceRuntime(canonical);
    const application = await this.context.getAgentGraphApplicationService(canonical);
    if (!application) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        "Graph Supervisor 尚未就绪，无法重试根唤醒",
      );
    }
    return toJsonValue({ retried: await application.retryRootWake(params.wakeId) });
  }
}

function decodeCanonicalBase64(value: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.INVALID_PARAMS,
      "contentBase64 不是规范 Base64",
    );
  }
  return decoded;
}
