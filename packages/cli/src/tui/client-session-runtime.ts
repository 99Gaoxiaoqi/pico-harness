import { randomUUID } from "node:crypto";
import { computeBackoffDelay } from "@pico/core";
import { errorMessage } from "@pico/core/errors";
import {
  parseApprovalRequestedPayload,
  type RuntimeMethod,
  type RuntimeInputAttachment,
  type RuntimeNotification,
  type RuntimeNotificationMap,
  type RuntimeParams,
  type RuntimeResult,
  type RuntimeConversationItem,
  type RuntimeCollaborationMode,
  type RuntimePermissionMode,
  type RuntimeOrchestrationMode,
  type RuntimePlanControlSnapshot,
  type RuntimePlanProjection,
  type RuntimeActiveOverlayEntry,
  type RuntimeSessionSubscriptionFrame,
  type RuntimeUserInput,
  type RuntimeUserDefaults,
  SESSION_SEND_REPLAY_RUNTIME_CAPABILITY,
} from "@pico/protocol";
import { TranscriptReplica } from "@pico/transcript-replica";
import type { ApprovalNotice } from "@pico/pico-host/global-approval-manager";
import type { AskUserOption } from "@pico/pico-host/ask-user-tool";
import type { PlanControlPort } from "./approval-dialogs.js";
import { DaemonEventReporter } from "./daemon-event-reporter.js";
import { planControlNoticeFromProjection, type PlanControlNotice } from "./plan-control-notice.js";
import { transcriptEventsFromRuntimeItems } from "./transcript-item-hydration.js";
import type { TuiReporter } from "./tui-reporter.js";
import type { PendingSendRecord, PendingSendStore } from "./pending-send-store.js";

/**
 * 客户端侧 ask-user 请求（wire prompt 的结构化投影——AskUserRequest 的
 * 纯数据子集，requestId 复用 wire promptId）。
 */
export interface ClientPromptRequest {
  readonly requestId: string;
  readonly question: string;
  readonly header?: string | undefined;
  readonly options: readonly AskUserOption[];
  readonly freeText?: boolean | undefined;
}

export interface PendingSendDraft {
  readonly text: string;
  readonly attachments?: readonly RuntimeInputAttachment[];
}

/**
 * TUI 客户端会话核心（3-D Phase 2，无 Ink——集成测试用 fake client 驱动）。
 *
 * 组合 LocalRuntimeClient（kernel 模式，connectOrSpawn 拉起/连上常驻 daemon）+
 * DaemonEventReporter（工作区通知→TuiReporter）。发送走 session.send；Session
 * transcript 与 live delta 统一由 Dedicated Session Channel 驱动共享 Replica。普通审批经
 * approval.requested + approval.respond；Plan 控制只经 durable projection + plan.respond。
 *
 * v1 边界：斜杠命令本地拦截提示（Phase 3 RPC 化）；session.send 为非幂等
 * P1-2 类写——传输级失败不自动重发（idempotencyKey 供手动重试）。
 */

export interface DaemonSessionClient {
  connect?(): Promise<void>;
  request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>>;
  subscribe(
    params: RuntimeParams<"events.subscribe">,
    listener: (notification: RuntimeNotification) => void,
  ): Promise<{
    replay: RuntimeResult<"events.subscribe">;
    dispose(): void;
  }>;
  /**
   * Dedicated Session Channel 原始 Host event 适配面。它不属于
   * RuntimeNotification/events.subscribe，传输层应在 open RPC 前安装监听。
   */
  subscribeSessionFrames(
    listener: (frame: RuntimeSessionSubscriptionFrame) => void,
    onDisconnect?: () => void,
  ): {
    dispose(): void;
  };
}

export interface ClientSessionRuntimeOptions {
  readonly client: DaemonSessionClient;
  readonly workspacePath: string;
  readonly sessionId?: string | undefined;
  readonly reporter: TuiReporter;
  readonly pendingSendStore?: PendingSendStore | undefined;
  /** 审批请求到达（notice 已从 wire request 映射；对话框由宿主开）。 */
  readonly onApproval?: ((notice: ApprovalNotice) => void) | undefined;
  /** 审批被解析（含对端/超时解析）——宿主清理残留对话框。 */
  readonly onApprovalResolved?: ((approvalId: string) => void) | undefined;
  /** 可操作的持久化 PlanControl 投影——不经工具审批链。 */
  readonly onPlanControl?: ((notice: PlanControlNotice) => void) | undefined;
  /** PlanControl 变为不可操作或被新 epoch 替换。 */
  readonly onPlanControlResolved?: ((controlId: string) => void) | undefined;
  /** ask-user 问题到达（已从 wire prompt 映射为 AskUserRequest 形状；宿主开对话框）。 */
  readonly onPrompt?: ((request: ClientPromptRequest) => void) | undefined;
  /** 问题被解析（含对端取消/answered）——宿主清理残留对话框。 */
  readonly onPromptResolved?: ((promptId: string) => void) | undefined;
  readonly onRunStateChanged?: ((running: boolean) => void) | undefined;
  /** 会话设置快照（启动/切换/settingsUpdated 后推送——宿主喂状态栏）。 */
  readonly onSettingsSnapshot?:
    | ((
        settings: Partial<
          Record<
            | "modelRouteId"
            | "thinkingEffort"
            | "collaborationMode"
            | "permissionMode"
            | "orchestrationMode",
            string
          >
        >,
      ) => void)
    | undefined;
  /**
   * BYOK 旗标合并（Phase 3 首批）：--model 经 config.effective.get 解析为
   * modelRouteId（路由 id `provider/model` 或裸模型名），sessionId 确立后经
   * session.settings.update 应用一次；解析失败提示指引并放弃（不阻断）。
   */
  readonly modelOverride?: string | undefined;
  readonly thinkingOverride?: string | undefined;
  /** --graph / --swarm 启动覆盖，在首次发送或恢复会话时生效。 */
  readonly orchestrationModeOverride?: ("graph" | "swarm") | undefined;
}

function planControlSnapshotFromProjection(
  projection: RuntimePlanProjection,
  operation: RuntimeNotificationMap["plan.updated"]["operation"],
): RuntimePlanControlSnapshot {
  const execution = projection.execution;
  const state: RuntimePlanControlSnapshot["state"] = projection.reviewClaim
    ? "admitting"
    : execution?.status === "interrupted"
      ? "interrupted"
      : execution?.status === "active"
        ? "committed_executing"
        : execution?.status === "completed" || execution?.status === "cancelled"
          ? "terminal"
          : projection.pendingProposal
            ? operation === "executing" || operation === "continue_editing"
              ? "admitted"
              : "pending_review"
            : projection.revisionRequest
              ? operation === "continue_editing"
                ? "admitted"
                : "revision"
              : projection.latestProposal?.status === "approved" ||
                  projection.latestProposal?.status === "rejected"
                ? "terminal"
                : "none";
  return { version: 1, availability: "ready", state, projection };
}

function overlayConversationItem(overlay: RuntimeActiveOverlayEntry): RuntimeConversationItem {
  if (overlay.kind === "thinking") {
    return {
      id: overlay.itemId,
      kind: "thinking",
      content: overlay.text,
      runId: overlay.runId,
      turnId: overlay.turnId,
    };
  }
  if (overlay.kind === "text") {
    return {
      id: overlay.itemId,
      kind: "assistantMessage",
      content: overlay.text,
      runId: overlay.runId,
      turnId: overlay.turnId,
    };
  }
  return {
    id: overlay.itemId,
    kind: "systemNotice",
    content: overlay.stream ? `[${overlay.stream}] ${overlay.text}` : overlay.text,
  };
}

export class ClientSessionRuntime {
  private readonly client: DaemonSessionClient;
  private readonly workspacePath: string;
  private readonly reporter: TuiReporter;
  private readonly onApproval: ClientSessionRuntimeOptions["onApproval"];
  private readonly onPlanControl: ClientSessionRuntimeOptions["onPlanControl"];
  private readonly eventReporter: DaemonEventReporter;
  private subscription: { dispose(): void } | undefined;
  private sessionFrameSubscription: { dispose(): void } | undefined;
  private sessionId: string | undefined;
  private replica: TranscriptReplica | undefined;
  private advancingReplica = false;
  private advanceReplicaAgain = false;
  private hydrating = false;
  private hydrateAgain = false;
  private hydrateChain: Promise<void> | undefined;
  private hydrateRetryAttempt = 0;
  private hydrateRetryTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  private planControlConnected = false;
  private currentPlanControlId: string | undefined;
  private planProjectionSequence = -1;
  private surfacedRevisionRequestId: string | undefined;
  private pendingModelRouteId: string | undefined;
  private startupOrchestrationMode: "graph" | "swarm" | undefined;
  private pendingSendRecoveryUnavailable = false;
  private settingsOverrideApplied = false;
  private settingsOverrideInFlight = false;
  private configuredInitialSettings: RuntimeUserDefaults = {
    collaborationMode: "agent",
    permissionMode: "ask",
  };
  private pendingInitialSettings: RuntimeUserDefaults = this.configuredInitialSettings;
  private pendingInitialSettingsTouched = false;

  constructor(private readonly options: ClientSessionRuntimeOptions) {
    this.startupOrchestrationMode = options.orchestrationModeOverride;
    if (this.startupOrchestrationMode) {
      this.pendingInitialSettings = {
        ...this.pendingInitialSettings,
        orchestrationMode: this.startupOrchestrationMode,
      };
    }
    this.client = options.client;
    this.workspacePath = options.workspacePath;
    this.reporter = options.reporter;
    this.onApproval = options.onApproval;
    this.onPlanControl = options.onPlanControl;
    this.sessionId = options.sessionId;
    this.eventReporter = new DaemonEventReporter({
      reporter: this.reporter,
      onApprovalRequested: (payload, scope) => this.handleApprovalRequested(payload, scope.runId),
      onPromptRequested: (payload) => this.handlePromptRequested(payload),
      onRunStateChanged: (running) => {
        // 回合终态重试启动覆盖（真机实测逮到的竞态）：sendText 返回后 run 注册
        // 存在窗口，update 的 idle 校验间歇 CONFLICT；回合结束=必然 idle，是
        // 覆盖应用的最可靠触发点（applied 单次闩防重复）。
        if (!running) void this.applyStartupOverrides();
        this.options.onRunStateChanged?.(running);
      },
    });
  }

  get activeSessionId(): string | undefined {
    return this.sessionId;
  }

  get running(): boolean {
    return this.eventReporter.running;
  }

  async start(): Promise<void> {
    await this.client.connect?.();
    this.sessionFrameSubscription = this.client.subscribeSessionFrames(
      (frame) => this.acceptSessionFrame(frame),
      () => {
        this.suspendPlanControl();
        if (this.sessionId) void this.hydrateSerial();
      },
    );
    this.planControlConnected = true;
    await this.resolvePreSessionDefaults();
    await this.resolveModelOverride();
    if (this.sessionId) {
      await this.hydrate();
      await this.applyStartupOverrides();
    }
    const subscription = await this.client.subscribe(
      { workspacePath: this.workspacePath },
      (notification) => this.handleNotification(notification),
    );
    this.subscription = subscription;
    for (const event of subscription.replay.events) {
      this.handleNotification(event);
    }
    if (await this.recoverPendingSend()) {
      this.reporter.pushSystemMessage("已恢复上次发送结果；原请求未重复执行。");
    }
  }

  /** No-session TUI settings are applied atomically by the first session.send. */
  get preSessionSettings(): Readonly<RuntimeUserDefaults> {
    return this.pendingInitialSettings;
  }

  setPreSessionPermissionMode(mode: RuntimePermissionMode): boolean {
    if (this.sessionId !== undefined || this.running) return false;
    this.pendingInitialSettingsTouched = true;
    this.pendingInitialSettings = { ...this.pendingInitialSettings, permissionMode: mode };
    this.publishPreSessionSettings();
    return true;
  }

  setPreSessionCollaborationMode(mode: RuntimeCollaborationMode): boolean {
    if (this.sessionId !== undefined || this.running) return false;
    this.pendingInitialSettingsTouched = true;
    this.pendingInitialSettings = { ...this.pendingInitialSettings, collaborationMode: mode };
    this.publishPreSessionSettings();
    return true;
  }

  setPreSessionOrchestrationMode(mode: RuntimeOrchestrationMode): boolean {
    if (this.sessionId !== undefined || this.running) return false;
    this.pendingInitialSettingsTouched = true;
    this.startupOrchestrationMode = undefined;
    this.pendingInitialSettings = { ...this.pendingInitialSettings, orchestrationMode: mode };
    this.publishPreSessionSettings();
    return true;
  }

  setPreSessionModelRoute(modelRouteId: string): boolean {
    if (!modelRouteId || this.sessionId !== undefined || this.running) return false;
    this.pendingInitialSettingsTouched = true;
    this.pendingInitialSettings = { ...this.pendingInitialSettings, modelRouteId };
    this.publishPreSessionSettings();
    return true;
  }

  /** 发送用户文本。behavior 供 /steer /queue /replace 映射；attachments 为
   * 图片附件（3-D 漏账补齐：仅 idle 发送，running 态由宿主本地拒绝）。 */
  async sendText(
    text: string,
    behavior: "auto" | "steer" | "queue" | "replace" = "auto",
    attachments?: readonly RuntimeInputAttachment[],
    execution?: { orchestrationMode?: ("graph" | "swarm") | undefined },
  ): Promise<boolean> {
    // 斜杠分派归 processClientInput（对抗评审 P2：核心层不再自带命令语法知识，
    // 且 process-user-input 保证 prompt 永不以 "/" 开头，此守卫本就不可达）。
    return this.sendInput(
      {
        kind: "text",
        text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      },
      behavior,
      execution,
    );
  }

  /** 按 RuntimeUserInput 类型上送（text/skill/agent）。 */
  async sendInput(
    input: RuntimeUserInput,
    behavior: "auto" | "steer" | "queue" | "replace" = "auto",
    execution?: { orchestrationMode?: ("graph" | "swarm") | undefined },
  ): Promise<boolean> {
    const pendingStore = this.options.pendingSendStore;
    if (pendingStore) {
      let pending: PendingSendRecord | undefined;
      try {
        pending = await pendingStore.load();
      } catch (error) {
        this.reporter.pushError(errorMessage(error), {
          retryable: false,
          action: "session.send.recover",
        });
        return false;
      }
      if (pending) {
        const recovered = await this.recoverPendingSend(pending);
        if (recovered) {
          this.reporter.pushSystemMessage("上一条发送结果已恢复；本次新消息尚未发送，请重新提交。");
        }
        return false;
      }
    }
    this.pendingSendRecoveryUnavailable = false;
    const outboundInput =
      input.kind === "text" && execution?.orchestrationMode
        ? { ...input, orchestrationMode: execution.orchestrationMode }
        : input;
    const params: RuntimeParams<"session.send"> = {
      workspacePath: this.workspacePath,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.sessionId ? {} : { initialSettings: this.pendingInitialSettings }),
      input: outboundInput,
      behavior,
      idempotencyKey: randomUUID(),
    };
    try {
      await pendingStore?.save(params);
    } catch (error) {
      this.reporter.pushError(errorMessage(error), {
        retryable: false,
        action: "session.send",
      });
      return false;
    }
    if (input.kind === "text") this.reporter.pushUserMessage(input.text);
    try {
      const result = await this.client.request("session.send", params);
      await this.completeSend(params.idempotencyKey, result);
      return true;
    } catch (error) {
      if (isDefinitelyNotExecuted(error)) {
        await pendingStore?.clear(params.idempotencyKey).catch(() => undefined);
        this.reporter.pushError(errorMessage(error), {
          retryable: false,
          action: "session.send",
        });
      } else {
        this.reporter.pushError(
          "发送结果未知，原请求已保留；再次提交时将只恢复原结果，不会发送新请求。 " +
            errorMessage(error),
          { retryable: true, action: "session.send.recover" },
        );
      }
      return false;
    }
  }

  private async completeSend(
    idempotencyKey: string,
    result: RuntimeResult<"session.send">,
  ): Promise<void> {
    try {
      await this.options.pendingSendStore?.clear(idempotencyKey);
    } catch (error) {
      this.reporter.pushError(
        "发送已确认，但待确认记录未能清理；重启后会安全读取原结果。 " + errorMessage(error),
        { retryable: true, action: "session.send.recover" },
      );
    }
    if (this.sessionId === undefined || this.sessionId !== result.session.sessionId) {
      this.startupOrchestrationMode = undefined;
      this.sessionId = result.session.sessionId;
      void this.hydrateSerial();
      await this.refreshSettingsSnapshot();
      await this.applyStartupOverrides();
    } else {
      void this.applyStartupOverrides();
    }
  }

  private async recoverPendingSend(record?: PendingSendRecord): Promise<boolean> {
    const store = this.options.pendingSendStore;
    if (!store) return false;
    try {
      const pending = record ?? (await store.load());
      if (!pending) return false;
      if (this.sessionId && this.sessionId !== pending.params.sessionId) {
        throw new Error("待确认发送属于另一个会话；已保留原请求，未切换当前会话。");
      }
      const ping = await this.client.request("runtime.ping", {});
      if (!ping.capabilities.includes(SESSION_SEND_REPLAY_RUNTIME_CAPABILITY)) {
        throw new Error("当前 Runtime 不支持安全恢复发送结果；原请求已保留，未重新发送。");
      }
      const result = await this.client.request("session.send", {
        ...pending.params,
        replayOnly: true,
      });
      await this.completeSend(pending.params.idempotencyKey, result);
      this.pendingSendRecoveryUnavailable = false;
      return true;
    } catch (error) {
      this.pendingSendRecoveryUnavailable = errorCode(error) === "SEND_RECOVERY_UNAVAILABLE";
      const abandonmentGuidance = this.pendingSendRecoveryUnavailable
        ? " 原请求可能已执行且不会被取消；若接受此风险，可运行 /send-recovery abandon --confirm，原请求草稿会保留在输入框。"
        : "";
      this.reporter.pushError(
        "上次发送结果尚未确认，原请求已保留；发送新内容会先安全恢复此请求，恢复后需再次提交新内容。 " +
          errorMessage(error) +
          abandonmentGuidance,
        { retryable: true, action: "session.send.recover" },
      );
      return false;
    }
  }

  async abandonPendingSend(): Promise<PendingSendDraft | null> {
    const store = this.options.pendingSendStore;
    if (!store || !this.pendingSendRecoveryUnavailable) return null;
    const pending = await store.load();
    if (!pending) {
      this.pendingSendRecoveryUnavailable = false;
      return null;
    }
    const draft = draftFromPendingInput(pending.params.input);
    if (draft.attachments?.some((attachment) => attachment.type !== "image_base64")) {
      throw new Error("待恢复请求含有当前输入框无法还原的附件；记录仍保留，尚未放弃。");
    }
    await store.clear(pending.params.idempotencyKey);
    this.pendingSendRecoveryUnavailable = false;
    return draft;
  }

  /** RPC 透传（客户端命令注册表的查询/设置类命令使用）。 */
  request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>> {
    return this.client.request(method, params);
  }

  /** 清空本地投影（/new）。 */
  clearTranscript(): void {
    this.reporter.clear();
  }

  /** 中断当前活跃 run（run.started 事件跟踪的 runId；无 run 时静默）。 */
  async interrupt(): Promise<void> {
    const runId = this.eventReporter.activeRunId;
    if (!runId) return;
    try {
      await this.client.request("run.cancel", {
        workspacePath: this.workspacePath,
        runId,
      });
    } catch (error) {
      this.reporter.pushError(error instanceof Error ? error.message : String(error), {
        retryable: true,
        action: "run.cancel",
      });
    }
  }

  /** 面板普通审批动作 → approval.respond RPC（注入给 approval-dialogs）。 */
  readonly resolvePlain = async (
    action: "approve" | "approve-session" | "reject",
    taskId: string,
  ): Promise<boolean> => {
    await this.client.request("approval.respond", {
      workspacePath: this.workspacePath,
      approvalId: taskId,
      decision:
        action === "approve"
          ? "allow_once"
          : action === "approve-session"
            ? "allow_session"
            : "deny",
    });
    return true;
  };

  /** 持久化 PlanControl 动作端口 → plan.respond RPC。 */
  createPlanControl(): PlanControlPort {
    return {
      respond: async (input) => {
        if (!this.planControlConnected) {
          throw new Error("Runtime PlanControl port is disconnected");
        }
        try {
          const result = await this.client.request("plan.respond", {
            workspacePath: this.workspacePath,
            sessionId: input.sessionId,
            planId: input.planId,
            action: input.action,
            expectedRevision: input.expectedRevision,
            expectedSessionSequence: input.expectedSessionSequence,
            controlEpoch: input.controlEpoch,
            ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
          });
          this.dismissPlanControl();
          return result;
        } catch (error) {
          if (this.sessionId === input.sessionId) void this.hydrateSerial();
          throw error;
        }
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    this.suspendPlanControl();
    this.clearHydrateRetry();
    this.closeReplicaSubscription();
    this.sessionFrameSubscription?.dispose();
    this.sessionFrameSubscription = undefined;
    this.subscription?.dispose();
    this.subscription = undefined;
  }

  /** Dedicated Session Channel 原始帧入口；不经 RuntimeNotification/topic 包装。 */
  acceptSessionFrame(frame: RuntimeSessionSubscriptionFrame): void {
    if (this.disposed || frame.sessionId !== this.sessionId || !this.replica) return;
    const outcome = this.replica.receiveFrame(frame);
    if (outcome.kind === "applied") {
      if (frame.type === "subscription.run_state") {
        this.eventReporter.reconcileRunSnapshot(frame.run);
      }
      this.renderReplica();
      if (this.replica.view.pendingWatermark) void this.advanceReplicaSerial();
      return;
    }
    if (outcome.kind === "recovering") void this.hydrateSerial();
  }

  private handleNotification(notification: RuntimeNotification): void {
    if (this.disposed) return;
    // 审批解析（含外会话/超时解析）先行清理残留对话框：不受 scope 过滤影响
    // （对抗评审 P1——过滤在先会让跨会话采纳窗口打开的对话框永远悬空）。
    // prompt 解析同款前置（对端回答/取消后本端对话框必须收口）。
    if (notification.topic === "approval.resolved") {
      const payload = notification.payload as RuntimeNotificationMap["approval.resolved"];
      this.options.onApprovalResolved?.(payload.approvalId);
    }
    if (notification.topic === "prompt.resolved") {
      const payload = notification.payload as RuntimeNotificationMap["prompt.resolved"];
      this.options.onPromptResolved?.(payload.promptId);
    }
    // 会话 scope 过滤：订阅是工作区级的，同工作区其他会话的
    // 审批/设置等通知不得流入本会话。Transcript/live 已独立到 Session Channel。
    const scopedSessionId = notification.scope.sessionId;
    if (
      scopedSessionId !== undefined &&
      this.sessionId !== undefined &&
      scopedSessionId !== this.sessionId
    ) {
      return;
    }
    if (notification.topic === "session.settingsUpdated") {
      void this.refreshSettingsSnapshot();
    }
    if (notification.topic === "plan.updated") {
      const payload = notification.payload as RuntimeNotificationMap["plan.updated"];
      this.reconcilePlanControl(
        planControlSnapshotFromProjection(payload.projection, payload.operation),
      );
      return;
    }
    this.eventReporter.handleNotification(notification);
  }

  /**
   * 切换会话（/resume /fork /new 后）：订阅不动（工作区级），重定向水化目标
   * 并清空上一会话的瞬时 run 跟踪（水化会按 transcript.activeRun 恢复运行态）。
   * BYOK 启动覆盖不重放（startup-only 语义）。
   */
  async switchSession(sessionId: string | undefined): Promise<void> {
    const previousSessionId = this.sessionId;
    this.clearHydrateRetry();
    this.hydrateRetryAttempt = 0;
    await this.closeReplicaSubscriptionAsync();
    this.sessionId = sessionId;
    this.replica = undefined;
    this.planProjectionSequence = -1;
    this.surfacedRevisionRequestId = undefined;
    this.dismissPlanControl();
    this.eventReporter.clearTransientState();
    if (sessionId) {
      // 与 reload 对账共用串行化（对抗评审 P2：直连 hydrate 会与在途 reload
      // 竞态出乱序替换）。
      try {
        await this.hydrateSerial({ propagateError: true });
        await this.refreshSettingsSnapshot();
      } catch (error) {
        // 切换只有在新 Session 完成水化后才对用户生效。失败时恢复
        // 原 Session 与投影，避免 rewind 成功但本地 activeSessionId 卡在半切换状态。
        await this.closeReplicaSubscriptionAsync().catch(() => undefined);
        this.sessionId = previousSessionId;
        this.replica = undefined;
        this.eventReporter.clearTransientState();
        if (previousSessionId) {
          try {
            await this.hydrateSerial({ propagateError: true });
            await this.refreshSettingsSnapshot();
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Session 切换到 ${sessionId} 失败，且原 Session ${previousSessionId} 恢复失败`,
              { cause: rollbackError },
            );
          }
        }
        throw error;
      }
    } else {
      this.pendingInitialSettingsTouched = false;
      this.pendingInitialSettings = this.configuredInitialSettings;
      this.publishPreSessionSettings();
    }
  }

  private async resolvePreSessionDefaults(): Promise<void> {
    if (this.sessionId !== undefined) return;
    try {
      const { config } = await this.client.request("config.effective.get", {
        workspacePath: this.workspacePath,
      });
      const defaults = resolvePreSessionDefaults(config.defaults);
      this.configuredInitialSettings = defaults;
      if (!this.pendingInitialSettingsTouched) this.pendingInitialSettings = defaults;
    } catch {
      this.configuredInitialSettings = {
        collaborationMode: "agent",
        permissionMode: "ask",
      };
      if (!this.pendingInitialSettingsTouched) {
        this.pendingInitialSettings = this.configuredInitialSettings;
      }
    }
    if (!this.pendingInitialSettingsTouched && this.startupOrchestrationMode) {
      this.pendingInitialSettings = {
        ...this.pendingInitialSettings,
        orchestrationMode: this.startupOrchestrationMode,
      };
    }
    this.publishPreSessionSettings();
  }

  private publishPreSessionSettings(): void {
    if (this.sessionId !== undefined) return;
    this.options.onSettingsSnapshot?.({
      collaborationMode: this.pendingInitialSettings.collaborationMode ?? "agent",
      permissionMode: this.pendingInitialSettings.permissionMode ?? "ask",
      ...(this.pendingInitialSettings.orchestrationMode
        ? { orchestrationMode: this.pendingInitialSettings.orchestrationMode }
        : {}),
      ...(this.pendingInitialSettings.modelRouteId
        ? { modelRouteId: this.pendingInitialSettings.modelRouteId }
        : {}),
      ...(this.pendingInitialSettings.thinkingEffort
        ? { thinkingEffort: this.pendingInitialSettings.thinkingEffort }
        : {}),
    });
  }

  /** 串行水化：in-flight 防重入 + 尾随合并（reload 对账与切换共用），返回本次完成。 */
  private hydrateSerial(
    options: { readonly propagateError?: boolean | undefined } = {},
  ): Promise<void> {
    if (!this.sessionId) return Promise.resolve();
    if (this.hydrating) {
      this.hydrateAgain = true;
      return this.hydrateChain ?? Promise.resolve();
    }
    this.hydrating = true;
    const run = (async () => {
      try {
        await this.hydrate();
        this.clearHydrateRetry();
        this.hydrateRetryAttempt = 0;
      } catch (error) {
        // 对账失败保留最后一致画面，后续断线或新帧会再次触发 open。
        this.reporter.pushError(error instanceof Error ? error.message : String(error), {
          retryable: true,
          action: "session.subscription.open",
        });
        if (options.propagateError) throw error;
        this.scheduleHydrateRetry();
      } finally {
        this.hydrating = false;
        if (this.hydrateAgain) {
          this.hydrateAgain = false;
          await this.hydrateSerial();
        }
      }
    })();
    this.hydrateChain = run;
    return run;
  }

  private scheduleHydrateRetry(): void {
    if (this.disposed || !this.sessionId || this.hydrateRetryTimer) return;
    const delay = computeBackoffDelay({
      attempt: this.hydrateRetryAttempt,
      baseMs: 250,
      maxMs: 5_000,
    });
    this.hydrateRetryAttempt += 1;
    this.hydrateRetryTimer = setTimeout(() => {
      this.hydrateRetryTimer = undefined;
      void this.hydrateSerial();
    }, delay);
    this.hydrateRetryTimer.unref?.();
  }

  private clearHydrateRetry(): void {
    if (!this.hydrateRetryTimer) return;
    clearTimeout(this.hydrateRetryTimer);
    this.hydrateRetryTimer = undefined;
  }

  private async hydrate(): Promise<void> {
    if (!this.sessionId) return;
    await this.openReplica(this.sessionId);
  }

  private async openReplica(sessionId: string): Promise<void> {
    const previous = this.replica;
    if (previous?.view.subscriptionId) {
      await this.closeReplicaSubscriptionAsync(previous.view);
    }
    const replica =
      previous?.view.sessionId === sessionId ? previous : new TranscriptReplica(sessionId);
    this.replica = replica;
    const token = replica.beginOpen();
    const runReconciliation = this.eventReporter.beginRunSnapshotReconciliation();
    const opened = await this.client.request("session.subscription.open", {
      workspacePath: this.workspacePath,
      sessionId,
      tailLimit: 200,
    });
    if (this.disposed || this.sessionId !== sessionId || this.replica !== replica) {
      await this.closeOpenedSubscription(sessionId, opened.subscriptionId);
      return;
    }
    if (!replica.installOpen(token, opened)) {
      await this.closeOpenedSubscription(sessionId, opened.subscriptionId);
      throw new Error(
        `Session continuity open failed (${replica.view.recoveryReason ?? "unknown"})`,
      );
    }
    this.planControlConnected = true;
    this.reconcilePlanControl(opened.planControl);
    const activeRun = replica.view.activeRun;
    if (activeRun) this.eventReporter.reconcileRunSnapshot(activeRun, runReconciliation);
    this.renderReplica();

    // TUI 现有视图需要完整历史；旧页固定在 open 的 watermark，
    // 与同时到达的新 revision 合并时不会覆盖新记录。
    let older = replica.beginOlderPage();
    while (older) {
      const page = await this.client.request("session.transcript.page", {
        workspacePath: this.workspacePath,
        sessionId,
        through: older.through,
        cursor: older.cursor,
        limit: 200,
      });
      if (this.disposed || this.sessionId !== sessionId || this.replica !== replica) return;
      const outcome = replica.applyOlderPage(older, page);
      if (outcome === "recovering") throw new Error("Session continuity older-page gap");
      if (outcome === "ignored") return;
      older = replica.beginOlderPage();
    }
    this.renderReplica();
    if (replica.view.pendingWatermark) await this.advanceReplicaSerial();
  }

  private async advanceReplicaSerial(): Promise<void> {
    if (this.advancingReplica) {
      this.advanceReplicaAgain = true;
      return;
    }
    this.advancingReplica = true;
    try {
      do {
        this.advanceReplicaAgain = false;
        const replica = this.replica;
        const sessionId = this.sessionId;
        if (!replica || !sessionId) return;
        let request = replica.beginAdvance();
        while (request) {
          const page = await this.client.request("session.transcript.advance", {
            workspacePath: this.workspacePath,
            sessionId,
            after: request.after,
            through: request.through,
            ...(request.cursor ? { cursor: request.cursor } : {}),
            limit: 200,
          });
          if (this.disposed || this.replica !== replica || this.sessionId !== sessionId) return;
          const outcome = replica.applyAdvancePage(request, page);
          if (outcome.kind === "recovering") {
            void this.hydrateSerial();
            return;
          }
          if (outcome.kind === "next") {
            request = outcome.request;
          } else {
            request = undefined;
          }
        }
        this.renderReplica();
        if (replica.view.pendingWatermark) this.advanceReplicaAgain = true;
      } while (this.advanceReplicaAgain);
    } catch (error) {
      this.reporter.pushError(error instanceof Error ? error.message : String(error), {
        retryable: true,
        action: "session.transcript.advance",
      });
      void this.hydrateSerial();
    } finally {
      this.advancingReplica = false;
    }
  }

  private renderReplica(): void {
    const replica = this.replica;
    const sessionId = this.sessionId;
    if (!replica || !sessionId || replica.view.phase !== "ready") return;
    const items = [
      ...replica.view.records.map((record) => record.item),
      ...replica.view.activeOverlay.map(overlayConversationItem),
    ];
    this.reporter.replaceTranscriptEvents(transcriptEventsFromRuntimeItems(items, sessionId));
  }

  private closeReplicaSubscription(): void {
    void this.closeReplicaSubscriptionAsync();
  }

  private closeReplicaSubscriptionAsync(view = this.replica?.view): Promise<void> {
    if (!view?.subscriptionId) return Promise.resolve();
    return this.client
      .request("session.subscription.close", {
        workspacePath: this.workspacePath,
        sessionId: view.sessionId,
        subscriptionId: view.subscriptionId,
      })
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private closeOpenedSubscription(sessionId: string, subscriptionId: string): Promise<void> {
    return this.client
      .request("session.subscription.close", {
        workspacePath: this.workspacePath,
        sessionId,
        subscriptionId,
      })
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** 拉取会话设置并推送快照（启动/切换/settingsUpdated 后调用）。 */
  private async refreshSettingsSnapshot(): Promise<void> {
    if (!this.sessionId) return;
    try {
      const { settings } = await this.client.request("session.settings.get", {
        workspacePath: this.workspacePath,
        sessionId: this.sessionId,
      });
      this.options.onSettingsSnapshot?.({
        ...(typeof settings.modelRouteId === "string"
          ? { modelRouteId: settings.modelRouteId }
          : {}),
        ...(typeof settings.thinkingEffort === "string"
          ? { thinkingEffort: settings.thinkingEffort }
          : {}),
        ...(typeof settings.collaborationMode === "string"
          ? { collaborationMode: settings.collaborationMode }
          : {}),
        ...(typeof settings.permissionMode === "string"
          ? { permissionMode: settings.permissionMode }
          : {}),
        ...(typeof settings.orchestrationMode === "string"
          ? { orchestrationMode: settings.orchestrationMode }
          : {}),
      });
    } catch {
      // 设置快照尽力而为：失败不影响主流程，下一次事件再补。
    }
  }

  /** --model → modelRouteId（config.effective.get 枚举路由；约定 id 为 `provider/model`）。 */
  private async resolveModelOverride(): Promise<void> {
    const override = this.options.modelOverride;
    if (!override) return;
    try {
      // wire 形状：result.config 才是 RuntimeEffectiveConfig（对抗评审 P0 修复）。
      const { config } = await this.client.request("config.effective.get", {
        workspacePath: this.workspacePath,
      });
      if (override === config.defaultModelRouteId) {
        this.pendingModelRouteId = override;
        return;
      }
      const providers = Array.isArray(config.providers) ? config.providers : [];
      for (const provider of providers) {
        const record = provider as Record<string, unknown>;
        const providerId = typeof record["id"] === "string" ? record["id"] : undefined;
        const models = Array.isArray(record["models"]) ? record["models"] : [];
        if (!providerId) continue;
        for (const model of models) {
          if (typeof model !== "string") continue;
          if (override === `${providerId}/${model}` || override === model) {
            this.pendingModelRouteId = `${providerId}/${model}`;
            return;
          }
        }
      }
      this.reporter.pushError(
        `--model ${override} 未匹配任何用户级已配置路由（config.effective.get）。请在 $PICO_HOME/config.json 中配置后重试，或去掉 --model 使用默认路由。`,
        { retryable: false, action: "--model" },
      );
    } catch (error) {
      this.reporter.pushError(
        `解析 --model 失败：${error instanceof Error ? error.message : String(error)}（本次忽略覆盖）`,
        { retryable: true, action: "config.effective.get" },
      );
    }
  }

  /** sessionId 确立后应用一次 BYOK 覆盖（modelRouteId/thinkingEffort/orchestrationMode → session.settings.update）。 */
  private async applyStartupOverrides(): Promise<void> {
    if (this.settingsOverrideApplied || this.settingsOverrideInFlight || this.disposed) return;
    const routeId = this.pendingModelRouteId;
    const thinking = this.options.thinkingOverride;
    const orchestration = this.startupOrchestrationMode;
    if (!routeId && !thinking && !orchestration) return;
    if (!this.sessionId) return;
    // in-flight 同步置位防并发双发；applied 只在成功后置（对抗评审 P2：失败
    // 前置会让一次瞬时错误永久吞掉 --model），失败留给下一入口自然重试。
    this.settingsOverrideInFlight = true;
    try {
      await this.client.request("session.settings.update", {
        workspacePath: this.workspacePath,
        sessionId: this.sessionId,
        ...(routeId ? { modelRouteId: routeId } : {}),
        ...(thinking ? { thinkingEffort: thinking } : {}),
        ...(orchestration ? { orchestrationMode: orchestration } : {}),
      });
      this.settingsOverrideApplied = true;
      this.reporter.pushSystemMessage(
        `客户端覆盖已应用：${[routeId ? `模型路由 ${routeId}` : undefined, thinking ? `思考强度 ${thinking}` : undefined, orchestration ? `编排 ${orchestration}` : undefined].filter(Boolean).join("，")}。`,
      );
    } catch (error) {
      this.reporter.pushError(
        `应用启动覆盖失败：${error instanceof Error ? error.message : String(error)}（将在下次触发点重试）`,
        { retryable: true, action: "session.settings.update" },
      );
    } finally {
      this.settingsOverrideInFlight = false;
    }
  }

  private handleApprovalRequested(
    payload: RuntimeNotificationMap["approval.requested"],
    scopedRunId: string | undefined,
  ): void {
    const approval = parseApprovalRequestedPayload(payload);
    if (!approval || approval.runId !== scopedRunId) return;
    // Plan controls are rebuilt only from the durable Plan projection. Replaying an
    // old approval.requested event would otherwise resurrect a stale executable card.
    if (approval.kind === "plan") return;
    const notice = {
      kind: "tool" as const,
      taskId: approval.approvalId,
      toolName: approval.toolName,
      args: approval.args,
      providerCallId: approval.providerCallId,
      message: approval.title,
      ...(approval.diff ? { diff: approval.diff } : {}),
      ...(approval.sessionScope ? { sessionScope: approval.sessionScope } : {}),
    };
    this.onApproval?.(notice);
  }

  private suspendPlanControl(): void {
    this.planControlConnected = false;
    this.dismissPlanControl();
  }

  private dismissPlanControl(): void {
    if (this.currentPlanControlId) {
      this.options.onPlanControlResolved?.(this.currentPlanControlId);
      this.currentPlanControlId = undefined;
    }
  }

  private reconcilePlanControl(control: RuntimePlanControlSnapshot | undefined): void {
    const projection = control?.projection;
    if (!control || !projection || projection.sessionId !== this.sessionId) return;
    if (projection.sessionSequence < this.planProjectionSequence) return;
    this.planProjectionSequence = projection.sessionSequence;
    const actionable =
      control.availability === "ready" &&
      (control.state === "pending_review" || control.state === "interrupted");
    const notice = actionable
      ? planControlNoticeFromProjection(
          projection,
          control.state === "interrupted" ? "interrupted" : "review",
        )
      : undefined;
    if (!this.planControlConnected || !notice) {
      this.dismissPlanControl();
      const revisionRequest = projection.revisionRequest;
      if (
        this.planControlConnected &&
        revisionRequest &&
        this.surfacedRevisionRequestId !== revisionRequest.operationId
      ) {
        this.surfacedRevisionRequestId = revisionRequest.operationId;
        this.reporter.pushSystemMessage(
          `计划 ${revisionRequest.planId}@${revisionRequest.expectedRevision} 的旧审批已失效；修改请求已持久化，等待 Runtime 继续完成。`,
        );
      } else if (
        this.planControlConnected &&
        (control.availability === "unavailable" ||
          control.state === "admitting" ||
          control.state === "recovery_required")
      ) {
        this.reporter.pushSystemMessage(
          control.availability === "unavailable"
            ? "Plan 控制面尚未连接；审批动作已隐藏，连接恢复后会自动重新绑定。"
            : control.state === "admitting"
              ? "Plan 执行请求已持久化，Runtime 正在恢复唯一执行；重复操作已禁用。"
              : "Plan 控制状态需要 Runtime 恢复；旧审批已失效且不可执行。",
        );
      }
      return;
    }
    this.surfacedRevisionRequestId = undefined;
    if (this.currentPlanControlId && this.currentPlanControlId !== notice.controlId) {
      this.options.onPlanControlResolved?.(this.currentPlanControlId);
    }
    this.currentPlanControlId = notice.controlId;
    this.onPlanControl?.(notice);
  }

  /** ask-user 对话框动作 → prompt.respond RPC（幂等键新生成；answer=optionId/label/自由文本）。 */
  readonly respondPrompt = async (promptId: string, answer: string): Promise<boolean> => {
    try {
      await this.client.request("prompt.respond", {
        workspacePath: this.workspacePath,
        promptId,
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        answer,
        idempotencyKey: randomUUID(),
      });
      return true;
    } catch {
      return false;
    }
  };

  private handlePromptRequested(payload: RuntimeNotificationMap["prompt.requested"]): void {
    const prompt =
      typeof payload.prompt === "object" && payload.prompt !== null
        ? (payload.prompt as Record<string, unknown>)
        : {};
    const question = typeof prompt["question"] === "string" ? prompt["question"] : "";
    const rawOptions = Array.isArray(prompt["options"]) ? prompt["options"] : [];
    const options: AskUserOption[] = [];
    for (const raw of rawOptions) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry["optionId"] !== "string" || typeof entry["label"] !== "string") continue;
      options.push({
        optionId: entry["optionId"],
        label: entry["label"],
        ...(typeof entry["description"] === "string" ? { description: entry["description"] } : {}),
      });
    }
    if (!question) return;
    this.options.onPrompt?.({
      requestId: payload.promptId,
      question,
      ...(typeof prompt["header"] === "string" ? { header: prompt["header"] } : {}),
      options,
      ...(prompt["freeText"] === true ? { freeText: true } : {}),
    });
  }
}

function resolvePreSessionDefaults(defaults: RuntimeUserDefaults): RuntimeUserDefaults {
  return {
    ...(defaults.modelRouteId ? { modelRouteId: defaults.modelRouteId } : {}),
    collaborationMode: defaults.collaborationMode ?? "agent",
    permissionMode: defaults.permissionMode ?? "ask",
    ...(defaults.orchestrationMode ? { orchestrationMode: defaults.orchestrationMode } : {}),
    ...(defaults.thinkingEffort ? { thinkingEffort: defaults.thinkingEffort } : {}),
  };
}

function isDefinitelyNotExecuted(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { outcome?: unknown; code?: unknown };
  return value.outcome === "not_executed" || value.code === "ATTACHMENT_REJECTED";
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function draftFromPendingInput(input: RuntimeUserInput): PendingSendDraft {
  if (input.kind === "text") {
    return {
      text: input.text,
      ...(input.attachments ? { attachments: input.attachments } : {}),
    };
  }
  if (input.kind === "skill") {
    return { text: `/skill ${input.name}${input.args ? ` ${input.args}` : ""}` };
  }
  return { text: `/agent ${input.name} ${input.task}` };
}
