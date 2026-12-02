import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type {
  JsonObject,
  JsonValue,
  RuntimeQueuedInput,
  RuntimeRequest,
  RuntimeUserInput,
} from "@pico/protocol";
import type {
  DesktopConversationStateStoreLike,
  DesktopQueuedInput,
} from "./desktop-conversation-state.js";
import { isJsonRecord, requireJsonRecord, requireText } from "./desktop-protocol-values.js";
import type { SessionAdmissionScheduler } from "./desktop-session-admission.js";

type Awaitable<T> = T | Promise<T>;

/**
 * Narrow dependencies of the queued-input domain. Queue mutations only need the
 * conversation state, the shared admission lanes, and Run observation/start
 * ports; they never receive the DesktopRuntimeService instance.
 */
export interface DesktopSessionQueueContext {
  readonly conversationStateStore: DesktopConversationStateStoreLike;
  readonly admission: SessionAdmissionScheduler;
  readonly isOpen: () => boolean;
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly normalizeUserInput: (value: RuntimeUserInput) => RuntimeUserInput;
  readonly validateUserInput: (
    workspacePath: string,
    input: RuntimeUserInput,
    sessionId: string,
  ) => Promise<void>;
  readonly findActiveSessionRun: (
    workspacePath: string,
    sessionId: string,
  ) => Promise<JsonObject | undefined>;
  readonly findActiveWorkspaceRun: (workspacePath: string) => Promise<JsonObject | undefined>;
  readonly startSessionRun: (
    workspacePath: string,
    sessionId: string,
    input: RuntimeUserInput,
    identity: { readonly inputKey: string; readonly runStartKey: string },
  ) => Promise<JsonObject>;
  readonly steerRun: (workspacePath: string, runId: string, message: string) => Promise<JsonValue>;
  readonly publishTranscriptUpdate: (workspacePath: string, sessionId: string) => void;
  readonly listSessions: (workspacePath: string) => Awaitable<JsonValue>;
  readonly isGoalSettling: (workspacePath: string, sessionId: string) => boolean;
  readonly runStartKey: (source: "send" | "queue" | "goal", key: string) => string;
}

/**
 * Desktop queued-input methods: edit/remove/reorder/steer plus the durable
 * receipts that make retries safe, and the drain that starts the next queued
 * Run for a Session or workspace.
 */
export class DesktopSessionQueueService {
  private readonly acceptedQueueSteers = new Map<
    string,
    { readonly requestFingerprint: string; readonly result: JsonObject }
  >();

  constructor(private readonly context: DesktopSessionQueueContext) {}

  async consumeNextQueued(workspacePath: string, sessionId: string): Promise<boolean> {
    if (!this.context.isOpen()) return false;
    const [next] = await this.context.conversationStateStore.listQueued(workspacePath, sessionId);
    if (!next) return false;
    const steerKey = queueSteerKey(sessionId, next.queueId);
    const acceptedKey = `${workspacePath}\0${steerKey}`;
    const accepted = this.acceptedQueueSteers.get(acceptedKey);
    const steered = await this.context.conversationStateStore.getIdempotent(
      workspacePath,
      steerKey,
    );
    if (steered || accepted) {
      if (!steered && accepted) {
        await this.context.conversationStateStore.rememberIdempotent(
          workspacePath,
          steerKey,
          accepted.requestFingerprint,
          accepted.result,
        );
      }
      await this.context.conversationStateStore.removeQueuedForSession(
        workspacePath,
        sessionId,
        next.queueId,
      );
      this.acceptedQueueSteers.delete(acceptedKey);
      this.context.publishTranscriptUpdate(workspacePath, sessionId);
      return this.consumeNextQueued(workspacePath, sessionId);
    }
    if (await this.context.findActiveSessionRun(workspacePath, sessionId)) return true;
    // Session admission lane prevents a Goal continuation racing a queued user Run.
    if (!this.context.isOpen()) return true;
    await this.context.startSessionRun(workspacePath, sessionId, next.input, {
      inputKey: next.queueId,
      runStartKey: this.context.runStartKey("queue", next.queueId),
    });
    await this.context.conversationStateStore.removeQueued(workspacePath, next.queueId);
    return true;
  }

  async updateQueuedInput(
    params: RuntimeRequest<"session.queue.update">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const queueId = requireText(params.queueId, "queueId");
    const input = this.context.normalizeUserInput(params.input);
    if (input.kind === "text" && input.attachments?.length) {
      await this.context.validateUserInput(canonical, input, params.sessionId);
    }
    const queuedInput = await this.context.admission.withSessionAdmission(
      canonical,
      params.sessionId,
      async () => {
        const steerKey = queueSteerKey(params.sessionId, queueId);
        if (
          this.acceptedQueueSteers.has(`${canonical}\0${steerKey}`) ||
          (await this.context.conversationStateStore.getIdempotent(canonical, steerKey))
        ) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "这条消息已引导当前运行，不能再编辑；请发送新的消息。",
          );
        }
        const updated = await this.context.conversationStateStore.updateQueued(
          canonical,
          params.sessionId,
          queueId,
          input,
        );
        if (!updated) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "该队列输入已被消费或移除，请刷新队列。",
          );
        }
        this.context.publishTranscriptUpdate(canonical, params.sessionId);
        return updated;
      },
    );
    return { queuedInput: queuedInputResult(queuedInput) };
  }

  async removeQueuedInput(
    params: RuntimeRequest<"session.queue.remove">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const removed = await this.context.admission.withSessionAdmission(
      canonical,
      params.sessionId,
      async () => {
        const deleted = await this.context.conversationStateStore.removeQueuedForSession(
          canonical,
          params.sessionId,
          requireText(params.queueId, "queueId"),
        );
        if (!deleted) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "该队列输入已被消费或移除，请刷新队列。",
          );
        }
        this.context.publishTranscriptUpdate(canonical, params.sessionId);
        return true;
      },
    );
    return { removed };
  }

  async reorderQueuedInputs(
    params: RuntimeRequest<"session.queue.reorder">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const queuedInputs = await this.context.admission.withSessionAdmission(
      canonical,
      params.sessionId,
      async () => {
        const ordered = await this.context.conversationStateStore.reorderQueued(
          canonical,
          params.sessionId,
          params.queueIds,
        );
        if (!ordered) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "队列已变化，请刷新后重新排序。",
          );
        }
        this.context.publishTranscriptUpdate(canonical, params.sessionId);
        return ordered;
      },
    );
    return { queuedInputs: queuedInputs.map(queuedInputResult) };
  }

  async moveQueuedInputToNext(
    params: RuntimeRequest<"session.queue.moveToNext">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const queuedInputs = await this.context.admission.withSessionAdmission(
      canonical,
      params.sessionId,
      async () => {
        const ordered = await this.context.conversationStateStore.moveQueuedToNext(
          canonical,
          params.sessionId,
          requireText(params.queueId, "queueId"),
        );
        if (!ordered) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "该队列输入已被消费或移除，请刷新队列。",
          );
        }
        this.context.publishTranscriptUpdate(canonical, params.sessionId);
        return ordered;
      },
    );
    return { queuedInputs: queuedInputs.map(queuedInputResult) };
  }

  async steerQueuedInput(
    params: RuntimeRequest<"session.queue.steer">["params"],
  ): Promise<JsonValue> {
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      params.sessionId,
    );
    const queueId = requireText(params.queueId, "queueId");
    const expectedRunId = requireText(params.expectedRunId, "expectedRunId");
    // Successful retries reuse the queue entry's receipt.
    const key = queueSteerKey(params.sessionId, queueId);
    const acceptedKey = `${canonical}\0${key}`;
    const fingerprint = JSON.stringify([params.sessionId, queueId, expectedRunId]);
    return this.context.admission.withSessionAdmission(canonical, params.sessionId, async () => {
      const persisted = await this.context.conversationStateStore.getIdempotent(canonical, key);
      const stored = persisted ?? this.acceptedQueueSteers.get(acceptedKey);
      if (stored) {
        if (stored.requestFingerprint !== fingerprint) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "这条消息已引导了另一轮运行，请刷新队列。",
          );
        }
        if (!persisted) {
          await this.context.conversationStateStore.rememberIdempotent(
            canonical,
            key,
            fingerprint,
            stored.result,
          );
        }
        await this.context.conversationStateStore.removeQueuedForSession(
          canonical,
          params.sessionId,
          queueId,
        );
        this.acceptedQueueSteers.delete(acceptedKey);
        this.context.publishTranscriptUpdate(canonical, params.sessionId);
        return stored.result;
      }
      const item = (
        await this.context.conversationStateStore.listQueued(canonical, params.sessionId)
      ).find((candidate) => candidate.queueId === queueId);
      if (!item) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "该队列输入已被消费或移除，请刷新队列。",
        );
      }
      if (
        item.input.kind !== "text" ||
        item.input.attachments?.length ||
        item.input.skills?.length ||
        item.input.orchestrationMode
      ) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "引导仅支持普通文本；包含附件、技能或子任务的消息需继续排队。",
        );
      }
      const activeRun = await this.context.findActiveSessionRun(canonical, params.sessionId);
      if (activeRun?.["runId"] !== expectedRunId || activeRun["status"] === "cancelling") {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "目标运行已结束或变化，消息仍保留在队列中。",
        );
      }
      let run: JsonValue;
      try {
        run = await this.context.steerRun(canonical, expectedRunId, item.input.text);
      } catch (error) {
        const current = await this.context.findActiveSessionRun(canonical, params.sessionId);
        if (current?.["runId"] !== expectedRunId || current["status"] === "cancelling") {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "目标运行已结束，消息仍保留在队列中。",
          );
        }
        throw error;
      }
      const result: JsonObject = { removed: true, run: requireJsonRecord(run, "run") };
      // Retain acceptance in memory if writing the receipt fails: retrying in
      // this Runtime must finish persistence without delivering again.
      this.acceptedQueueSteers.set(acceptedKey, {
        requestFingerprint: fingerprint,
        result,
      });
      // Persist the receipt before removing the input, so a lost response or a
      // failed deletion can be recovered without re-delivering the steer.
      await this.context.conversationStateStore.rememberIdempotent(
        canonical,
        key,
        fingerprint,
        result,
      );
      await this.context.conversationStateStore.removeQueuedForSession(
        canonical,
        params.sessionId,
        queueId,
      );
      this.acceptedQueueSteers.delete(acceptedKey);
      this.context.publishTranscriptUpdate(canonical, params.sessionId);
      return result;
    });
  }

  async consumeWorkspaceQueued(workspacePath: string): Promise<boolean> {
    return this.context.admission.withWorkspaceAdmission(workspacePath, () =>
      this.consumeWorkspaceQueuedOnce(workspacePath),
    );
  }

  private async consumeWorkspaceQueuedOnce(workspacePath: string): Promise<boolean> {
    while (this.context.isOpen()) {
      if (await this.context.findActiveWorkspaceRun(workspacePath)) return true;
      let queued;
      if (this.context.conversationStateStore.listWorkspaceQueued) {
        queued = await this.context.conversationStateStore.listWorkspaceQueued(workspacePath);
      } else {
        const listed = requireJsonRecord(
          await this.context.listSessions(workspacePath),
          "session.list",
        );
        const sessions = Array.isArray(listed["sessions"])
          ? listed["sessions"].filter(isJsonRecord)
          : [];
        queued = (
          await Promise.all(
            sessions.map(async (session) =>
              (
                await this.context.conversationStateStore.listQueued(
                  workspacePath,
                  String(session["sessionId"]),
                )
              ).slice(0, 1),
            ),
          )
        )
          .flat()
          .sort((a, b) => a.createdAt - b.createdAt || a.queueId.localeCompare(b.queueId));
      }
      const next = queued[0];
      if (!next) return false;
      if (this.context.isGoalSettling(workspacePath, next.sessionId)) return true;
      const consumed = await this.context.admission.withSessionAdmission(
        workspacePath,
        next.sessionId,
        () => this.consumeNextQueued(workspacePath, next.sessionId),
      );
      // A queued item can be removed after workspace selection but before its
      // session admission. Re-select while holding the workspace drain lane so
      // another session's pending input is not stranded behind the stale pick.
      if (consumed) return true;
    }
    return true;
  }
}

function queueSteerKey(sessionId: string, queueId: string): string {
  return `queue-steer:${JSON.stringify([sessionId, queueId])}`;
}

function queuedInputResult(value: DesktopQueuedInput): RuntimeQueuedInput {
  return {
    queueId: value.queueId,
    sessionId: value.sessionId,
    input: value.input,
    createdAt: value.createdAt,
  };
}
