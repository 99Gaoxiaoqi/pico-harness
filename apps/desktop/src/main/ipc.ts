import { registerCommandIpc } from "./command-ipc.js";
import { isRecord } from "@pico/core/json";
import { errorMessage } from "@pico/core/errors";
import { mainLogger } from "./logging.js";
import { isAbsolute } from "node:path";
import { registerArtifactIpcHandlers } from "./artifact-ipc.js";
import {
  dialog,
  type IpcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import {
  parseRuntimeResult,
  parseStrictRuntimeParams,
  RUNTIME_ERROR_CODES,
  RuntimeNotificationBuffer,
  RuntimeProtocolError,
  type RuntimeMethod,
  type RuntimeNotification,
} from "@pico/protocol";
import type { PlatformServices } from "../platform/index.js";
import {
  DESKTOP_IPC_CHANNELS,
  DESKTOP_RUNTIME_METHODS,
  type DesktopError,
  type DesktopResult,
  type DesktopRuntimeMethod,
} from "../preload/contract.js";
import { RuntimeClientError, type RuntimeClientAdapter } from "./runtime-client-adapter.js";
import type { EmbeddedBrowserAuthority } from "./browser-manager.js";
import { isDesktopRuntimeInvocationAllowed } from "./daemon-controller.js";
import { createDesktopWorkspaceStorageRecovery } from "./workspace-storage-recovery.js";
import { installTerminalKeyboardShortcuts } from "./terminal-keyboard.js";

interface LifecycleControls {
  getBackgroundMode(): boolean;
  setBackgroundMode(enabled: boolean): Promise<void>;
  requestQuit(): void;
  isQuitting(): boolean;
}

interface RuntimeSubscription {
  readonly ownerId: number;
  readonly dispose: () => void;
}

const allowedMethods = new Set<RuntimeMethod>(DESKTOP_RUNTIME_METHODS);

export function registerDesktopIpcHandlers(options: {
  readonly ipcMain: IpcMain;
  readonly getTrustedWebContents: () => WebContents | undefined;
  readonly runtime: RuntimeClientAdapter;
  readonly platform: PlatformServices;
  readonly lifecycle: LifecycleControls;
  readonly browser: EmbeddedBrowserAuthority;
  readonly submitTerminalCreate: <Result>(
    send: () => Promise<Result>,
  ) => Promise<Result> | undefined;
}): () => void {
  const { ipcMain, runtime, platform, lifecycle, browser } = options;
  const subscriptions = new Map<string, RuntimeSubscription>();
  const sessionFrames = runtime.subscribeSessionFrames(
    (frame) => {
      const contents = options.getTrustedWebContents();
      if (!contents || contents.isDestroyed()) return;
      contents.send(DESKTOP_IPC_CHANNELS.sessionFrame, frame);
    },
    () => {
      const contents = options.getTrustedWebContents();
      if (!contents || contents.isDestroyed()) return;
      contents.send(DESKTOP_IPC_CHANNELS.sessionDisconnected);
    },
  );
  const terminalFrames = runtime.subscribeTerminalFrames?.(
    (frame) => {
      const contents = options.getTrustedWebContents();
      if (!contents || contents.isDestroyed()) return;
      contents.send(DESKTOP_IPC_CHANNELS.terminalFrame, frame);
    },
    () => {
      const contents = options.getTrustedWebContents();
      if (!contents || contents.isDestroyed()) return;
      contents.send(DESKTOP_IPC_CHANNELS.terminalDisconnected);
    },
  );

  const trusted = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.sender === options.getTrustedWebContents() && !event.sender.isDestroyed();
  const keyboardOwners = new Map<
    WebContents,
    ReturnType<typeof installTerminalKeyboardShortcuts>
  >();
  ipcMain.on(DESKTOP_IPC_CHANNELS.terminalKeyboardFocus, (event, focused: unknown) => {
    if (!trusted(event) || typeof focused !== "boolean") return;
    let owner = keyboardOwners.get(event.sender);
    if (!owner) {
      owner = installTerminalKeyboardShortcuts(event.sender);
      keyboardOwners.set(event.sender, owner);
    }
    owner.setFocused(focused);
  });
  ipcMain.on(DESKTOP_IPC_CHANNELS.terminalClipboard, (event, action: unknown) => {
    if (!trusted(event) || (action !== "copy" && action !== "paste")) return;
    keyboardOwners.get(event.sender)?.clipboard(action);
  });
  const disposeArtifacts = registerArtifactIpcHandlers({ ipcMain, runtime, trusted });
  const disposeCommands = registerCommandIpc({
    ipcMain,
    runtime,
    trusted,
    isQuitting: () => lifecycle.isQuitting(),
  });

  const ensureWorkspaceStorage = createDesktopWorkspaceStorageRecovery({
    runtime,
    confirmRepair: async (workspacePath, storagePath) => {
      const contents = options.getTrustedWebContents();
      if (!contents || contents.isDestroyed() || lifecycle.isQuitting()) return false;
      const { response } = await dialog.showMessageBox({
        type: "warning",
        title: "Pico 工作区需要修复",
        message: "这个工作区的存储位置需要重新确认",
        detail: `系统中的磁盘标识可能发生了变化。仅当这是本机原来的 Pico 工作区，而不是复制出的工作区时，才选择修复。\n\n修复会更新存储绑定，保留原有会话和数据。\n\n项目：${workspacePath}\n存储：${storagePath}`,
        buttons: ["修复工作区", "暂不修复"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      return (
        response === 0 &&
        !contents.isDestroyed() &&
        contents === options.getTrustedWebContents() &&
        !lifecycle.isQuitting()
      );
    },
  });

  const closeCommittedBrowserSession = async (sessionId: string): Promise<void> => {
    await browser.close(sessionId).catch((error: unknown) => {
      mainLogger.error(
        { err: errorMessage(error) },
        "Pico committed Session browser cleanup failed",
      );
    });
  };

  ipcMain.handle(DESKTOP_IPC_CHANNELS.runtimeInvoke, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    let dispatched = false;
    try {
      const envelope = readInvocation(value);
      if (!terminalFrames && ["terminal.create", "terminal.attach"].includes(envelope.method)) {
        throw new RuntimeClientError(
          "TERMINAL_STREAM_UNAVAILABLE",
          "当前桌面运行时不支持终端推送，请更新 Pico 后重新打开终端。",
          false,
        );
      }
      if (!isDesktopRuntimeInvocationAllowed(envelope.method, lifecycle.isQuitting())) {
        throw new RuntimeClientError(
          "RUNTIME_CLIENT_CLOSED",
          "Terminal 正在清理或 Desktop 正在退出，已拒绝创建新实例",
          false,
        );
      }
      const params = parseStrictRuntimeParams(envelope.method, envelope.params);
      const repairSupported =
        envelope.method === "workspace.status" || envelope.method === "workspace.register"
          ? await ensureWorkspaceStorage(
              (params as { readonly workspacePath: string }).workspacePath,
            )
          : true;
      if (envelope.method === "browser.agent.lease") {
        const lease = params as {
          readonly sessionId: string;
          readonly visible: boolean;
          readonly generation: number;
        };
        if (lease.visible && !browser.isVisibleGeneration(lease.sessionId, lease.generation)) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "浏览器面板代际已失效或当前不可见",
          );
        }
      }
      dispatched = true;
      const request =
        envelope.method === "terminal.create"
          ? options.submitTerminalCreate(() => runtime.request(envelope.method, params))
          : runtime.request(envelope.method, params);
      if (!request) {
        dispatched = false;
        throw new RuntimeClientError(
          "RUNTIME_CLIENT_CLOSED",
          "Terminal 正在清理或 Desktop 正在退出，已拒绝创建新实例",
          false,
        );
      }
      const response = await request.catch((error: unknown) => {
        if (
          !repairSupported &&
          error instanceof Error &&
          error.message.includes("requires explicit adoption")
        ) {
          throw new Error(
            "工作区需要修复，但当前常驻后台版本尚不支持。请结束任务并重启 Pico 后台后重试。",
          );
        }
        throw error;
      });
      const result = parseRuntimeResult(envelope.method, response);
      if (
        envelope.method === "session.delete" ||
        envelope.method === "session.archive" ||
        envelope.method === "sideChat.close"
      ) {
        const rawParams: unknown = params;
        const sessionId = isRecord(rawParams) ? rawParams["sessionId"] : undefined;
        if (isNonEmptyString(sessionId)) await closeCommittedBrowserSession(sessionId);
        const rawResult: unknown = result;
        if (envelope.method === "session.delete" && isRecord(rawResult)) {
          const closedSessionIds = rawResult["closedSessionIds"];
          if (Array.isArray(closedSessionIds)) {
            for (const closedSessionId of closedSessionIds) {
              if (isNonEmptyString(closedSessionId) && closedSessionId !== sessionId) {
                await closeCommittedBrowserSession(closedSessionId);
              }
            }
          }
        }
      }
      return success(result);
    } catch (error) {
      return failure(error, dispatched ? "unknown" : "not_executed");
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.runtimeSubscribe, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    let subscription: Awaited<ReturnType<RuntimeClientAdapter["subscribe"]>> | undefined;
    let managedSubscription: RuntimeSubscription | undefined;
    let ready = false;
    let disposed = false;
    const pendingNotifications = new RuntimeNotificationBuffer();
    let pendingOverflow = false;
    let subscriptionId: string | undefined;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      pendingNotifications.clear();
      event.sender.removeListener("destroyed", dispose);
      subscription?.dispose();
      if (subscriptionId && subscriptions.get(subscriptionId) === managedSubscription) {
        subscriptions.delete(subscriptionId);
      }
    };
    event.sender.once("destroyed", dispose);

    try {
      const envelope = readSubscription(value);
      subscriptionId = envelope.subscriptionId;
      const params = parseStrictRuntimeParams("events.subscribe", envelope.params);
      subscriptions.get(envelope.subscriptionId)?.dispose();
      const sendNotification = (notification: RuntimeNotification) => {
        if (disposed || event.sender.isDestroyed()) return;
        event.sender.send(DESKTOP_IPC_CHANNELS.runtimeEvent, {
          subscriptionId: envelope.subscriptionId,
          event: notification,
        });
      };
      subscription = await runtime.subscribe(params, (notification) => {
        if (disposed || event.sender.isDestroyed()) return;
        if (!ready) pendingOverflow ||= !pendingNotifications.push(notification);
        else sendNotification(notification);
      });
      if (disposed || event.sender.isDestroyed()) {
        subscription.dispose();
        throw new RuntimeClientError(
          "RUNTIME_CLIENT_CLOSED",
          "Desktop Renderer 已关闭，Runtime 事件订阅已取消",
          true,
        );
      }
      if (pendingOverflow) {
        throw new RuntimeClientError(
          "RUNTIME_PENDING_OVERFLOW",
          "Desktop Runtime 订阅建立期间 durable 事件超过缓冲预算，请重新加载会话",
          true,
        );
      }
      const replay = parseRuntimeResult("events.subscribe", subscription.replay);
      managedSubscription = {
        ownerId: event.sender.id,
        dispose,
      };
      subscriptions.set(envelope.subscriptionId, managedSubscription);
      ready = true;
      for (const notification of pendingNotifications.drain()) sendNotification(notification);
      return success(replay);
    } catch (error) {
      dispose();
      return failure(error);
    }
  });

  ipcMain.on(DESKTOP_IPC_CHANNELS.runtimeUnsubscribe, (event, value: unknown) => {
    if (!trusted(event)) return;
    const subscriptionId = readSubscriptionId(value);
    if (!subscriptionId) return;
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription || subscription.ownerId !== event.sender.id) return;
    subscription.dispose();
    subscriptions.delete(subscriptionId);
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.browserSetActiveSession, (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    if (value !== null && !isNonEmptyString(value)) return invalidBrowserRequest();
    browser.setActiveSession(value);
    return success(undefined);
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.browserAcquireViewport, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    if (!isNonEmptyString(value)) return invalidBrowserRequest();
    try {
      return success(await browser.acquireViewport(value));
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.browserSetViewport, (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    const input = readBrowserViewport(value);
    if (!input) return invalidBrowserRequest();
    try {
      return success(browser.setViewport(input.sessionId, input.rect, input.generation));
    } catch (error) {
      return failure(error);
    }
  });

  const browserSessionHandler = <T>(
    channel: string,
    operation: (sessionId: string) => T | Promise<T>,
  ): void => {
    ipcMain.handle(channel, async (event, value: unknown) => {
      if (!trusted(event)) return unauthorized();
      if (!isNonEmptyString(value)) return invalidBrowserRequest();
      try {
        return success(await operation(value));
      } catch (error) {
        return failure(error);
      }
    });
  };
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserBack, (sessionId) =>
    browser.withUserAction(sessionId, () => browser.back(sessionId)),
  );
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserForward, (sessionId) =>
    browser.withUserAction(sessionId, () => browser.forward(sessionId)),
  );
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserReload, (sessionId) =>
    browser.withUserAction(sessionId, () => browser.reload(sessionId)),
  );
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserStop, (sessionId) => browser.stop(sessionId));
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserGetState, (sessionId) =>
    browser.getState(sessionId),
  );
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserClearPage, (sessionId) =>
    browser.clearPage(sessionId),
  );
  browserSessionHandler(DESKTOP_IPC_CHANNELS.browserClose, (sessionId) => browser.close(sessionId));

  ipcMain.handle(
    DESKTOP_IPC_CHANNELS.browserNavigate,
    async (event, sessionId: unknown, address: unknown) => {
      if (!trusted(event)) return unauthorized();
      if (!isNonEmptyString(sessionId) || typeof address !== "string") {
        return invalidBrowserRequest();
      }
      try {
        return success(
          await browser.withUserAction(sessionId, () => browser.navigate(sessionId, address)),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  ipcMain.handle(DESKTOP_IPC_CHANNELS.browserClearData, async (event) => {
    if (!trusted(event)) return unauthorized();
    try {
      await browser.clearData();
      return success(undefined);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(
    DESKTOP_IPC_CHANNELS.browserClick,
    async (event, sessionId: unknown, selector: unknown) => {
      if (!trusted(event)) return unauthorized();
      if (!isNonEmptyString(sessionId) || !isBoundedString(selector, 2_048, false)) {
        return invalidBrowserRequest();
      }
      try {
        return success(
          await browser.withUserAction(sessionId, () => browser.click(sessionId, selector)),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  ipcMain.handle(
    DESKTOP_IPC_CHANNELS.browserType,
    async (event, sessionId: unknown, selector: unknown, text: unknown, clear: unknown) => {
      if (!trusted(event)) return unauthorized();
      if (
        !isNonEmptyString(sessionId) ||
        !isBoundedString(selector, 2_048, false) ||
        !isBoundedString(text, 32_000, true) ||
        typeof clear !== "boolean"
      ) {
        return invalidBrowserRequest();
      }
      try {
        return success(
          await browser.withUserAction(sessionId, () =>
            browser.type(sessionId, selector, text, clear),
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  ipcMain.handle(DESKTOP_IPC_CHANNELS.browserAgentExecute, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    if (!isRecord(value) || !isNonEmptyString(value["sessionId"]) || !isRecord(value["input"])) {
      return invalidBrowserRequest();
    }
    const sessionId = value["sessionId"];
    const action = value["action"];
    const input = value["input"];
    try {
      if (action === "get_state") {
        const state = browser.getState(sessionId);
        if (!state?.visible) throw new Error("浏览器面板当前不可见");
        return success({ state });
      }
      const origin = value["expectedOrigin"];
      if (!isNonEmptyString(origin)) return invalidBrowserRequest();
      if (action === "navigate") {
        const url = input["url"];
        if (!isBoundedString(url, 8_192, false)) return invalidBrowserRequest();
        const token = browser.guardAgentOrigin(sessionId, origin, url);
        return success({ state: await browser.navigate(sessionId, url, token) });
      }
      const token = browser.guardAgentOrigin(sessionId, origin);
      if (action === "back") return success({ state: browser.back(sessionId) });
      if (action === "forward") return success({ state: browser.forward(sessionId) });
      if (action === "reload") return success({ state: browser.reload(sessionId) });
      const nth = input["nth"];
      if (nth !== undefined && (!Number.isSafeInteger(nth) || (nth as number) < 0)) {
        return invalidBrowserRequest();
      }
      if (action === "click") {
        const selector = input["selector"];
        if (!isBoundedString(selector, 2_048, false)) return invalidBrowserRequest();
        return success(await browser.click(sessionId, selector, token, nth as number | undefined));
      }
      if (action === "type") {
        const selector = input["selector"];
        const text = input["text"];
        const clear = input["clear"];
        if (
          !isBoundedString(selector, 2_048, false) ||
          !isBoundedString(text, 32_000, true) ||
          typeof clear !== "boolean"
        )
          return invalidBrowserRequest();
        return success(
          await browser.type(sessionId, selector, text, clear, token, nth as number | undefined),
        );
      }
      return invalidBrowserRequest();
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.chooseWorkspace, async (event) => {
    if (!trusted(event)) return unauthorized();
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      title: "选择 Pico 工作区",
    });
    return success(result.canceled ? undefined : result.filePaths[0]);
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.showNotification, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    try {
      const notification = readNotification(value);
      await platform.showNotification(notification);
      return success(undefined);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.openDirectory, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    try {
      if (typeof value !== "string" || !isAbsolute(value)) {
        throw invalidArgument("目录必须是绝对路径");
      }
      await platform.openDirectory(value);
      return success(undefined);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getLaunchAtLogin, (event) => {
    if (!trusted(event)) return unauthorized();
    try {
      return success(platform.getLaunchAtLogin());
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.setLaunchAtLogin, (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    try {
      if (typeof value !== "boolean") throw invalidArgument("开机启动参数无效");
      platform.setLaunchAtLogin(value);
      return success(undefined);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getBackgroundMode, (event) => {
    if (!trusted(event)) return unauthorized();
    return success(lifecycle.getBackgroundMode());
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.setBackgroundMode, async (event, value: unknown) => {
    if (!trusted(event)) return unauthorized();
    if (typeof value !== "boolean") return failure(invalidArgument("后台模式参数无效"));
    try {
      await lifecycle.setBackgroundMode(value);
      return success(undefined);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(DESKTOP_IPC_CHANNELS.quit, (event) => {
    if (!trusted(event)) return unauthorized();
    lifecycle.requestQuit();
    return success(undefined);
  });

  return () => {
    disposeCommands();
    disposeArtifacts();
    sessionFrames.dispose();
    terminalFrames?.dispose();
    for (const owner of keyboardOwners.values()) owner.dispose();
    keyboardOwners.clear();
    for (const subscription of subscriptions.values()) subscription.dispose();
    subscriptions.clear();
    for (const channel of Object.values(DESKTOP_IPC_CHANNELS)) {
      ipcMain.removeHandler(channel);
    }
    ipcMain.removeAllListeners(DESKTOP_IPC_CHANNELS.runtimeUnsubscribe);
    ipcMain.removeAllListeners(DESKTOP_IPC_CHANNELS.terminalKeyboardFocus);
    ipcMain.removeAllListeners(DESKTOP_IPC_CHANNELS.terminalClipboard);
  };
}

function readBrowserViewport(value: unknown):
  | {
      readonly sessionId: string;
      readonly rect: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      } | null;
      readonly generation: number;
    }
  | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["sessionId", "rect", "generation"])) {
    return undefined;
  }
  if (
    !isNonEmptyString(value.sessionId) ||
    !Number.isSafeInteger(value.generation) ||
    (value.generation as number) <= 0
  ) {
    return undefined;
  }
  if (value.rect === null) {
    return { sessionId: value.sessionId, rect: null, generation: value.generation as number };
  }
  if (!isRecord(value.rect) || !hasExactKeys(value.rect, ["x", "y", "width", "height"])) {
    return undefined;
  }
  const values = [value.rect.x, value.rect.y, value.rect.width, value.rect.height];
  if (!values.every((candidate) => typeof candidate === "number" && Number.isFinite(candidate))) {
    return undefined;
  }
  return {
    sessionId: value.sessionId,
    generation: value.generation as number,
    rect: {
      x: value.rect.x as number,
      y: value.rect.y as number,
      width: value.rect.width as number,
      height: value.rect.height as number,
    },
  };
}

function invalidBrowserRequest(): DesktopResult<never> {
  return failure(invalidArgument("浏览器操作参数无效"));
}

function isBoundedString(value: unknown, maxLength: number, allowEmpty: boolean): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    (allowEmpty || value.trim().length > 0)
  );
}

function readInvocation(value: unknown): {
  readonly method: DesktopRuntimeMethod;
  readonly params: unknown;
} {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["method", "params"]) ||
    !isDesktopRuntimeMethod(value.method)
  ) {
    throw invalidArgument("桌面端 Runtime 调用无效");
  }
  return { method: value.method, params: value.params };
}

function readSubscription(value: unknown): {
  readonly subscriptionId: string;
  readonly params: unknown;
} {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["subscriptionId", "params"]) ||
    !isValidSubscriptionId(value.subscriptionId)
  ) {
    throw invalidArgument("事件订阅参数无效");
  }
  return { subscriptionId: value.subscriptionId, params: value.params };
}

function readSubscriptionId(value: unknown): string | undefined {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["subscriptionId"]) ||
    !isValidSubscriptionId(value.subscriptionId)
  )
    return undefined;
  return value.subscriptionId;
}

function isValidSubscriptionId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/iu.test(value);
}

function readNotification(value: unknown): { readonly title: string; readonly body: string } {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["title", "body"]) ||
    typeof value.title !== "string" ||
    value.title.length === 0 ||
    value.title.length > 120 ||
    typeof value.body !== "string" ||
    value.body.length > 1_000
  ) {
    throw invalidArgument("系统通知参数无效");
  }
  return { title: value.title, body: value.body };
}

function isDesktopRuntimeMethod(value: unknown): value is DesktopRuntimeMethod {
  return typeof value === "string" && allowedMethods.has(value as RuntimeMethod);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function success<T>(value: T): DesktopResult<T> {
  return { ok: true, value };
}

function unauthorized(): DesktopResult<never> {
  return {
    ok: false,
    error: {
      code: "UNAUTHORIZED_RENDERER",
      message: "已拒绝非受信任页面调用",
      retryable: false,
      outcome: "not_executed",
    },
  };
}

function failure(
  error: unknown,
  outcome: DesktopError["outcome"] = "unknown",
): DesktopResult<never> {
  const desktopError = { ...toDesktopError(error), outcome };
  return { ok: false, error: desktopError };
}

function toDesktopError(error: unknown): DesktopError {
  if (error instanceof RuntimeClientError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.code === "RUNTIME_REQUEST_TIMEOUT" ? false : error.retryable,
    };
  }
  if (error instanceof RuntimeProtocolError) {
    return { code: error.code, message: error.message, retryable: false };
  }
  if (error instanceof DesktopIpcError) {
    return { code: error.code, message: error.message, retryable: false };
  }
  return {
    code: "DESKTOP_INTERNAL_ERROR",
    message: error instanceof Error ? error.message : "桌面端发生未知错误",
    retryable: false,
  };
}

class DesktopIpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopIpcError";
  }
}

function invalidArgument(message: string): DesktopIpcError {
  return new DesktopIpcError("INVALID_ARGUMENT", message);
}
