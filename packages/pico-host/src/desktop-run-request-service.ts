import { createHash } from "node:crypto";
import type { ImagePart } from "@pico/core";
import {
  createRuntimeRequest,
  parseRuntimeResult,
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type JsonObject,
  type JsonValue,
  type RuntimeRequest,
  type RuntimeSession,
  type RuntimeUserDefaults,
  type RuntimeUserInput,
} from "@pico/protocol";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import type { DesktopConversationStateStoreLike } from "./desktop-conversation-state.js";
import type { SessionAdmissionScheduler } from "./desktop-session-admission.js";
import type { DesktopSessionSettingsService } from "./desktop-session-settings-service.js";
import {
  resolveRequestedModelRoute,
  validateRequestedSessionSettings,
  validateRequestedThinkingEffort,
} from "./desktop-session-settings-service.js";
import { normalizeRuntimeUserInput, runtimeInputTitle } from "./desktop-run-input.js";
import { globalSessionManager, type Session } from "./session.js";
import { createEngineRuntimePort } from "./engine-runtime-port-adapter.js";
import { createSessionForkRuntimePort } from "./session-fork-runtime-port-adapter.js";
import { SessionForkService } from "./session-fork-service.js";
import { resolveSessionMediaReferences } from "./session-media.js";
import type { EffectiveModelRuntime } from "./provider/effective-model-runtime.js";
import type { DaemonRunExecution, WorkspaceRuntimeService } from "./workspace-runtime-service.js";
import { requireJsonRecord, requireText } from "./index.js";
import { logger } from "./logger.js";
import {
  desktopRunStartIdempotencyKey,
  firstSendRequestFingerprint,
  isRuntimeActivation,
  runtimeInputForRevisedMessage,
} from "./desktop-run-input.js";

interface ResolvedRuntimeUserInput {
  readonly input?: RuntimeUserInput;
  readonly prompt: string;
  readonly displayText?: string;
  readonly execution?: DaemonRunExecution;
  readonly images?: ImagePart[];
}

export interface DesktopRunRequestContext {
  readonly runtimeService: Pick<
    WorkspaceRuntimeService,
    "resolveWorkspaceTopLevel" | "handle" | "startForegroundRun"
  >;
  readonly conversationStateStore: DesktopConversationStateStoreLike;
  readonly sessionAdmission: SessionAdmissionScheduler;
  readonly sessionSettings: Pick<
    DesktopSessionSettingsService,
    "getRuntimeSessionSettings" | "updateRuntimeSessionSettings"
  >;
  readonly requireTrustedSession: (workspacePath: string, sessionId: string) => Promise<string>;
  readonly requireIdleTrustedSession: (
    workspacePath: string,
    sessionId: string,
    action: string,
  ) => Promise<string>;
  readonly requireSession: (workspacePath: string, sessionId: string) => Promise<JsonValue>;
  readonly requireTrustedWorkspace: (workspacePath: string) => Promise<string>;
  readonly getForkSourceSettings: (workspacePath: string, session: Session) => Promise<unknown>;
  readonly loadSessionModelRuntime: (
    workspacePath: string,
    preferredModelRouteId?: string,
  ) => Promise<EffectiveModelRuntime>;
  readonly ensureSessionForMessage: (
    workspacePath: string,
    message: string,
    sessionId: string,
    modelRouteId?: string,
  ) => Promise<JsonValue>;
  readonly findActiveSessionRun: (
    workspacePath: string,
    sessionId: string,
  ) => Promise<JsonObject | undefined>;
  readonly findActiveWorkspaceRun: (workspacePath: string) => Promise<JsonObject | undefined>;
  readonly startSessionRun: (
    workspacePath: string,
    sessionId: string,
    input: RuntimeUserInput,
    resolvedInput: ResolvedRuntimeUserInput | undefined,
    identity: { readonly inputKey: string; readonly runStartKey: string },
  ) => Promise<JsonObject>;
  readonly resolveRuntimeUserInput: (
    workspacePath: string,
    input: RuntimeUserInput,
    sessionId?: string,
  ) => Promise<ResolvedRuntimeUserInput>;
  readonly isGoalSettling: (workspacePath: string, sessionId: string) => boolean;
  readonly createSessionId: () => string;
  readonly picoHome: string;
  readonly workspaceRepository: (workspacePath: string) => {
    forkSessionData(sourceSessionId: string, targetSessionId: string): void;
  };
  readonly publishSession: (session: JsonValue) => void;
  readonly publishTranscriptUpdate: (
    workspacePath: string,
    sessionId: string,
    mode: "reload" | "truncate",
  ) => void;
}

export class DesktopRunRequestService {
  private readonly pendingSends = new Map<
    string,
    { readonly requestFingerprint: string; readonly promise: Promise<JsonValue> }
  >();

  constructor(private readonly context: DesktopRunRequestContext) {}

  pendingSendResults(): Promise<JsonValue>[] {
    return [...this.pendingSends.values()].map(({ promise }) => promise);
  }

  async sendSession(params: {
    readonly workspacePath: string;
    readonly sessionId?: string;
    readonly input: RuntimeUserInput;
    readonly initialSettings?: RuntimeUserDefaults;
    readonly behavior?: "auto" | "steer" | "queue" | "replace";
    readonly expectedRunId?: string;
    readonly idempotencyKey: string;
    readonly replayOnly?: true;
    readonly resolvedInput?: ResolvedRuntimeUserInput;
  }): Promise<JsonValue> {
    const canonical = await this.context.runtimeService.resolveWorkspaceTopLevel(
      params.workspacePath,
    );
    const input = normalizeRuntimeUserInput(params.input);
    const idempotencyKey = requireText(params.idempotencyKey, "idempotencyKey");
    const requestFingerprint = firstSendRequestFingerprint({ ...params, input });
    const stored = await this.context.conversationStateStore.getIdempotent(
      canonical,
      idempotencyKey,
    );
    if (stored) {
      if (stored.requestFingerprint !== requestFingerprint) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          `idempotencyKey ${idempotencyKey} 已绑定不同的发送请求`,
        );
      }
      return stored.result;
    }

    const pendingKey = `${canonical}\0${idempotencyKey}`;
    const pending = this.pendingSends.get(pendingKey);
    if (pending) {
      if (pending.requestFingerprint !== requestFingerprint) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          `idempotencyKey ${idempotencyKey} 正在处理不同的发送请求`,
        );
      }
      return pending.promise;
    }
    if (params.replayOnly) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.SEND_RECOVERY_UNAVAILABLE,
        "发送结果已不可恢复，请刷新会话状态后决定是否重新发送",
      );
    }
    const operation = this.context.sessionAdmission
      .withWorkspaceAdmission(canonical, () =>
        this.sendSessionOnce({ ...params, workspacePath: canonical, input }),
      )
      .then(async (result) => {
        await this.context.conversationStateStore.rememberIdempotent(
          canonical,
          idempotencyKey,
          requestFingerprint,
          result,
        );
        return result;
      })
      .finally(() => this.pendingSends.delete(pendingKey));
    this.pendingSends.set(pendingKey, { requestFingerprint, promise: operation });
    return operation;
  }

  private async sendSessionOnce(params: {
    readonly workspacePath: string;
    readonly sessionId?: string;
    readonly input: RuntimeUserInput;
    readonly initialSettings?: RuntimeUserDefaults;
    readonly behavior?: "auto" | "steer" | "queue" | "replace";
    readonly expectedRunId?: string;
    readonly idempotencyKey: string;
    readonly resolvedInput?: ResolvedRuntimeUserInput;
  }): Promise<JsonObject> {
    const behavior = params.behavior ?? "auto";
    const hasAttachments =
      params.input.kind === "text" && Boolean(params.input.attachments?.length);
    if (hasAttachments && behavior === "steer") {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        "引导仅支持普通文本；包含附件的消息请继续排队。",
      );
    }
    if (params.sessionId && params.initialSettings) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.INVALID_PARAMS,
        "initialSettings 只允许用于首次发送创建 Session",
      );
    }
    // Resolve a first-message activation before creating durable session metadata. Invalid
    // catalog selections must not leave behind an empty session.
    const initialResolution =
      params.resolvedInput ??
      (params.sessionId
        ? undefined
        : await this.context.resolveRuntimeUserInput(params.workspacePath, params.input));
    const existingFirstSendClaim = await this.context.conversationStateStore.getFirstSendClaim(
      params.workspacePath,
      params.idempotencyKey,
    );
    const firstSendFingerprint = firstSendRequestFingerprint(params);
    if (
      existingFirstSendClaim &&
      params.sessionId &&
      existingFirstSendClaim.sessionId !== params.sessionId
    ) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        `idempotencyKey ${params.idempotencyKey} 已绑定 Session ${existingFirstSendClaim.sessionId}`,
      );
    }
    if (
      existingFirstSendClaim &&
      existingFirstSendClaim.requestFingerprint !== firstSendFingerprint
    ) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        `idempotencyKey ${params.idempotencyKey} 已绑定不同的首次发送请求`,
      );
    }
    let firstSendClaim = params.sessionId ? undefined : existingFirstSendClaim;
    if (!params.sessionId) {
      const activeWorkspaceRun = await this.context.findActiveWorkspaceRun(params.workspacePath);
      if (activeWorkspaceRun) {
        if (firstSendClaim && activeWorkspaceRun["sessionId"] === firstSendClaim.sessionId) {
          return {
            session: requireJsonRecord(
              await this.context.requireSession(params.workspacePath, firstSendClaim.sessionId),
              "session",
            ),
            run: activeWorkspaceRun,
            disposition: "started",
          };
        }
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          `当前工作区已有活动 Run ${String(activeWorkspaceRun["runId"])}，未创建空 Session`,
        );
      }
      if (!firstSendClaim) {
        // Reject invalid initial settings before claiming an ID or persisting an empty
        // session. Explicit values remain strict; inherited defaults are reconciled below.
        if (params.initialSettings) {
          validateRequestedSessionSettings(params.initialSettings);
          const runtime = await this.context.loadSessionModelRuntime(
            params.workspacePath,
            params.initialSettings.modelRouteId,
          );
          const route =
            resolveRequestedModelRoute(runtime.router, params.initialSettings.modelRouteId) ??
            runtime.router.require(runtime.config.defaultModelRouteId);
          if (params.initialSettings.thinkingEffort !== undefined) {
            validateRequestedThinkingEffort(route, params.initialSettings.thinkingEffort);
          }
        }
        firstSendClaim = await this.context.conversationStateStore.claimFirstSend(
          params.workspacePath,
          params.idempotencyKey,
          this.context.createSessionId(),
          firstSendFingerprint,
        );
        if (firstSendClaim.requestFingerprint !== firstSendFingerprint) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            `idempotencyKey ${params.idempotencyKey} 已绑定不同的首次发送请求`,
          );
        }
      }
    }
    let session: JsonValue;
    if (params.sessionId) {
      session = await this.context.requireSession(params.workspacePath, params.sessionId);
    } else {
      if (!firstSendClaim) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INTERNAL_ERROR,
          "首次发送未能建立可恢复的 Session 关联",
        );
      }
      session = await this.context.ensureSessionForMessage(
        params.workspacePath,
        runtimeInputTitle(params.input),
        firstSendClaim.sessionId,
        params.initialSettings?.modelRouteId,
      );
    }
    const sessionRecord = requireJsonRecord(session, "session");
    const sessionId = requireText(sessionRecord["sessionId"], "session.sessionId");
    return this.context.sessionAdmission.withSessionAdmission(
      params.workspacePath,
      sessionId,
      async () => {
        const activeRun = await this.context.findActiveSessionRun(params.workspacePath, sessionId);

        if (!params.sessionId && params.initialSettings && !activeRun) {
          await this.context.sessionSettings.updateRuntimeSessionSettings({
            workspacePath: params.workspacePath,
            sessionId,
            ...params.initialSettings,
          });
        }

        const admittedSettings = await this.context.sessionSettings.getRuntimeSessionSettings(
          params.workspacePath,
          sessionId,
        );
        const collaboration = (admittedSettings as { settings?: { collaborationMode?: string } })
          .settings?.collaborationMode;
        if (
          collaboration === "research" &&
          (isRuntimeActivation(params.input) ||
            (params.input.kind === "text" && params.input.orchestrationMode))
        ) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "研究模式不能激活 Skill、子代理或 Graph/Swarm；请使用普通研究消息。",
          );
        }
        if (params.expectedRunId !== undefined && activeRun?.["runId"] !== params.expectedRunId) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            `当前活动 Run 已变化，期望 ${params.expectedRunId}，实际 ${String(activeRun?.["runId"] ?? "none")}`,
          );
        }

        const activation = isRuntimeActivation(params.input);
        const resolution =
          params.resolvedInput ??
          initialResolution ??
          (activation || hasAttachments
            ? await this.context.resolveRuntimeUserInput(
                params.workspacePath,
                params.input,
                sessionId,
              )
            : undefined);
        const admittedInput = resolution?.input ?? params.input;
        if (activeRun) {
          const runId = requireText(activeRun["runId"], "run.runId");
          if (activation && behavior === "steer") {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.CONFLICT,
              "Agent/Skill 激活必须在新 Run 中应用；请选择 Queue 或 Replace",
            );
          }
          if (behavior === "queue" || behavior === "replace" || activation || hasAttachments) {
            if (params.resolvedInput?.images?.length) {
              throw new RuntimeProtocolError(
                RUNTIME_ERROR_CODES.CONFLICT,
                "修订消息包含原会话图片，当前工作区繁忙；请等待运行结束后重试。",
              );
            }
            await this.context.conversationStateStore.enqueue(
              params.workspacePath,
              sessionId,
              admittedInput,
            );
            const run =
              behavior === "replace"
                ? await this.context.runtimeService.handle(
                    createRuntimeRequest("run.cancel", {
                      workspacePath: params.workspacePath,
                      runId,
                      reason: "replaced by a newer user message",
                    }),
                  )
                : activeRun;
            return {
              session: sessionRecord,
              run: requireJsonRecord(run, "run"),
              disposition: behavior === "replace" ? "replaced" : "queued",
            };
          }
          if (params.input.kind !== "text") {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "无法 Steer 非文本输入",
            );
          }
          const run = await this.context.runtimeService.handle(
            createRuntimeRequest("run.steer", {
              workspacePath: params.workspacePath,
              runId,
              message: params.input.text,
            }),
          );
          return {
            session: sessionRecord,
            run: requireJsonRecord(run, "run"),
            disposition: "steered",
          };
        }

        if (
          this.context.isGoalSettling(params.workspacePath, sessionId) ||
          (await this.context.findActiveWorkspaceRun(params.workspacePath))
        ) {
          if (params.resolvedInput?.images?.length) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.CONFLICT,
              "修订消息包含原会话图片，当前工作区繁忙；请等待运行结束后重试。",
            );
          }
          await this.context.conversationStateStore.enqueue(
            params.workspacePath,
            sessionId,
            admittedInput,
          );
          return { session: sessionRecord, disposition: "queued" };
        }

        if (behavior === "steer" && params.expectedRunId !== undefined) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "目标 Run 已结束，无法继续 Steer；请作为下一轮发送",
          );
        }
        const run = await this.context.startSessionRun(
          params.workspacePath,
          sessionId,
          admittedInput,
          resolution,
          {
            inputKey: params.idempotencyKey,
            runStartKey: desktopRunStartIdempotencyKey("send", params.idempotencyKey),
          },
        );
        return { session: sessionRecord, run, disposition: "started" };
      },
    );
  }

  async reviseSession(params: RuntimeRequest<"session.revise">["params"]): Promise<JsonValue> {
    const sourceSessionId = requireText(params.sourceSessionId, "sourceSessionId");
    const canonical = await this.context.requireTrustedSession(
      params.workspacePath,
      sourceSessionId,
    );
    const targetEventId = requireText(params.targetEventId, "targetEventId");
    const replacementText = requireText(params.replacementText, "replacementText");
    const idempotencyKey = `session.revise:${requireText(params.idempotencyKey, "idempotencyKey")}`;
    const requestFingerprint = createHash("sha256")
      .update(JSON.stringify({ canonical, sourceSessionId, targetEventId, replacementText }))
      .digest("hex");
    const stored = await this.context.conversationStateStore.getIdempotent(
      canonical,
      idempotencyKey,
    );
    if (stored) {
      if (stored.requestFingerprint !== requestFingerprint) {
        throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "修订幂等键已绑定不同的请求");
      }
      return stored.result;
    }

    const existingClaim = await this.context.conversationStateStore.getRewindClaim(
      canonical,
      idempotencyKey,
    );
    const operationId = `revise-${createHash("sha256").update(`${canonical}\0${idempotencyKey}`).digest("hex")}`;
    const claim = await this.context.conversationStateStore.claimRewind(
      canonical,
      idempotencyKey,
      sourceSessionId,
      existingClaim?.targetSessionId ?? this.context.createSessionId(),
      operationId,
      requestFingerprint,
    );
    if (
      claim.requestFingerprint !== requestFingerprint ||
      claim.sourceSessionId !== sourceSessionId ||
      claim.operationId !== operationId
    ) {
      throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "修订幂等键已绑定不同的请求");
    }

    const targetSessionId = claim.targetSessionId;
    const trustedPath = await this.context.sessionAdmission.withWorkspaceAdmission(
      canonical,
      async () => {
        const idlePath = await this.context.requireIdleTrustedSession(
          canonical,
          sourceSessionId,
          "编辑旧消息",
        );
        const sourceLease = await globalSessionManager.getOrCreatePinned(
          sourceSessionId,
          idlePath,
          {
            persistence: true,
            picoHome: this.context.picoHome,
            runtimePort: createEngineRuntimePort(),
          },
        );
        try {
          await this.context.getForkSourceSettings(idlePath, sourceLease.session);
          await sourceLease.session.flushPersistence();
          const entries =
            await sourceLease.session.runtimeEventStore?.readSessionEntries(sourceSessionId);
          if (!entries) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.RESET_REQUIRED,
              "会话历史尚未持久化，无法编辑",
            );
          }
          const targetIndex = entries.findIndex(
            ({ event }) =>
              event.eventId === targetEventId &&
              event.kind === "message.committed" &&
              event.data.message.role === "user",
          );
          if (targetIndex < 0) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "目标消息不是当前会话中的用户消息",
            );
          }
          const previousEventId = entries[targetIndex - 1]?.event.eventId;
          const targetEvent = entries[targetIndex]!.event;
          if (
            targetEvent.kind !== "message.committed" ||
            targetEvent.data.message.role !== "user"
          ) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "目标消息不是当前会话中的用户消息",
            );
          }
          const targetMessage = targetEvent.data.message;
          const revisionInput = runtimeInputForRevisedMessage(targetMessage, replacementText);
          const forkService = new SessionForkService({
            workDir: idlePath,
            picoHome: this.context.picoHome,
            runtimePort: createSessionForkRuntimePort(),
          });
          try {
            await forkService.fork({
              sourceSessionId,
              targetSessionId,
              ...(previousEventId
                ? { throughEventId: previousEventId }
                : { beforeFirstEventId: targetEventId }),
              operationId,
            });
          } finally {
            forkService.close();
          }
          this.context
            .workspaceRepository(idlePath)
            .forkSessionData(sourceSessionId, targetSessionId);
          const copiedMessage = resolveSessionMediaReferences(
            resolvePicoPaths(idlePath, { picoHome: this.context.picoHome }).workspace.root,
            targetSessionId,
            {
              role: "user",
              content: "",
              ...(targetMessage.images?.length ? { images: targetMessage.images } : {}),
            },
          );
          const resolvedInput = await this.context.resolveRuntimeUserInput(
            idlePath,
            revisionInput,
            targetSessionId,
          );
          return {
            workspacePath: idlePath,
            input: revisionInput,
            resolvedInput: {
              ...resolvedInput,
              ...(copiedMessage.images?.length ? { images: copiedMessage.images } : {}),
            },
          };
        } finally {
          sourceLease.release();
        }
      },
    );
    const sent = parseRuntimeResult(
      "session.send",
      await this.sendSession({
        workspacePath: trustedPath.workspacePath,
        sessionId: targetSessionId,
        input: trustedPath.input,
        resolvedInput: trustedPath.resolvedInput,
        idempotencyKey: `revise-send:${createHash("sha256").update(`${idempotencyKey}\0${requestFingerprint}`).digest("hex")}`,
        behavior: "auto",
      }),
    );
    const result = {
      session: sent.session,
      sourceSessionId,
      targetEventId,
      disposition: sent.disposition,
      ...(sent.run ? { run: sent.run } : {}),
    };

    try {
      await this.context.conversationStateStore.rememberIdempotent(
        canonical,
        idempotencyKey,
        requestFingerprint,
        result,
      );
    } catch (error) {
      logger.warn(
        { error, sourceSessionId, targetSessionId },
        "会话修订已启动，但幂等结果保存失败",
      );
    }
    this.context.publishSession(result.session as RuntimeSession);
    this.context.publishTranscriptUpdate(canonical, targetSessionId, "reload");
    return result;
  }

  async cancelRun(workspacePath: string, runId: string, reason?: string): Promise<JsonValue> {
    const result = requireJsonRecord(
      await this.context.runtimeService.handle(
        createRuntimeRequest("run.cancel", {
          workspacePath,
          runId,
          ...(reason ? { reason } : {}),
        }),
      ),
      "run.cancel result",
    );
    const sessionId = typeof result["sessionId"] === "string" ? result["sessionId"] : undefined;
    if (sessionId) {
      const canonical = await this.context.runtimeService.resolveWorkspaceTopLevel(workspacePath);
      await this.context.conversationStateStore.clearQueued(canonical, sessionId);
    }
    return result;
  }
}
