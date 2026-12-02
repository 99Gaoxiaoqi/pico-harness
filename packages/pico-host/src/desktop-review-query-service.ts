import { isAbsolute, relative, resolve, sep } from "node:path";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonObject, JsonValue } from "@pico/protocol";
import type { Session } from "./session.js";
import {
  assertDesktopChangesComplete,
  assertDesktopChangesFingerprint,
  projectDesktopCheckpoint,
  type DesktopCheckpointProjection,
} from "./desktop-review.js";
import { listRewindPointSummaries } from "./file-history.js";
import {
  fileHistoryChanges,
  fileHistoryRestoreFile,
  type FileHistoryChanges,
  type FileHistoryFilePatch,
} from "./file-history-runtime.js";
import { toJsonValue } from "./desktop-protocol-values.js";

interface WorkspaceRunSnapshot {
  readonly status: string;
  readonly sessionId?: string;
  readonly checkpointId?: string;
}

interface DaemonCommand {
  readonly commandType: string;
  readonly idempotencyKey: string;
  readonly request: Record<string, unknown>;
}

interface PreparedReviewRun {
  start(): { readonly resourceId: string };
  abort(runId: string): void;
}

/**
 * Changes 审阅 / rewind 预览只需要 Session 检查点投影、幂等 daemon 命令与通知
 * 发布；不持有 Session 路由或 Run 执行职责。
 */
export interface DesktopReviewQueryContext {
  readonly publishChangeEvent: (
    topic: "changes.updated" | "changes.applied",
    workspacePath: string,
    sessionId: string,
    runId: string,
    payload: { readonly runId: string; readonly fingerprint: string },
  ) => void;
  readonly requireTrustedWorkspace: (workspacePath: string) => Promise<string>;
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly requireIdleTrustedSession: (
    workspacePath: string,
    sessionId: string,
    operation: string,
  ) => Promise<string>;
  readonly withSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly withPinnedSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly withWorkspaceAdmission: <Result>(
    workspacePath: string,
    operation: () => Promise<Result>,
  ) => Promise<Result>;
  readonly getWorkspaceRun: (
    workspacePath: string,
    runId: string,
  ) => Promise<WorkspaceRunSnapshot | undefined>;
  readonly replayDaemonCommand: (
    workspacePath: string,
    command: DaemonCommand,
  ) => Promise<{ readonly result: JsonObject } | undefined>;
  readonly executeDaemonCommand: (
    workspacePath: string,
    command: DaemonCommand,
    accept: () => { readonly result: JsonObject; readonly resourceId?: string },
    abort: () => void,
  ) => Promise<{ readonly result: JsonObject }>;
  readonly prepareForegroundRun: (input: {
    readonly workspacePath: string;
    readonly sessionId: string;
    readonly prompt: string;
  }) => Promise<PreparedReviewRun>;
}

export class DesktopReviewQueryService {
  private readonly pendingReviews = new Map<
    string,
    { readonly payload: string; readonly promise: Promise<JsonValue> }
  >();

  constructor(private readonly context: DesktopReviewQueryContext) {}

  async listChanges(workspacePath: string, runId: string): Promise<JsonValue> {
    const projection = await this.projectRunChanges(workspacePath, runId);
    return {
      changes: projection.changes.files.map((file) =>
        runtimeChange(file, projection.workspacePath),
      ),
      fingerprint: projection.fingerprint,
    };
  }

  async getChangeDiff(
    workspacePath: string,
    runId: string,
    requestedPath: string,
  ): Promise<JsonValue> {
    const projection = await this.projectRunChanges(workspacePath, runId);
    const file = projection.changes.files.find(
      (candidate) =>
        displayChangePath(candidate.filePath, projection.workspacePath) === requestedPath,
    );
    if (!file) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.NOT_FOUND,
        `Run ${runId} 的 Changes 中不存在 ${requestedPath}`,
      );
    }
    const truncated = truncateUtf8(file.patch, MAX_DESKTOP_PATCH_BYTES);
    return {
      path: requestedPath,
      patch: truncated.value,
      truncated: truncated.truncated,
      fingerprint: projection.fingerprint,
    };
  }

  async reviewChanges(params: {
    readonly workspacePath: string;
    readonly runId: string;
    readonly decision: "approve" | "request_changes";
    readonly message?: string;
    readonly expectedFingerprint: string;
    readonly idempotencyKey?: string;
  }): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedWorkspace(params.workspacePath);
    const message = params.message?.trim();
    const request = {
      workspacePath: canonical,
      runId: params.runId,
      decision: params.decision,
      ...(message !== undefined ? { message } : {}),
      expectedFingerprint: params.expectedFingerprint,
    };
    const idempotencyKey = params.idempotencyKey?.trim();
    if (params.idempotencyKey !== undefined && !idempotencyKey)
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, "idempotencyKey 不能为空");
    const command = idempotencyKey
      ? { commandType: "changes.review", idempotencyKey, request }
      : undefined;
    if (command) {
      const replay = await this.context.replayDaemonCommand(canonical, command);
      if (replay) return toJsonValue(replay.result);
    }
    const pendingKey = command ? `${canonical}\0${idempotencyKey}` : undefined;
    const payload = JSON.stringify(request);
    const pending = pendingKey ? this.pendingReviews.get(pendingKey) : undefined;
    if (pending) {
      if (pending.payload !== payload)
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "审阅幂等键正在处理不同的参数",
        );
      return pending.promise;
    }
    // Own the operation before the first asynchronous projection; concurrent retransmissions join it.
    const operation = this.context
      .withWorkspaceAdmission(canonical, async () => {
        const revisionPrompt =
          params.decision === "request_changes" ? requireRevisionPrompt(message) : undefined;
        const projection = await this.projectRunChanges(canonical, params.runId);
        assertDesktopChangesComplete(projection.changes, "Changes 审阅");
        assertDesktopChangesFingerprint(
          params.expectedFingerprint,
          projection.fingerprint,
          "Changes",
        );
        const prepared = revisionPrompt
          ? await this.context.prepareForegroundRun({
              workspacePath: canonical,
              sessionId: projection.sessionId,
              prompt: revisionPrompt,
            })
          : undefined;
        let startedRunId: string | undefined;
        const accept = (): JsonObject & {
          readonly result: { readonly accepted: true; readonly fingerprint: string };
        } => {
          if (prepared) startedRunId = prepared.start().resourceId;
          this.context.publishChangeEvent(
            "changes.updated",
            canonical,
            projection.sessionId,
            params.runId,
            {
              runId: params.runId,
              fingerprint: projection.fingerprint,
            },
          );
          return {
            result: { accepted: true, fingerprint: projection.fingerprint },
            ...(startedRunId ? { resourceId: startedRunId } : {}),
          };
        };
        if (!command) return accept().result;
        // run.started, its daemon_runs projection, review receipt and changes.updated commit together.
        const outcome = await this.context.executeDaemonCommand(canonical, command, accept, () => {
          if (startedRunId) prepared?.abort(startedRunId);
        });
        return outcome.result;
      })
      .finally(() => {
        if (pendingKey) this.pendingReviews.delete(pendingKey);
      });
    if (pendingKey) this.pendingReviews.set(pendingKey, { payload, promise: operation });
    return operation;
  }

  async applyChanges(
    workspacePath: string,
    runId: string,
    expectedFingerprint: string,
  ): Promise<JsonValue> {
    const projection = await this.projectRunChanges(workspacePath, runId);
    assertDesktopChangesComplete(projection.changes, "Changes 应用");
    assertDesktopChangesFingerprint(expectedFingerprint, projection.fingerprint, "Changes");
    // Foreground Agent tools already commit directly into the trusted workspace. This call
    // revalidates that the reviewed bytes are still current and records that fact;
    // it never stages or copies renderer-owned content into the workspace.
    this.context.publishChangeEvent(
      "changes.applied",
      projection.workspacePath,
      projection.sessionId,
      runId,
      { runId, fingerprint: projection.fingerprint },
    );
    return { applied: true, fingerprint: projection.fingerprint };
  }

  async listRewindPoints(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(workspacePath, sessionId);
    // Read-only previews must not wait for the active run's execution lease.
    return this.context.withPinnedSession(canonical, sessionId, async (session) => ({
      checkpoints: (await listRewindPointSummaries(session)).map((checkpoint) => ({
        checkpointId: checkpoint.messageId,
        label: checkpoint.userPrompt,
        createdAt: Date.parse(checkpoint.timestamp),
        changedFileCount: checkpoint.changedFileCount,
        additions: checkpoint.addedLines ?? 0,
        deletions: checkpoint.removedLines ?? 0,
        ...(checkpoint.incomplete ? { incomplete: true } : {}),
      })),
    }));
  }

  async previewRewind(
    workspacePath: string,
    sessionId: string,
    checkpointId: string,
  ): Promise<JsonValue> {
    const projection = await this.projectSessionCheckpoint(workspacePath, sessionId, checkpointId);
    return {
      checkpointId,
      changes: projection.changes.files.map((file) =>
        runtimeChange(file, projection.workspacePath),
      ),
      fingerprint: projection.fingerprint,
    };
  }

  /** /changes 单文件恢复（3-D tier2 收口）：checkpoint 维度逐文件 diff + 当前指纹。 */
  async listRewindFileChanges(
    workspacePath: string,
    sessionId: string,
    checkpointId: string,
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(workspacePath, sessionId);
    return this.context.withPinnedSession(canonical, sessionId, async (session) => {
      const changes = await fileHistoryChanges(
        session.fileHistory,
        checkpointId,
        sessionId,
        session.fileHistoryBaseDir,
      );
      const meta = changes as FileHistoryChanges & {
        incomplete?: boolean;
        warnings?: readonly string[];
      };
      return {
        checkpointId,
        files: changes.files.map((file) => {
          const truncated = truncateUtf8(file.patch ?? "", MAX_DESKTOP_PATCH_BYTES);
          return {
            path: displayChangePath(file.filePath, canonical),
            status: file.status,
            additions: file.addedLines,
            deletions: file.removedLines,
            fingerprint: file.currentFingerprint,
            patch: truncated.value,
            truncated: truncated.truncated,
          };
        }),
        addedLines: changes.addedLines,
        removedLines: changes.removedLines,
        ...(meta.incomplete ? { partial: true } : {}),
        ...(meta.warnings && meta.warnings.length > 0 ? { warnings: meta.warnings } : {}),
      };
    });
  }

  /** /changes 单文件恢复：只还原一个文件到 checkpoint 之前（指纹守卫 + idle 门）。 */
  async restoreRewindFile(params: {
    readonly workspacePath: string;
    readonly sessionId: string;
    readonly checkpointId: string;
    readonly path: string;
    readonly expectedFingerprint: string;
  }): Promise<JsonValue> {
    const canonical = await this.context.requireIdleTrustedSession(
      params.workspacePath,
      params.sessionId,
      "单文件恢复",
    );
    // wire 的 path 是 displayChangePath 的产物（工作区内正斜杠相对路径，或绝对
    // 路径）；恢复侧必须还原成快照记录的绝对路径。
    const absolute = isAbsolute(params.path) ? params.path : resolve(canonical, params.path);
    return this.context.withSession(canonical, params.sessionId, async (session) => {
      const result = await fileHistoryRestoreFile(
        session.fileHistory,
        params.checkpointId,
        absolute,
        params.expectedFingerprint,
        params.sessionId,
        session.fileHistoryBaseDir,
      );
      return { restored: true, path: params.path, status: result.status };
    });
  }

  private async projectRunChanges(
    workspacePath: string,
    runId: string,
  ): Promise<DesktopChangesProjection> {
    const canonical = await this.context.requireTrustedWorkspace(workspacePath);
    const run = await this.context.getWorkspaceRun(canonical, runId);
    if (!run) {
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.NOT_FOUND, `Run ${runId} 不存在`);
    }
    if (
      run.status === "running" ||
      run.status === "pause_requested" ||
      run.status === "paused" ||
      run.status === "cancelling"
    ) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        `Run ${runId} 尚未结束，Changes 还未固化`,
      );
    }
    if (!run.sessionId || !run.checkpointId) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.NOT_FOUND,
        `Run ${runId} 没有可验证的 Session/Checkpoint 关联`,
      );
    }
    const projection = await this.projectSessionCheckpoint(
      canonical,
      run.sessionId,
      run.checkpointId,
    );
    return { ...projection, runId };
  }

  private async projectSessionCheckpoint(
    workspacePath: string,
    sessionId: string,
    checkpointId: string,
  ): Promise<DesktopChangesProjection> {
    const canonical = await this.context.requireTrustedSession(workspacePath, sessionId);
    return this.context.withPinnedSession(canonical, sessionId, async (session) => ({
      workspacePath: canonical,
      ...(await projectDesktopCheckpoint(session, checkpointId, fileHistoryChanges)),
    }));
  }
}

const MAX_DESKTOP_PATCH_BYTES = 512 * 1024;

interface DesktopChangesProjection extends DesktopCheckpointProjection {
  readonly workspacePath: string;
  readonly runId?: string;
}

function runtimeChange(file: FileHistoryFilePatch, workspacePath: string): JsonObject {
  return {
    path: displayChangePath(file.filePath, workspacePath),
    status:
      file.status === "created" ? "added" : file.status === "deleted" ? "deleted" : "modified",
    additions: file.addedLines,
    deletions: file.removedLines,
  };
}

function displayChangePath(filePath: string, workspacePath: string): string {
  const absoluteFilePath = resolve(filePath);
  const fromWorkspace = relative(resolve(workspacePath), absoluteFilePath);
  if (
    fromWorkspace &&
    fromWorkspace !== ".." &&
    !fromWorkspace.startsWith(`..${sep}`) &&
    !isAbsolute(fromWorkspace)
  ) {
    return fromWorkspace.split("\\").join("/");
  }
  return absoluteFilePath;
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return { value, truncated: false };
  return { value: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function requireRevisionPrompt(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, "要求修改时必须说明原因");
  }
  return normalized;
}
