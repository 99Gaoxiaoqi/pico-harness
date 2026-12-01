import { realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  connectOrSpawnRuntimeHost,
  readHostRegistration,
  resolveRootControlNamespace,
  resolveStorageRoot,
  RUNTIME_HOST_PROTOCOL_VERSION,
  type HostRegistration,
  type ClientSurface,
  type ConnectOrSpawnRuntimeHostInput,
  type RuntimeHostConnection,
  RuntimeHostOperationError,
  RuntimeHostTransportError,
} from "@pico/runtime-host";
import {
  isRuntimeTerminalFrame,
  type RuntimeTerminalFrame,
  isEphemeralRuntimeNotificationTopic,
  parseRuntimeNotification,
  parseRuntimeResult,
  RuntimeNotificationBuffer,
  RuntimeProtocolError,
  type RuntimeNotificationBufferOptions,
  type RuntimeNotification,
  type RuntimeMethod,
  type RuntimeParams,
  type RuntimeResult,
  type RuntimeSessionSubscriptionFrame,
} from "@pico/protocol";
import { computeBackoffDelay, ERROR_CATEGORY_PROFILES, type ErrorCategory } from "@pico/core";
import { remoteErrorCategory } from "@pico/protocol/remote";
import { retireSessionOwnerLeasesForTerminatedProcess } from "@pico/storage";
import { raceWithDeadlineReject, waitForDelay } from "@pico/core/async";
import { resolveCanonicalPicoHome } from "@pico/storage/pico-paths";
import {
  ensurePicoRuntimeHostEventOperationsRegistered,
  ensurePicoRuntimeHostOperationsRegistered,
  ensurePicoRuntimeHostSessionContinuityOperationsRegistered,
  ensurePicoRuntimeHostShutdownOperationRegistered,
} from "@pico/pico-host/runtime-host-operations";

const SHORT_RUNTIME_REQUEST_METHODS: ReadonlySet<RuntimeMethod> = new Set([
  "diagnostics.resources",
  "config.get",
  "config.user.get",
  "session.settings.get",
  "goal.get",
  "subagents.get",
  "skills.user.list",
  "mcp.user.list",
  "workspace.trustStatus",
  "terminal.list",
  "terminal.ownershipCapabilities",
  "events.subscribe",
  "events.replay",
  "session.subscription.open",
  "session.subscription.close",
  "session.transcript.page",
  "session.transcript.anchors",
  "session.transcript.search",
  "session.transcript.advance",
]);

/** A wait budget, not a cancellation or replay permission. */
export function runtimeRequestTimeoutMsForMethod(method: RuntimeMethod): number {
  return method === "runtime.ping"
    ? 15_000
    : SHORT_RUNTIME_REQUEST_METHODS.has(method)
      ? 45_000
      : 125_000;
}

function requestWaitTimeout(cause?: Error): RuntimeClientError {
  return new RuntimeClientError(
    "RUNTIME_REQUEST_TIMEOUT",
    "请求等待超时；操作可能仍在执行",
    false,
    cause ? { cause } : undefined,
  );
}

function isRequestWaitTimeout(error: unknown, connection: RuntimeHostConnection): boolean {
  return (
    (error instanceof RuntimeHostTransportError &&
      error.code === "read_timeout" &&
      connection.terminalError === undefined) ||
    (error instanceof RuntimeClientError && error.code === "RUNTIME_REQUEST_TIMEOUT")
  );
}

async function beforeRequestDeadline<T>(operation: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    void operation.catch(() => undefined);
    throw requestWaitTimeout();
  }
  return raceWithDeadlineReject(operation, remaining, () => requestWaitTimeout());
}

const CONNECT_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** 杀 daemon 重生路径的重试时间预算（吸收冷启动环境波动与将死残留竞态）。 */
const KERNEL_RETRY_WINDOW_MS = 60_000;

/**
 * 幂等方法白名单（3-B-4 / P1-2）：仅这些方法在传输级失败（连接已 terminal）后
 * 走"丢弃死连接 → 重生 daemon → 重发"循环。读方法重发无副作用；events.*
 * 走类型化桥接且 daemon 订阅是覆盖语义，重订等价。其余写方法（session.send /
 * run.start / rewind.apply / jobs.runNow 等）的失败窗口无法区分"daemon 死亡"
 * 与"响应在途丢失"——自动重发可能双执行（双 LLM turn / 双提交），一律立即
 * 上抛 RUNTIME_DISCONNECTED（retryable=true），由调用方决策是否人工重试。
 * 有意排除：diagnostics.run（doctor 执行检查，副作用未证伪）、一切状态变更方法。
 */
const KERNEL_RETRY_SAFE_METHODS: ReadonlySet<RuntimeMethod> = new Set<RuntimeMethod>([
  "runtime.ping",
  "diagnostics.resources",
  "session.list",
  "session.execution.query",
  "session.execution.summary",
  "session.get",
  "session.settings.get",
  "session.transcript.page",
  "session.transcript.anchors",
  "session.transcript.search",
  "session.transcript.advance",
  "goal.get",
  "runs.list",
  "run.get",
  "changes.list",
  "changes.diff",
  "rewind.list",
  "rewind.preview",
  // 幂等取消：重发已解析的 prompt 返回 cancelled=false，不产生第二次副作用。
  "prompt.cancel",
  "memory.list",
  "memory.get",
  "memory.settings.get",
  "memory.context.preview",
  "memory.metrics.get",
  "jobs.list",
  "jobs.history",
  "config.get",
  "config.user.get",
  "config.effective.get",
  "provider.list",
  "provider.test",
  "provider.credential.status",
  "catalog.models",
  "catalog.agents",
  "catalog.skills",
  "config.skills",
  "config.mcpServers",
  "skills.user.list",
  "skills.effective.list",
  "mcp.user.list",
  "mcp.effective.list",
  "usage.get",
  "workspace.status",
  "workspace.list",
  "workspace.temporary.ensure",
  "workspace.trustStatus",
  // 幂等写（重复执行同态）：工作区注册/信任——重复 register/trust 返回同态
  // 结果，冷启动窗口（connectOrSpawn 拉起慢）内可安全自动重试。unregister
  // 重复执行的返回形态未证伪，保守不入（P1-2 测试以其为非幂等代表）。
  "workspace.register",
  "workspace.trust",
  "events.subscribe",
  "events.replay",
]);
const KERNEL_RETRY_BACKOFF_MS = 200;
const SHUTDOWN_CONFIRMATION_TIMEOUT_MS = 12_000;
const SHUTDOWN_CONFIRMATION_POLL_MS = 100;

const DEFAULT_RECONNECT_DELAY_MS = 100;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 2_000;
const MAX_REMEMBERED_EVENT_IDS = 10_000;

function positiveDelay(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export interface LocalRuntimeClientOptions {
  /** Trusted local caller identity; gateways supply the authenticated device owner. */
  readonly terminalOwnerId?: string;
  readonly surface?: ClientSurface;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  /** Bounded replay overlap queue; injectable for constrained hosts and integration tests. */
  readonly replayBufferOptions?: RuntimeNotificationBufferOptions;
  /** runtime-host 交互根（默认 canonical PICO_HOME）。 */
  readonly runtimeHostRootPath?: string;
  /** Host-owned daemon entrypoint for bundled callers whose import.meta.url is rewritten. */
  readonly candidateEntrypoint?: string | URL;
  /** @internal Integration-test ownership seam; production callers must omit it. */
  readonly candidateLauncher?: ConnectOrSpawnRuntimeHostInput["candidateLauncher"];
  /** @internal Integration-test budget seam; production callers must omit it. */
  readonly requestTimeoutMsForMethod?: (method: RuntimeMethod) => number;
  readonly onResponseMetrics?: (metrics: {
    readonly method: RuntimeMethod;
    readonly encodedBytes: number;
    readonly decodeMs: number;
  }) => void;
}

export interface RuntimeClient {
  request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>>;
  subscribe(
    params: RuntimeParams<"events.subscribe">,
    listener: (notification: RuntimeNotification) => void,
  ): Promise<{
    readonly replay: RuntimeResult<"events.subscribe">;
    readonly dispose: () => void;
  }>;
  subscribeTerminalFrames?(
    listener: (frame: RuntimeTerminalFrame) => void,
    onDisconnect?: () => void,
  ): { readonly dispose: () => void };
  subscribeSessionFrames(
    listener: (frame: RuntimeSessionSubscriptionFrame) => void,
    onDisconnect?: () => void,
  ): { readonly dispose: () => void };
  close(): void;
}

export class RuntimeClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RuntimeClientError";
  }

  get category(): ErrorCategory {
    return remoteErrorCategory(this.code);
  }
}

/** 连接级能力面：订阅环与请求路径只依赖这四个成员，传输实现可替换。 */
interface RuntimeTransportConnection {
  setEventListener(listener: (event: Record<string, unknown>) => void): void;
  setDisconnectListener(listener: () => void): void;
  open(): Promise<void>;
  request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>>;
  /** 请求常驻 daemon 优雅关停。 */
  shutdownHost(): Promise<void>;
  close(): void;
}

/**
 * Shared local Runtime transport. Requests reuse one connection; every
 * long-lived subscription owns its own connection（kernel 承载下一连接一订阅）。
 *
 * 唯一承载是 runtime-host kernel（connectOrSpawn 拉起 daemon candidate，
 * runtime.request 通用桥接 + events.* 类型化桥接）。
 */
export class LocalRuntimeClient implements RuntimeClient {
  private readonly requestTimeoutMsForMethod: (method: RuntimeMethod) => number;
  private readonly onResponseMetrics: LocalRuntimeClientOptions["onResponseMetrics"];
  private readonly requestConnection: RuntimeTransportConnection;
  private readonly subscriptions = new Set<RuntimeSubscription>();
  private readonly terminalOwnerId: string;
  private readonly surface: ClientSurface;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly replayBufferOptions: RuntimeNotificationBufferOptions | undefined;
  private readonly runtimeHostRootPath: string | undefined;
  private readonly candidateEntrypoint: string | URL | undefined;
  private readonly candidateLauncher:
    | ConnectOrSpawnRuntimeHostInput["candidateLauncher"]
    | undefined;
  private readonly sessionFrameListeners = new Set<
    (frame: RuntimeSessionSubscriptionFrame) => void
  >();
  private readonly terminalFrameListeners = new Set<(frame: RuntimeTerminalFrame) => void>();
  private readonly terminalDisconnectListeners = new Set<() => void>();
  private readonly sessionDisconnectListeners = new Set<() => void>();
  private closed = false;

  constructor(options: LocalRuntimeClientOptions = {}) {
    this.surface = options.surface ?? "tui";
    this.terminalOwnerId = options.terminalOwnerId ?? `${this.surface}:${randomUUID()}`;
    this.reconnectDelayMs = positiveDelay(options.reconnectDelayMs, DEFAULT_RECONNECT_DELAY_MS);
    this.maxReconnectDelayMs = Math.max(
      this.reconnectDelayMs,
      positiveDelay(options.maxReconnectDelayMs, DEFAULT_MAX_RECONNECT_DELAY_MS),
    );
    this.replayBufferOptions = options.replayBufferOptions;
    this.runtimeHostRootPath = options.runtimeHostRootPath;
    this.candidateEntrypoint = options.candidateEntrypoint;
    this.candidateLauncher = options.candidateLauncher;
    this.requestTimeoutMsForMethod =
      options.requestTimeoutMsForMethod ?? runtimeRequestTimeoutMsForMethod;
    this.onResponseMetrics = options.onResponseMetrics;
    this.requestConnection = this.createConnection();
    this.requestConnection.setEventListener((event) => this.deliverSessionFrame(event));
    this.requestConnection.setDisconnectListener(() => {
      for (const listener of this.sessionDisconnectListeners) listener();
      for (const listener of this.terminalDisconnectListeners) listener();
    });
  }

  async connect(): Promise<void> {
    this.assertOpen();
    await this.requestConnection.open();
  }

  async request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>> {
    this.assertOpen();
    return this.requestConnection.request(method, params);
  }

  async subscribe(
    params: RuntimeParams<"events.subscribe">,
    listener: (notification: RuntimeNotification) => void,
  ): Promise<{
    readonly replay: RuntimeResult<"events.subscribe">;
    readonly dispose: () => void;
  }> {
    this.assertOpen();
    const workspacePath = await realpath(params.workspacePath);
    this.assertOpen();
    const subscription = new RuntimeSubscription({
      connection: this.createConnection(),
      params: {
        ...params,
        workspacePath,
      },
      listener,
      reconnectDelayMs: this.reconnectDelayMs,
      maxReconnectDelayMs: this.maxReconnectDelayMs,
      ...(this.replayBufferOptions ? { replayBufferOptions: this.replayBufferOptions } : {}),
      onDispose: () => this.subscriptions.delete(subscription),
    });
    this.subscriptions.add(subscription);
    try {
      const replay = await subscription.start();
      return { replay, dispose: () => subscription.dispose() };
    } catch (error) {
      subscription.dispose();
      throw error;
    }
  }

  subscribeSessionFrames(
    listener: (frame: RuntimeSessionSubscriptionFrame) => void,
    onDisconnect?: () => void,
  ): { readonly dispose: () => void } {
    this.assertOpen();
    this.sessionFrameListeners.add(listener);
    if (onDisconnect) this.sessionDisconnectListeners.add(onDisconnect);
    return {
      dispose: () => {
        this.sessionFrameListeners.delete(listener);
        if (onDisconnect) this.sessionDisconnectListeners.delete(onDisconnect);
      },
    };
  }

  subscribeTerminalFrames(
    listener: (frame: RuntimeTerminalFrame) => void,
    onDisconnect?: () => void,
  ): { readonly dispose: () => void } {
    this.assertOpen();
    this.terminalFrameListeners.add(listener);
    if (onDisconnect) this.terminalDisconnectListeners.add(onDisconnect);
    return {
      dispose: () => {
        this.terminalFrameListeners.delete(listener);
        if (onDisconnect) this.terminalDisconnectListeners.delete(onDisconnect);
      },
    };
  }

  /** 请求当前 Runtime Host daemon 优雅关停。 */
  async shutdownDaemon(): Promise<void> {
    this.assertOpen();
    await this.requestConnection.open();
    await this.requestConnection.shutdownHost();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.requestConnection.close();
    for (const subscription of [...this.subscriptions]) subscription.dispose();
    this.subscriptions.clear();
    this.terminalFrameListeners.clear();
    this.terminalDisconnectListeners.clear();
    this.sessionFrameListeners.clear();
    this.sessionDisconnectListeners.clear();
  }

  private deliverSessionFrame(event: Record<string, unknown>): void {
    if (isRuntimeTerminalFrame(event)) {
      for (const listener of this.terminalFrameListeners) listener(event);
      return;
    }
    if (!isSessionSubscriptionFrame(event)) return;
    for (const listener of this.sessionFrameListeners) listener(event);
  }

  private createConnection(): RuntimeTransportConnection {
    return new KernelRuntimeConnection(
      this.runtimeHostRootPath ?? resolveCanonicalPicoHome(),
      this.candidateEntrypoint,
      this.candidateLauncher,
      this.terminalOwnerId,
      this.surface,
      this.requestTimeoutMsForMethod,
      this.onResponseMetrics,
    );
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RuntimeClientError("RUNTIME_CLIENT_CLOSED", "本机 Runtime 连接已关闭", true);
    }
  }
}

interface RuntimeSubscriptionOptions {
  readonly connection: RuntimeTransportConnection;
  readonly params: RuntimeParams<"events.subscribe">;
  readonly listener: (notification: RuntimeNotification) => void;
  readonly reconnectDelayMs: number;
  readonly maxReconnectDelayMs: number;
  readonly replayBufferOptions?: RuntimeNotificationBufferOptions;
  readonly onDispose: () => void;
}

interface RuntimeReplayCycle {
  /** Only concurrent durable live events need replay overlap tracking; the queue bounds this set. */
  readonly pendingDurableEventIds: Set<string>;
  readonly replayedPendingEventIds: Set<string>;
  readonly pendingLiveEvents: RuntimeNotificationBuffer;
  overflowed: boolean;
}

class RuntimeSubscription {
  private readonly seenEventIds = new Set<string>();
  private replayCycle: RuntimeReplayCycle | undefined;
  private lastEventId: string | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttempt = 0;
  private recoveryFenced = false;
  private disposed = false;

  constructor(private readonly options: RuntimeSubscriptionOptions) {
    this.lastEventId = options.params.afterEventId;
    if (this.lastEventId) this.rememberEventId(this.lastEventId);
    options.connection.setEventListener((event) =>
      this.handleEvent(parseRuntimeNotification(event)),
    );
    options.connection.setDisconnectListener(() => this.scheduleReconnect());
  }

  async start(): Promise<RuntimeResult<"events.subscribe">> {
    return this.connectAndSubscribe(false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelReconnect();
    this.options.connection.close();
    this.discardReplayCycle();
    this.options.onDispose();
  }

  private async connectAndSubscribe(
    deliverReplay: boolean,
    allowCursorReset = true,
  ): Promise<RuntimeResult<"events.subscribe">> {
    try {
      return await this.connectAndSubscribeOnce(deliverReplay);
    } catch (error) {
      if (
        allowCursorReset &&
        this.lastEventId &&
        error instanceof RuntimeClientError &&
        error.code === "INVALID_PARAMS"
      ) {
        this.lastEventId = undefined;
        this.seenEventIds.clear();
        return this.connectAndSubscribe(deliverReplay, false);
      }
      if (deliverReplay && !this.disposed) this.scheduleReconnect();
      throw error;
    }
  }

  private async connectAndSubscribeOnce(
    deliverReplay: boolean,
  ): Promise<RuntimeResult<"events.subscribe">> {
    if (this.disposed) {
      throw new RuntimeClientError("RUNTIME_CLIENT_CLOSED", "Runtime 事件订阅已关闭", true);
    }
    const replayCycle = this.beginReplayCycle();
    let replayComplete = false;
    try {
      const firstPage = await this.options.connection.request("events.subscribe", {
        workspacePath: this.options.params.workspacePath,
        ...(this.lastEventId ? { afterEventId: this.lastEventId } : {}),
      });
      const events: RuntimeNotification[] = [];
      let page: RuntimeResult<"events.replay"> = firstPage;
      let first = true;
      const highWatermarkEventId = firstPage.highWatermarkEventId;
      while (true) {
        for (const event of page.events) {
          if (isEphemeralRuntimeNotificationTopic(event.topic)) {
            throw this.invalidReplayPage("Runtime durable 回放页包含 ephemeral 事件");
          }
          if (replayCycle.pendingDurableEventIds.has(event.eventId)) {
            replayCycle.replayedPendingEventIds.add(event.eventId);
          }
          if (!this.acceptEvent(event)) continue;
          if (!deliverReplay && first) events.push(event);
          else this.notify(event);
        }
        if (replayCycle.overflowed) {
          throw this.invalidReplayPage("Runtime 回放期间 durable 实时事件超过缓冲预算，请重新订阅");
        }
        if (!page.hasMore) break;
        const nextAfterEventId = page.nextAfterEventId;
        if (!nextAfterEventId || !highWatermarkEventId) {
          throw this.invalidReplayPage("Runtime 回放页缺少 next cursor 或 high-watermark");
        }
        const nextPage = await this.options.connection.request("events.replay", {
          workspacePath: this.options.params.workspacePath,
          afterEventId: nextAfterEventId,
          highWatermarkEventId,
        });
        if (nextPage.highWatermarkEventId !== highWatermarkEventId) {
          throw this.invalidReplayPage("Runtime 回放页 high-watermark 发生变化");
        }
        if (nextPage.hasMore && nextPage.nextAfterEventId === nextAfterEventId) {
          throw this.invalidReplayPage("Runtime 回放 cursor 未向前推进");
        }
        page = nextPage;
        first = false;
      }
      this.reconnectAttempt = 0;
      replayComplete = true;
      return {
        subscribed: true,
        events,
        hasMore: false,
        ...(page.nextAfterEventId ? { nextAfterEventId: page.nextAfterEventId } : {}),
        ...(highWatermarkEventId ? { highWatermarkEventId } : {}),
      };
    } finally {
      this.finishReplayCycle(replayCycle, replayComplete);
    }
  }

  private handleEvent(event: RuntimeNotification): void {
    if (this.disposed || !this.matchesWorkspace(event)) return;
    if (this.replayCycle) {
      const accepted = this.replayCycle.pendingLiveEvents.push(event);
      this.replayCycle.overflowed ||= !accepted;
      if (accepted && !isEphemeralRuntimeNotificationTopic(event.topic)) {
        this.replayCycle.pendingDurableEventIds.add(event.eventId);
      }
      return;
    }
    if (this.recoveryFenced) return;
    this.deliverLiveEvent(event);
  }

  private deliverLiveEvent(event: RuntimeNotification): void {
    if (this.acceptEvent(event)) this.notify(event);
  }

  private acceptEvent(event: RuntimeNotification): boolean {
    if (this.disposed || !this.matchesWorkspace(event) || !this.rememberEventId(event.eventId)) {
      return false;
    }
    // Best-effort live events are deliberately absent from the durable ledger. Advancing the
    // replay cursor to their event ID would make the next reconnect start from a non-existent
    // durable position and could skip retained notifications.
    if (!isEphemeralRuntimeNotificationTopic(event.topic)) this.lastEventId = event.eventId;
    return true;
  }

  private matchesWorkspace(event: RuntimeNotification): boolean {
    return event.scope.workspacePath === this.options.params.workspacePath;
  }

  private notify(event: RuntimeNotification): void {
    try {
      this.options.listener(event);
    } catch {
      // A renderer listener cannot break the authenticated transport or replay cursor.
    }
  }

  private beginReplayCycle(): RuntimeReplayCycle {
    if (this.replayCycle) {
      throw this.invalidReplayPage("Runtime 回放周期发生重叠");
    }
    const replayCycle: RuntimeReplayCycle = {
      pendingDurableEventIds: new Set<string>(),
      replayedPendingEventIds: new Set<string>(),
      pendingLiveEvents: new RuntimeNotificationBuffer(this.options.replayBufferOptions),
      overflowed: false,
    };
    this.replayCycle = replayCycle;
    return replayCycle;
  }

  private finishReplayCycle(replayCycle: RuntimeReplayCycle, replayComplete: boolean): void {
    if (this.replayCycle !== replayCycle) {
      replayCycle.pendingLiveEvents.clear();
      replayCycle.pendingDurableEventIds.clear();
      replayCycle.replayedPendingEventIds.clear();
      return;
    }
    this.replayCycle = undefined;
    this.recoveryFenced = !replayComplete;
    const pendingLiveEvents = replayComplete ? replayCycle.pendingLiveEvents.drain() : [];
    replayCycle.pendingLiveEvents.clear();
    if (replayComplete && !this.disposed) {
      for (const event of pendingLiveEvents) {
        if (replayCycle.replayedPendingEventIds.has(event.eventId)) continue;
        this.deliverLiveEvent(event);
      }
      this.recoveryFenced = false;
    }
    replayCycle.pendingDurableEventIds.clear();
    replayCycle.replayedPendingEventIds.clear();
  }

  private discardReplayCycle(): void {
    const replayCycle = this.replayCycle;
    this.replayCycle = undefined;
    this.recoveryFenced = false;
    if (!replayCycle) return;
    replayCycle.pendingLiveEvents.clear();
    replayCycle.pendingDurableEventIds.clear();
    replayCycle.replayedPendingEventIds.clear();
  }

  private rememberEventId(eventId: string): boolean {
    if (this.seenEventIds.has(eventId)) return false;
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > MAX_REMEMBERED_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) this.seenEventIds.delete(oldest);
    }
    return true;
  }

  private invalidReplayPage(message: string): RuntimeClientError {
    return new RuntimeClientError("RUNTIME_INVALID_RESPONSE", message, true);
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = computeBackoffDelay({
      attempt: Math.min(this.reconnectAttempt++, 10),
      baseMs: this.options.reconnectDelayMs,
      maxMs: this.options.maxReconnectDelayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.disposed) return;
      void this.connectAndSubscribe(true).catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private cancelReconnect(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }
}

class KernelRuntimeConnection implements RuntimeTransportConnection {
  private hostConnection: RuntimeHostConnection | undefined;
  private hostRegistration: HostRegistration | undefined;
  private connecting: Promise<void> | undefined;
  private eventListener?: (event: Record<string, unknown>) => void;
  private disconnectListener?: () => void;
  private closed = false;

  constructor(
    private readonly rootPath: string,
    private readonly candidateEntrypoint?: string | URL,
    private readonly candidateLauncher?: ConnectOrSpawnRuntimeHostInput["candidateLauncher"],
    private readonly terminalOwnerId: string = `tui:${randomUUID()}`,
    private readonly surface: ClientSurface = "tui",
    private readonly requestTimeoutMsForMethod = runtimeRequestTimeoutMsForMethod,
    private readonly onResponseMetrics?: LocalRuntimeClientOptions["onResponseMetrics"],
  ) {}

  setEventListener(listener: (event: Record<string, unknown>) => void): void {
    this.eventListener = listener;
  }

  setDisconnectListener(listener: () => void): void {
    this.disconnectListener = listener;
  }

  async shutdownHost(): Promise<void> {
    await this.open();
    const connection = this.hostConnection;
    const registration = this.hostRegistration;
    if (!connection || !registration) {
      throw new RuntimeClientError("RUNTIME_DISCONNECTED", "本机 Runtime daemon 连接已断开", true);
    }
    // 当前协议保证成功响应先刷入 transport，再进入 drain。响应前 EOF 或连接关闭
    // 必须原样失败，不能被解释为关停成功。
    try {
      await connection.requestRegistered("runtime.shutdown", {});
    } catch (error) {
      throw translateKernelRequestError(error);
    }
    await this.confirmShutdownCompletion(registration);
  }

  async open(): Promise<void> {
    if (this.closed) {
      throw new RuntimeClientError("RUNTIME_CLIENT_CLOSED", "本机 Runtime 连接已关闭", true);
    }
    const current = this.hostConnection;
    if (current && current.terminalError === undefined) return;
    if (current) {
      this.hostConnection = undefined;
      await current.close().catch(() => undefined);
    }
    if (!this.connecting) {
      this.connecting = this.openKernel().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
  }

  async request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>> {
    await this.open();
    if (this.closed) {
      throw new RuntimeClientError("RUNTIME_CLIENT_CLOSED", "本机 Runtime 连接已关闭", true);
    }
    const connection = this.hostConnection;
    if (!connection) {
      throw new RuntimeClientError("RUNTIME_DISCONNECTED", "本机 Runtime daemon 连接已断开", true);
    }
    const requestDeadline =
      performance.now() +
      positiveDelay(
        this.requestTimeoutMsForMethod(method),
        runtimeRequestTimeoutMsForMethod(method),
      );
    const invoke = (active: RuntimeHostConnection) => {
      const remaining = requestDeadline - performance.now();
      if (remaining <= 0) throw requestWaitTimeout();
      return requestOverKernelConnection(
        active,
        method,
        params,
        Math.ceil(remaining),
        this.onResponseMetrics,
      );
    };
    try {
      return await invoke(connection);
    } catch (error) {
      if (isRequestWaitTimeout(error, connection)) throw requestWaitTimeout(error as Error);
      if (
        error instanceof RuntimeHostOperationError ||
        error instanceof RuntimeProtocolError ||
        this.closed
      ) {
        throw translateKernelRequestError(error);
      }
      // 传输级失败且连接已 terminal（如 daemon 被杀后断连传播慢于本次请求的
      // 竞态窗口）：仅幂等方法（KERNEL_RETRY_SAFE_METHODS）丢弃死连接，open()
      // 经 connectOrSpawn 重生 daemon 后重试。重生过程可能连到将死进程的残留
      // socket（handshake 成功但进程随即死透），且冷启动受环境波动影响可达数十
      // 秒——按时间预算循环而非固定次数，兑现"下一次请求拉起 daemon"的 kernel
      // 承载语义。非幂等写方法不自动重发（P1-2：失败窗口无法排除响应在途丢失，
      // 重发可能双执行），立即上抛交由调用方决策。操作级错误（host_not_ready
      // 等）与本地 decodeInput 失败同样不在此循环内。
      if (connection.terminalError === undefined || !KERNEL_RETRY_SAFE_METHODS.has(method)) {
        throw translateKernelRequestError(error);
      }
      const retryDeadline = Math.min(requestDeadline, performance.now() + KERNEL_RETRY_WINDOW_MS);
      let lastError: unknown = error;
      while (performance.now() < retryDeadline) {
        if (this.closed) break;
        if (this.hostConnection === connection) this.hostConnection = undefined;
        await connection.close().catch(() => undefined);
        try {
          await beforeRequestDeadline(this.open(), retryDeadline);
        } catch (openError) {
          if (
            openError instanceof RuntimeClientError &&
            openError.code === "RUNTIME_REQUEST_TIMEOUT"
          )
            throw openError;
          break;
        }
        const revived = this.hostConnection;
        if (!revived) break;
        try {
          return await invoke(revived);
        } catch (retryError) {
          if (isRequestWaitTimeout(retryError, revived))
            throw requestWaitTimeout(retryError as Error);
          if (
            retryError instanceof RuntimeHostOperationError ||
            retryError instanceof RuntimeProtocolError ||
            this.closed
          ) {
            throw translateKernelRequestError(retryError);
          }
          lastError = retryError;
          // 给断连传播与新 daemon 注册留出稳定窗口，避免在同一竞态上空转。
          await waitForDelay(
            Math.max(0, Math.min(KERNEL_RETRY_BACKOFF_MS, retryDeadline - performance.now())),
          );
        }
      }
      if (performance.now() >= requestDeadline) throw requestWaitTimeout();
      throw translateKernelRequestError(lastError);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const connection = this.hostConnection;
    this.hostConnection = undefined;
    void connection?.close().catch(() => undefined);
  }

  private async openKernel(): Promise<void> {
    if (this.closed) {
      throw new RuntimeClientError("RUNTIME_CLIENT_CLOSED", "本机 Runtime 连接已关闭", true);
    }
    // 动态 spec 注册表是进程级的：client 侧的 decodeInput/decodeOutput 同样要能
    // 解析桥接操作（daemon 进程的注册不能代替本进程）。幂等。
    ensurePicoRuntimeHostOperationsRegistered();
    ensurePicoRuntimeHostEventOperationsRegistered();
    ensurePicoRuntimeHostSessionContinuityOperationsRegistered();
    ensurePicoRuntimeHostShutdownOperationRegistered();
    const result = await connectOrSpawnRuntimeHost({
      rootPath: this.rootPath,
      surface: this.surface,
      protocol: { min: RUNTIME_HOST_PROTOCOL_VERSION, max: RUNTIME_HOST_PROTOCOL_VERSION },
      clientInstanceId: this.terminalOwnerId,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      candidateEntrypoint: this.candidateEntrypoint ?? resolveDaemonCandidateEntrypoint(),
      ...(this.candidateLauncher ? { candidateLauncher: this.candidateLauncher } : {}),
    });
    if (result.kind !== "connected") {
      throw new RuntimeClientError(
        "RUNTIME_UNAVAILABLE",
        `无法连接本机 Runtime daemon（${describeElectionFailure(result)}）`,
        true,
      );
    }
    const connection = result.connection;
    connection.setEventListener((event) => {
      this.eventListener?.(event);
    });
    void connection.closed.then(
      () => this.handleKernelDisconnect(connection),
      () => this.handleKernelDisconnect(connection),
    );
    const capability = await resolveStorageRoot({ path: this.rootPath, kind: "interactive" });
    const registration = await readHostRegistration(
      join(resolveRootControlNamespace(), capability.rootId),
    );
    if (!registration || registration.hostEpoch !== connection.hostEpoch) {
      await connection.close().catch(() => undefined);
      throw new RuntimeClientError(
        "RUNTIME_DISCONNECTED",
        "本机 Runtime daemon registration 已在连接期间变更",
        true,
      );
    }
    this.hostRegistration = registration;
    this.hostConnection = connection;
  }

  private handleKernelDisconnect(connection: RuntimeHostConnection): void {
    if (this.hostConnection !== connection) return;
    this.hostConnection = undefined;
    this.hostRegistration = undefined;
    this.disconnectListener?.();
  }

  private async confirmShutdownCompletion(registration: HostRegistration): Promise<void> {
    const capability = await resolveStorageRoot({ path: this.rootPath, kind: "interactive" });
    const controlDirectory = join(resolveRootControlNamespace(), capability.rootId);
    const deadline = performance.now() + SHUTDOWN_CONFIRMATION_TIMEOUT_MS;
    let lastState: string;
    do {
      const currentRegistration = await readHostRegistration(controlDirectory);
      const processExited = !isProcessAlive(registration.pid);
      const registrationExited = currentRegistration?.hostEpoch !== registration.hostEpoch;
      if (processExited && registrationExited) {
        try {
          await retireSessionOwnerLeasesForTerminatedProcess({
            picoHome: this.rootPath,
            expectedPid: registration.pid,
          });
          return;
        } catch (error) {
          throw new RuntimeClientError(
            "RUNTIME_SHUTDOWN_UNCONFIRMED",
            `Runtime daemon 已退出，但 Session 所有权迁移失败（PID ${registration.pid}）`,
            true,
            { cause: error },
          );
        }
      }
      lastState = `pidExited=${processExited}, registrationExited=${registrationExited}`;
      await waitForDelay(
        Math.min(SHUTDOWN_CONFIRMATION_POLL_MS, Math.max(0, deadline - performance.now())),
      );
    } while (performance.now() < deadline);
    throw new RuntimeClientError(
      "RUNTIME_SHUTDOWN_UNCONFIRMED",
      `Runtime daemon 响应关停后仍未完成退出确认（PID ${registration.pid}；${lastState}）`,
      true,
    );
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "EPERM"
    );
  }
}

function isSessionSubscriptionFrame(
  value: Record<string, unknown>,
): value is RuntimeSessionSubscriptionFrame {
  return (
    typeof value["hostEpoch"] === "string" &&
    value["hostEpoch"].length > 0 &&
    typeof value["subscriptionId"] === "string" &&
    value["subscriptionId"].length > 0 &&
    typeof value["sessionId"] === "string" &&
    value["sessionId"].length > 0 &&
    typeof value["sequence"] === "number" &&
    Number.isSafeInteger(value["sequence"]) &&
    value["sequence"] > 0 &&
    typeof value["type"] === "string" &&
    [
      "subscription.session_delta",
      "subscription.tool_event",
      "subscription.subagent_update",
      "subscription.run_state",
      "subscription.transcript_advanced",
      "subscription.resource_changed",
      "subscription.continuity_degraded",
      "subscription.closed",
    ].includes(value["type"])
  );
}

function resolveDaemonCandidateEntrypoint(): string {
  const bundledPath = fileURLToPath(new URL("./daemon-main.js", import.meta.url));
  if (existsSync(bundledPath)) return bundledPath;
  const sourcePath = fileURLToPath(new URL("./daemon-main.ts", import.meta.url));
  if (existsSync(sourcePath)) return sourcePath;
  return bundledPath;
}

/** 选举失败的人类可读归因——退出码协议上报的失败原因优先于笼统超时。 */
function describeElectionFailure(
  result: Awaited<ReturnType<typeof connectOrSpawnRuntimeHost>>,
): string {
  if (result.kind === "incompatible") return "协议不兼容";
  if (result.kind !== "failed") return "runtime-host 选举失败";
  switch (result.reason) {
    case "storage_root_incompatible":
      return "存储根身份不兼容——候选 daemon 无法启动，请检查 PICO_HOME / .pico-storage-root.json 后重试";
    case "internal_startup_failure":
      return "候选 daemon 启动失败（详见 candidate-logs）";
    case "host_unresponsive":
      return "daemon 无响应";
    default:
      return "选举窗口超时";
  }
}

/** Session continuity 需要连接亲和与 push context，与 events.* 一样直连注册操作。 */
async function requestOverKernelConnection<Method extends RuntimeMethod>(
  connection: RuntimeHostConnection,
  method: Method,
  params: RuntimeParams<Method>,
  timeoutMs: number,
  onResponseMetrics?: LocalRuntimeClientOptions["onResponseMetrics"],
): Promise<RuntimeResult<Method>> {
  if (
    method === "events.subscribe" ||
    method === "events.replay" ||
    method === "session.subscription.open" ||
    method === "session.subscription.close" ||
    method === "session.transcript.page" ||
    method === "session.transcript.anchors" ||
    method === "session.transcript.search" ||
    method === "session.transcript.advance"
  ) {
    return parseRuntimeResult(
      method,
      await connection.requestRegistered<RuntimeResult<Method>>(
        method,
        params,
        timeoutMs,
        onResponseMetrics ? (metrics) => onResponseMetrics({ method, ...metrics }) : undefined,
      ),
    );
  }
  const response = await connection.requestRegistered<{ result: RuntimeResult<Method> }>(
    "runtime.request",
    { method, params: params as Record<string, unknown> },
    timeoutMs,
    onResponseMetrics ? (metrics) => onResponseMetrics({ method, ...metrics }) : undefined,
  );
  return parseRuntimeResult(method, response.result);
}

function translateKernelRequestError(error: unknown): RuntimeClientError {
  if (error instanceof RuntimeClientError) return error;
  if (error instanceof RuntimeProtocolError) {
    return new RuntimeClientError(error.code, error.message, false, { cause: error });
  }
  if (!(error instanceof RuntimeHostOperationError)) {
    // 传输/超时类失败按可重试断连处理：订阅环据此走重连退避。
    return new RuntimeClientError(
      "RUNTIME_DISCONNECTED",
      "本机 Runtime daemon 连接已断开",
      true,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
  const projected = HOST_OPERATION_ERRORS[error.code] ?? DEFAULT_HOST_OPERATION_ERROR;
  return new RuntimeClientError(
    projected.wireCode,
    error.message,
    ERROR_CATEGORY_PROFILES[projected.category].retryable,
  );
}

/** runtime-host 操作错误码 → daemon 协议错误码 + core 类别（桥接映射的逆向）。 */
const HOST_OPERATION_ERRORS: Readonly<
  Record<string, { readonly wireCode: string; readonly category: ErrorCategory }>
> = {
  invalid_request: { wireCode: "INVALID_PARAMS", category: "invalid_params" },
  not_found: { wireCode: "NOT_FOUND", category: "not_found" },
  operation_conflict: { wireCode: "CONFLICT", category: "conflict" },
  capability_unavailable: { wireCode: "FORBIDDEN", category: "permission" },
  operation_unavailable: { wireCode: "METHOD_NOT_FOUND", category: "permission" },
  reset_required: { wireCode: "RESET_REQUIRED", category: "conflict" },
  send_recovery_unavailable: { wireCode: "SEND_RECOVERY_UNAVAILABLE", category: "conflict" },
  internal_failure: { wireCode: "INTERNAL_ERROR", category: "internal" },
};

const DEFAULT_HOST_OPERATION_ERROR = {
  wireCode: "RUNTIME_UNAVAILABLE",
  category: "unavailable",
} as const;
