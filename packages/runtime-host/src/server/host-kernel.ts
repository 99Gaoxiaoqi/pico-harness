import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { arch as osArch, release as osRelease } from "node:os";
import {
  assertInteractiveRootOwner,
  authenticateInteractiveRootOwner,
  type InteractiveRootOwner,
} from "../control/root-authority.js";
import { prepareRuntimeHostEndpoint, type RuntimeHostEndpoint } from "../control/endpoint.js";
import { removeHostRegistration, writeHostRegistration } from "../control/registration.js";
import {
  decodeClientFrame,
  negotiateProtocol,
  resolveOperationSpec,
  HOST_DIAGNOSTIC_LOG_MAX_ENTRIES,
  HOST_DIAGNOSTIC_LOG_MAX_ENTRY_BYTES,
  RUNTIME_HOST_COMPATIBILITY_EPOCH,
  RUNTIME_HOST_PROTOCOL_VERSION,
  RUNTIME_HOST_REGISTRATION_KIND,
  RUNTIME_HOST_REGISTRATION_SCHEMA_VERSION,
  type ClientHello,
  type HostOperationErrorCode,
  type HostHandshakeResult,
  type HostLifecycleState,
  type HostRegistration,
  type HostStatusResult,
  type RequestFrame,
} from "../protocol/index.js";
import { FramedTransport } from "../transport/framed-transport.js";
import {
  RuntimeHostConnectionSession,
  type ConnectionOperationLease,
} from "./connection-session.js";
import {
  composeOperationHandlers,
  createUnavailableDomainOperationHandlers,
  type DomainOperationHandlerMap,
  type OperationResidency,
  type OperationHandlerMap,
} from "./operation-dispatcher.js";

const DEFAULT_IDLE_GRACE_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
// Server-side operation deadline：handler 挂死（永不返回）时的兜底。到期后强制
// finish admission（#activeOperations 递减）+ teardown 连接，使 drain 不再无界
// 等待、idle 检查能重新成立。默认 120s：远大于正常 bootstrap 操作，对 LLM turn
// 类长操作也留有余量；3-B 接入业务后可按需调大。
const DEFAULT_OPERATION_DEADLINE_MS = 120_000;
// recover() 启动 deadline：业务恢复钩子挂死时 fail-stop（requestDrain），
// 避免 kernel.start() 无限挂起（此时 shutdown deadline 尚未 arm）。
const RECOVER_STARTUP_DEADLINE_MS = 60_000;
const SHUTDOWN_HANDSHAKE_GRACE_MS = 1_000;
const SHUTDOWN_OPERATION_GRACE_MS = 1_000;
const HOST_PROTOCOL = {
  min: RUNTIME_HOST_PROTOCOL_VERSION,
  max: RUNTIME_HOST_PROTOCOL_VERSION,
} as const;

export type RuntimeHostResidency = OperationResidency;

export class RuntimeHostProcessTerminationRequiredError extends Error {
  readonly code = "process_termination_required";

  constructor(readonly shutdownGraceMs: number) {
    super(`Runtime Host did not shut down within ${shutdownGraceMs} ms`);
    this.name = "RuntimeHostProcessTerminationRequiredError";
  }
}

export interface RuntimeHostCompositionContext {
  owner: InteractiveRootOwner;
  hostEpoch: string;
  acquireResidency(): RuntimeHostResidency;
  /** Irreversible fail-stop latch; normal residency still uses acquireResidency(). */
  retainUntilProcessExit(): void;
  requestDrain(): void;
}

export interface RuntimeHostComposition {
  readonly handlers: DomainOperationHandlerMap;
  releaseConnection?(connectionId: string): void;
  beginDrain(): void;
  recover(): Promise<void>;
  close(): Promise<void>;
}

export type RuntimeHostCompositionFactory = (
  context: RuntimeHostCompositionContext,
) => Promise<RuntimeHostComposition>;

export interface RuntimeHostKernelOptions {
  owner: InteractiveRootOwner;
  idleGraceMs?: number;
  handshakeTimeoutMs?: number;
  shutdownGraceMs?: number;
  /**
   * Server-side deadline for a single operation. A handler that hangs past
   * this window is abandoned: its admission is force-finished (active
   * operation counters decrement), the client receives a best-effort failure
   * response, and the connection is torn down. Defaults to 120s.
   */
  operationDeadlineMs?: number;
  compositionFactory?: RuntimeHostCompositionFactory;
}

export class RuntimeHostKernel {
  readonly hostEpoch = randomUUID();
  readonly closed: Promise<void>;
  readonly #options: RuntimeHostKernelOptions;
  readonly #createdAt = new Date().toISOString();
  readonly #server: Server;
  readonly #handshakingTransports = new Set<FramedTransport>();
  readonly #acceptedTransports = new Set<FramedTransport>();
  readonly #operationDrainWaiters = new Set<() => void>();
  readonly #residencyDrainWaiters = new Set<() => void>();
  readonly #idleGraceMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #shutdownGraceMs: number;
  readonly #operationDeadlineMs: number;
  #endpoint: RuntimeHostEndpoint | undefined;
  #state: HostLifecycleState = "starting";
  // 机制层诊断日志（3-B-4 / M4）：有界环形缓冲，记录 kernel 生命周期关键转移，
  // 供 host.diagnostics.query 拉取。只覆盖 kernel 自身事实（状态转移/关停路径/
  // 所有者丢失），不含领域 handler 事件——那是桥接层的事。
  #diagnosticLogs: string[] = [];
  #activeOperations = 0;
  #activeCommandOperations = 0;
  #activeResidencies = 0;
  #retainedUntilProcessExit = false;
  #composition: RuntimeHostComposition | undefined;
  #compositionDrainBegun = false;
  #compositionStartup: Promise<void> | undefined;
  #operationHandlers: OperationHandlerMap;
  #idleTimer: NodeJS.Timeout | undefined;
  #shutdownRequested = false;
  #shutdownTask: Promise<void> | undefined;
  #shutdownDeadlineTimer: NodeJS.Timeout | undefined;
  #terminationRequired: RuntimeHostProcessTerminationRequiredError | undefined;
  #resolveClosed!: () => void;
  #rejectClosed!: (error: unknown) => void;

  private constructor(options: RuntimeHostKernelOptions) {
    assertDuration(options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS, "idleGraceMs", 0);
    assertDuration(
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      "handshakeTimeoutMs",
      1,
    );
    assertDuration(options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS, "shutdownGraceMs", 1);
    assertDuration(
      options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS,
      "operationDeadlineMs",
      1,
    );
    this.#idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.#operationDeadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS;
    this.#options = options;
    this.#operationHandlers = this.#createOperationHandlers(
      createUnavailableDomainOperationHandlers(),
    );
    this.closed = new Promise((resolve, reject) => {
      this.#resolveClosed = resolve;
      this.#rejectClosed = reject;
    });
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  static async start(options: RuntimeHostKernelOptions): Promise<RuntimeHostKernel> {
    const owner = authenticateInteractiveRootOwner(options.owner);
    let host: RuntimeHostKernel | undefined;
    try {
      host = new RuntimeHostKernel({
        owner,
        ...(options.idleGraceMs === undefined ? {} : { idleGraceMs: options.idleGraceMs }),
        ...(options.handshakeTimeoutMs === undefined
          ? {}
          : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
        ...(options.shutdownGraceMs === undefined
          ? {}
          : { shutdownGraceMs: options.shutdownGraceMs }),
        ...(options.operationDeadlineMs === undefined
          ? {}
          : { operationDeadlineMs: options.operationDeadlineMs }),
        ...(options.compositionFactory === undefined
          ? {}
          : { compositionFactory: options.compositionFactory }),
      });
      await host.#start();
      return host;
    } catch (error) {
      if (host) {
        if (host.#endpoint) {
          host.#requestDrain();
          await host.closed;
        } else {
          await host.#abortStartup();
        }
      } else {
        await owner.close();
      }
      throw error;
    }
  }

  get state(): HostLifecycleState {
    return this.#state;
  }

  get endpoint(): string {
    if (!this.#endpoint) throw new Error("Runtime Host has not started listening");
    return this.#endpoint.path;
  }

  get connectionCount(): number {
    return this.#acceptedTransports.size;
  }

  close(): Promise<void> {
    this.#requestDrain();
    return this.closed;
  }

  #requestDrain(): void {
    if (!this.#shutdownRequested) {
      this.#shutdownRequested = true;
      this.#appendDiagnosticLog("drain requested");
      this.#cancelIdle();
      this.#armShutdownDeadline();
      this.#beginCompositionDrain();
    }
    this.#commitRequestedShutdownIfQuiescent();
  }

  async #start(): Promise<void> {
    await assertInteractiveRootOwner(this.#options.owner);
    this.#endpoint = await prepareRuntimeHostEndpoint({
      rootId: this.#options.owner.capability.rootId,
      hostEpoch: this.hostEpoch,
    });
    await listen(this.#server, this.#endpoint.path);
    await this.#endpoint.prepareAfterListen();
    await this.#publishRegistration();
    const compositionFactory = this.#options.compositionFactory;
    if (compositionFactory) {
      this.#state = "recovering";
      await this.#publishRegistration();
      let settleCompositionStartup!: () => void;
      this.#compositionStartup = new Promise((resolve) => {
        settleCompositionStartup = resolve;
      });
      const compositionStartup = (async () => {
        try {
          this.#composition = await compositionFactory({
            owner: this.#options.owner,
            hostEpoch: this.hostEpoch,
            acquireResidency: () => this.#acquireResidency(),
            retainUntilProcessExit: () => this.#retainUntilProcessExit(),
            requestDrain: () => this.#requestDrain(),
          });
          if (this.#shutdownRequested) this.#beginCompositionDrain();
          this.#operationHandlers = this.#createOperationHandlers(this.#composition.handlers);
          // recover() 是业务注入的恢复钩子；给它一个有界 deadline，挂死的 recover
          // 不能让 kernel.start() 无限挂起（此时 shutdown deadline 尚未 arm）。
          // requestDrain() 触发 #commitShutdown，其 arm 的 shutdown deadline 会在
          // recover 仍不返回时升级为 process_termination_required。
          // recover 成功 settle 后必须 clearTimeout——否则 timer 到期会把已就绪的
          // 健康 host 强制 requestDrain（自我 drain）。
          let recoverDeadlineTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              this.#composition.recover(),
              new Promise<never>((_, reject) => {
                recoverDeadlineTimer = setTimeout(() => {
                  this.#requestDrain();
                  this.#appendDiagnosticLog("composition recover exceeded the startup deadline");
                  reject(
                    new Error("Runtime Host composition recover exceeded the startup deadline"),
                  );
                }, RECOVER_STARTUP_DEADLINE_MS);
              }),
            ]);
          } finally {
            if (recoverDeadlineTimer) clearTimeout(recoverDeadlineTimer);
          }
        } finally {
          settleCompositionStartup();
        }
      })();
      await Promise.race([compositionStartup, this.closed]);
    }
    if (this.#shutdownRequested) {
      this.#commitRequestedShutdownIfQuiescent();
      return;
    }
    this.#state = "ready";
    this.#appendDiagnosticLog(
      compositionFactory ? "state=ready (composition recovered)" : "state=ready",
    );
    await this.#publishRegistration();
    this.#scheduleIdleIfNeeded();
  }

  #accept(socket: Socket): void {
    const transport = new FramedTransport(socket);
    this.#handshakingTransports.add(transport);
    void this.#serveConnection(transport)
      .catch(() => {
        // 清理路径（如 #releaseConnection underflow 断言）的防御性异常不应升级为
        // unhandled rejection；正常错误已在 #serveConnection 内处理。
      })
      .finally(() => {
        this.#handshakingTransports.delete(transport);
      });
  }

  async #serveConnection(transport: FramedTransport): Promise<void> {
    let transportReleased = false;
    let connectionId: string | undefined;
    const releaseTransport = () => {
      if (!connectionId || transportReleased) return;
      transportReleased = true;
      this.#releaseConnection(transport);
    };
    try {
      const frame = decodeClientFrame(await transport.read(this.#handshakeTimeoutMs));
      if (!("kind" in frame) || frame.kind !== "hello") {
        throw new Error("First Runtime Host frame must be a hello");
      }
      const result = await this.#admitHandshake(frame, transport);
      connectionId = result.kind === "accepted" ? result.connectionId : undefined;
      await transport.write(result);
      if (result.kind !== "accepted") {
        transport.destroyAfterFlush();
        return;
      }
      const session = new RuntimeHostConnectionSession({
        transport,
        connection: {
          hostEpoch: this.hostEpoch,
          connectionId: result.connectionId,
          surface: frame.surface,
          clientInstanceId: frame.clientInstanceId,
          principal: "local_os_user",
        },
        resolveHandlers: () => this.#operationHandlers,
        beginOperation: (request) => this.#beginOperation(request),
        onTeardown: releaseTransport,
        operationDeadlineMs: this.#operationDeadlineMs,
      });
      await session.run();
    } catch {
      transport.destroy();
    } finally {
      try {
        if (connectionId) this.#composition?.releaseConnection?.(connectionId);
      } finally {
        releaseTransport();
      }
    }
  }

  async #admitHandshake(
    hello: ClientHello,
    transport: FramedTransport,
  ): Promise<HostHandshakeResult> {
    const admittedState = await this.#readAdmissionState();
    if (!admittedState) {
      return { kind: "draining", hostEpoch: this.hostEpoch };
    }
    const selectedProtocol = negotiateProtocol(
      { min: hello.protocolMin, max: hello.protocolMax },
      HOST_PROTOCOL,
    );
    if (
      selectedProtocol === undefined ||
      hello.compatibilityEpoch !== RUNTIME_HOST_COMPATIBILITY_EPOCH
    ) {
      return {
        kind: "incompatible",
        hostEpoch: this.hostEpoch,
        protocolMin: HOST_PROTOCOL.min,
        protocolMax: HOST_PROTOCOL.max,
        compatibilityEpoch: RUNTIME_HOST_COMPATIBILITY_EPOCH,
        state: admittedState,
        replacement: this.#isTrueIdle() ? "wait_for_idle_exit" : "blocked_by_residency",
      };
    }
    this.#acceptedTransports.add(transport);
    this.#handshakingTransports.delete(transport);
    this.#cancelIdle();
    return {
      kind: "accepted",
      hostEpoch: this.hostEpoch,
      connectionId: randomUUID(),
      selectedProtocol,
      compatibilityEpoch: RUNTIME_HOST_COMPATIBILITY_EPOCH,
      state: admittedState,
    };
  }

  #releaseConnection(transport: FramedTransport): void {
    if (!this.#acceptedTransports.delete(transport)) {
      throw new Error("Runtime Host connection residency underflow");
    }
    this.#settleLifecycleAfterWork();
  }

  async #beginOperation(
    frame: RequestFrame,
  ): Promise<ConnectionOperationLease | HostOperationErrorCode> {
    if (!(await this.#readAdmissionState())) return "host_draining";
    // resolveOperationSpec 覆盖 test-only 动态注册的操作；frame 已通过
    // decodeClientFrame 校验过 operation key，这里缺失即内部不变量被破坏。
    const spec = resolveOperationSpec(frame.operation);
    if (!spec) throw new Error(`Unknown Runtime Host operation: ${frame.operation}`);
    if (spec.availability !== "bootstrap" && this.#state !== "ready") {
      return "host_not_ready";
    }
    this.#activeOperations += 1;
    const command = spec.mode === "command";
    if (command) this.#activeCommandOperations += 1;
    this.#cancelIdle();
    let sealed = false;
    let finished = false;
    const seal = () => {
      if (sealed) return;
      sealed = true;
      if (command) {
        if (this.#activeCommandOperations === 0) {
          throw new Error("Runtime Host command operation residency underflow");
        }
        this.#activeCommandOperations -= 1;
        this.#settleLifecycleAfterWork();
      }
    };
    return {
      acquireResidency: () => {
        if (sealed || finished) throw new Error("Runtime Host operation lease has ended");
        return this.#acquireResidency();
      },
      seal,
      finish: () => {
        if (finished) throw new Error("Runtime Host operation lease already ended");
        finished = true;
        seal();
        this.#finishOperation();
      },
    };
  }

  async #hasLiveOwnerOrDrain(): Promise<boolean> {
    if (this.#isDraining()) return false;
    try {
      await assertInteractiveRootOwner(this.#options.owner);
    } catch {
      this.#appendDiagnosticLog("interactive root owner lost; committing shutdown");
      void this.#commitShutdown().catch(() => undefined);
      return false;
    }
    return !this.#isDraining();
  }

  async #readAdmissionState(): Promise<Exclude<HostLifecycleState, "draining"> | undefined> {
    if (this.#shutdownRequested || this.#isDraining()) return undefined;
    if (!(await this.#hasLiveOwnerOrDrain())) return undefined;
    const state = this.#state;
    return this.#shutdownRequested || state === "draining" ? undefined : state;
  }

  #isDraining(): boolean {
    return this.#state === "draining";
  }

  #finishOperation(): void {
    if (this.#activeOperations === 0) throw new Error("Runtime Host operation residency underflow");
    this.#activeOperations -= 1;
    if (this.#activeOperations === 0) {
      for (const resolve of this.#operationDrainWaiters) resolve();
      this.#operationDrainWaiters.clear();
    }
    this.#settleLifecycleAfterWork();
  }

  #acquireResidency(): RuntimeHostResidency {
    this.#activeResidencies += 1;
    this.#cancelIdle();
    let active = true;
    return {
      release: () => {
        if (!active) return;
        active = false;
        if (this.#activeResidencies === 0) throw new Error("Runtime Host residency underflow");
        this.#activeResidencies -= 1;
        if (this.#activeResidencies === 0) {
          for (const resolve of this.#residencyDrainWaiters) resolve();
          this.#residencyDrainWaiters.clear();
        }
        this.#settleLifecycleAfterWork();
      },
    };
  }

  #retainUntilProcessExit(): void {
    if (this.#retainedUntilProcessExit) return;
    this.#retainedUntilProcessExit = true;
    this.#activeResidencies += 1;
    this.#cancelIdle();
  }

  #createOperationHandlers(domainHandlers: DomainOperationHandlerMap): OperationHandlerMap {
    return composeOperationHandlers(
      {
        "host.status": async () => ({
          ok: true,
          result: this.#statusSnapshot(),
        }),
        "host.diagnostics.query": async () => ({
          ok: true,
          result: {
            ...this.#statusSnapshot(),
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            compatibilityEpoch: RUNTIME_HOST_COMPATIBILITY_EPOCH,
            pid: process.pid,
            processUptimeSeconds: Math.max(0, Math.floor(process.uptime())),
            nodeVersion: process.versions.node,
            platform: process.platform,
            arch: osArch(),
            osRelease: osRelease(),
            logs: [...this.#diagnosticLogs],
          },
        }),
      },
      domainHandlers,
    );
  }

  #statusSnapshot(): HostStatusResult {
    return {
      hostEpoch: this.hostEpoch,
      state: this.#state,
      connections: this.#acceptedTransports.size,
      activeOperations: this.#activeOperations,
      activeResidencies: this.#activeResidencies,
    };
  }

  #appendDiagnosticLog(message: string): void {
    const entry = `${new Date().toISOString()} [${this.hostEpoch.slice(0, 8)}] ${message}`.slice(
      0,
      HOST_DIAGNOSTIC_LOG_MAX_ENTRY_BYTES,
    );
    this.#diagnosticLogs.push(entry);
    if (this.#diagnosticLogs.length > HOST_DIAGNOSTIC_LOG_MAX_ENTRIES) {
      this.#diagnosticLogs.splice(0, this.#diagnosticLogs.length - HOST_DIAGNOSTIC_LOG_MAX_ENTRIES);
    }
  }

  #beginCompositionDrain(): void {
    if (!this.#composition || this.#compositionDrainBegun) return;
    this.#compositionDrainBegun = true;
    this.#composition.beginDrain();
  }

  #waitForOperations(): Promise<void> {
    if (this.#activeOperations === 0) return Promise.resolve();
    return new Promise((resolve) => this.#operationDrainWaiters.add(resolve));
  }

  #waitForResidencies(): Promise<void> {
    if (this.#activeResidencies === 0) return Promise.resolve();
    return new Promise((resolve) => this.#residencyDrainWaiters.add(resolve));
  }

  #scheduleIdleIfNeeded(): void {
    if (this.#shutdownRequested) return;
    if (this.#idleTimer) return;
    this.#armIdleTimer();
  }

  #armIdleTimer(): void {
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (!this.#isTrueIdle()) {
        // 到期时仍非 idle（如有 transport 正在握手）：重装定时器重试。否则一旦
        // 定时器在握手期燃尽，而握手随后失败/超时（此时无其他工作触发重查），
        // host 会失去唯一的 idle 检查点，变成永不退出的僵尸进程（flock 泄漏）。
        this.#armIdleTimer();
        return;
      }
      this.#appendDiagnosticLog("idle grace elapsed with no work; committing shutdown");
      void this.#commitShutdown().catch(() => undefined);
    }, this.#idleGraceMs);
  }

  #isTrueIdle(): boolean {
    return (
      this.#state === "ready" &&
      // 握手中的 transport 也算活动：idle 到期瞬间若有 client 正在握手，不应把
      // candidate 整个拆掉（handshaking 本身已被 handshakeTimeoutMs 限界，不会永久 pin）。
      this.#handshakingTransports.size === 0 &&
      this.#acceptedTransports.size === 0 &&
      this.#activeOperations === 0 &&
      this.#activeResidencies === 0
    );
  }

  #cancelIdle(): void {
    if (!this.#idleTimer) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #settleLifecycleAfterWork(): void {
    if (this.#shutdownRequested) {
      this.#commitRequestedShutdownIfQuiescent();
      return;
    }
    this.#scheduleIdleIfNeeded();
  }

  #commitRequestedShutdownIfQuiescent(): void {
    if (this.#activeCommandOperations !== 0) return;
    void this.#commitShutdown().catch(() => undefined);
  }

  #commitShutdown(): Promise<void> {
    if (this.#terminationRequired) return this.closed;
    if (!this.#shutdownTask) {
      if (!this.#shutdownRequested) {
        this.#shutdownRequested = true;
        this.#armShutdownDeadline();
        this.#beginCompositionDrain();
      }
      this.#state = "draining";
      this.#appendDiagnosticLog("state=draining");
      this.#cancelIdle();
      this.#shutdownTask = this.#closeResources();
      void this.#shutdownTask.then(
        () => {
          this.#clearShutdownDeadline();
          if (!this.#terminationRequired) this.#resolveClosed();
        },
        (error: unknown) => {
          this.#clearShutdownDeadline();
          if (!this.#terminationRequired) this.#rejectClosed(error);
        },
      );
    }
    return this.closed;
  }

  #armShutdownDeadline(): void {
    if (this.#shutdownDeadlineTimer || this.#terminationRequired) return;
    this.#shutdownDeadlineTimer = setTimeout(() => {
      this.#shutdownDeadlineTimer = undefined;
      this.#appendDiagnosticLog(
        `shutdown deadline (${this.#shutdownGraceMs}ms) exceeded; termination required`,
      );
      const error = new RuntimeHostProcessTerminationRequiredError(this.#shutdownGraceMs);
      this.#terminationRequired = error;
      this.#rejectClosed(error);
    }, this.#shutdownGraceMs);
  }

  #clearShutdownDeadline(): void {
    if (!this.#shutdownDeadlineTimer) return;
    clearTimeout(this.#shutdownDeadlineTimer);
    this.#shutdownDeadlineTimer = undefined;
  }

  #assertShutdownCanContinue(): void {
    if (this.#terminationRequired) throw this.#terminationRequired;
  }

  async #closeResources(): Promise<void> {
    const errors: unknown[] = [];
    // Stop new admissions before any asynchronous shutdown bookkeeping. The
    // shutdown deadline may expire while publishing the draining registration;
    // leaving the listener open in that case strands an unreachable, ref'ed
    // server until the process is forcibly terminated.
    const serverClosed = closeServer(this.#server).catch((error: unknown) => errors.push(error));
    await this.#publishRegistration().catch((error: unknown) => errors.push(error));
    this.#assertShutdownCanContinue();
    const accepted = [...this.#acceptedTransports];
    const handshaking = [...this.#handshakingTransports];
    const operationDrain = this.#waitForOperations();
    const [operationsDrained] = await Promise.all([
      waitForBoundedCompletion(operationDrain, SHUTDOWN_OPERATION_GRACE_MS),
      waitForTransportClose(handshaking, SHUTDOWN_HANDSHAKE_GRACE_MS),
    ]);
    this.#assertShutdownCanContinue();
    if (!operationsDrained) {
      for (const transport of accepted) transport.destroy();
    }
    for (const transport of handshaking) transport.destroy();
    await operationDrain;
    this.#assertShutdownCanContinue();
    await this.#compositionStartup;
    this.#assertShutdownCanContinue();
    await this.#composition?.close().catch((error: unknown) => errors.push(error));
    this.#assertShutdownCanContinue();
    await this.#waitForResidencies();
    this.#assertShutdownCanContinue();
    // Operations may have finished immediately after enqueueing their final
    // response. Preserve those bytes while closing accepted connections; a
    // hard destroy here can make the peer observe read_eof before the response.
    for (const transport of accepted) transport.destroyAfterFlush();
    await serverClosed;
    this.#assertShutdownCanContinue();
    await this.#endpoint?.cleanup().catch((error: unknown) => errors.push(error));
    this.#assertShutdownCanContinue();
    await removeHostRegistration(this.#options.owner.controlDirectory, this.hostEpoch).catch(
      (error: unknown) => errors.push(error),
    );
    this.#assertShutdownCanContinue();
    await this.#options.owner.close().catch((error: unknown) => errors.push(error));
    this.#assertShutdownCanContinue();
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        "Runtime Host shutdown did not cleanly close every resource",
      );
    }
  }

  async #abortStartup(): Promise<void> {
    this.#state = "draining";
    for (const transport of this.#handshakingTransports) transport.destroy();
    for (const transport of this.#acceptedTransports) transport.destroy();
    await closeServer(this.#server).catch(() => undefined);
    await this.#endpoint?.cleanup().catch(() => undefined);
    await removeHostRegistration(this.#options.owner.controlDirectory, this.hostEpoch).catch(
      () => undefined,
    );
    await this.#options.owner.close();
    this.#resolveClosed();
  }

  #publishRegistration(): Promise<void> {
    const registration: HostRegistration = {
      kind: RUNTIME_HOST_REGISTRATION_KIND,
      schemaVersion: RUNTIME_HOST_REGISTRATION_SCHEMA_VERSION,
      rootId: this.#options.owner.capability.rootId,
      hostEpoch: this.hostEpoch,
      endpoint: this.endpoint,
      protocolMin: HOST_PROTOCOL.min,
      protocolMax: HOST_PROTOCOL.max,
      compatibilityEpoch: RUNTIME_HOST_COMPATIBILITY_EPOCH,
      state: this.#state,
      pid: process.pid,
      createdAt: this.#createdAt,
    };
    return writeHostRegistration(this.#options.owner.controlDirectory, registration);
  }
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function waitForTransportClose(
  transports: readonly FramedTransport[],
  timeoutMs: number,
): Promise<void> {
  if (transports.length === 0) return;
  await waitForBoundedCompletion(
    Promise.all(transports.map((transport) => transport.closed)),
    timeoutMs,
  );
}

async function waitForBoundedCompletion(
  task: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function assertDuration(value: number, label: string, minimum: 0 | 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > 120_000) {
    throw new RangeError(`${label} must be an integer between ${minimum} and 120000`);
  }
}
