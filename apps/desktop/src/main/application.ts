import { createDesktopRemoteManagement } from "./remote-management.js";
import { registerRemoteManagementIpc } from "./remote-management-ipc.js";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseRuntimeResult } from "@pico/protocol";
import { DESKTOP_IPC_CHANNELS } from "../preload/contract.js";
import { createPlatformServices } from "../platform/index.js";
import { registerDesktopIpcHandlers } from "./ipc.js";
import { DesktopLifecycleController } from "./lifecycle.js";
import { DesktopPreferencesStore } from "./preferences.js";
import { LocalDaemonRuntimeClientAdapter, RuntimeClientError } from "./runtime-client-adapter.js";
import { startRuntimeSupervisor, type RuntimeSupervisorEvent } from "./runtime-supervisor.js";
import { createDesktopWindow } from "./window.js";
import { configureAutoUpdates } from "./updater.js";
import { installApplicationMenu } from "./menu.js";
import { sleepForRetry } from "@pico/runtime/provider-retry";
import { scheduleDeadline } from "@pico/core/async";
import { errorMessage } from "@pico/core/errors";
import { mainLogger } from "./logging.js";
import { createEmbeddedBrowserAuthority } from "./browser-manager.js";
import { seedBuiltinBrowserSkill } from "./builtin-skills.js";
import { ComputerUseExecutor } from "./computer-use-executor.js";
import { DesktopMcpExecutor } from "./desktop-mcp-executor.js";
import { UserMcpConfigStore } from "@pico/pico-host/user-mcp-config-store";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import { createSandboxPolicy } from "@pico/pico-host/process-sandbox";
import {
  revokeDesktopClientToken,
  rotateDesktopClientToken,
} from "@pico/pico-host/desktop-client-token";
import { ensureDesktopRuntimeStorageRoot } from "./runtime-storage-recovery.js";
import {
  cleanupDesktopWorkbarResources,
  createDesktopTerminalCleanupFence,
  DesktopTerminalGenerationController,
} from "./daemon-controller.js";
import { resolveCanonicalPicoHome } from "@pico/storage/pico-paths";

let mainWindow: BrowserWindow | undefined;
let disposeIpc: (() => void) | undefined;
let disposeUpdater: (() => void) | undefined;
let disposeRemoteManagement: (() => void) | undefined;
const remoteManagement = createDesktopRemoteManagement(app.getPath("userData"));
const terminalGeneration = new DesktopTerminalGenerationController();
// 3-B-3 硬切后默认构造走 kernel 承载：首次请求（下方 runtime.ping）经
// connectOrSpawn 自动拉起 detached 常驻 daemon candidate（自持 residency，
// 不随本 app 退出；cron 调度依赖其常驻）。Electron 主进程只做瘦客户端。
const runtime = new LocalDaemonRuntimeClientAdapter({
  surface: "desktop",
  // The daemon is a separate Vite target beside main.cjs. Supplying its concrete
  // artifact keeps both development and packaged startup independent from
  // import.meta.url rewriting inside the shared client bundle.
  candidateEntrypoint: join(__dirname, "daemon.cjs"),
});
const lifecycle = new DesktopLifecycleController(
  () => mainWindow,
  new DesktopPreferencesStore(app.getPath("userData")),
);
const browser = createEmbeddedBrowserAuthority({
  getWindow: () => mainWindow,
  userDataPath: app.getPath("userData"),
  onRevoke: async (sessionId, generation) => {
    await runtime.request("browser.agent.lease", { sessionId, visible: false, generation });
  },
  onState: (state) => {
    const contents = mainWindow?.webContents;
    if (!contents || contents.isDestroyed()) return;
    contents.send(DESKTOP_IPC_CHANNELS.browserState, state);
  },
});
const requestDesktopShutdown = (exitCode?: number): void => {
  if (exitCode !== undefined) process.exitCode = exitCode;
  lifecycle.markQuitting();
  app.quit();
};
const stopOwnedDesktopTerminals = async (): Promise<void> => {
  await runtime.request("terminal.stopOwned", {});
};
const cleanupDesktopTerminalGeneration = async (): Promise<void> => {
  await cleanupDesktopWorkbarResources({
    cleanupTerminals: () => terminalGeneration.cleanup(stopOwnedDesktopTerminals),
    disposeBrowser: () => browser.dispose(),
    onBrowserError: (error) =>
      mainLogger.error({ err: errorMessage(error) }, "Pico desktop browser cleanup failed"),
  });
};
const openDesktopTerminalGeneration = (): Promise<void> =>
  terminalGeneration.open(async () => {
    await runtime.request("terminal.resume", {});
  });
const terminalCleanupFence = createDesktopTerminalCleanupFence(
  { stopAll: cleanupDesktopTerminalGeneration },
  () => app.quit(),
  (error) => mainLogger.error({ err: errorMessage(error) }, "Pico desktop terminal cleanup failed"),
);

// Runtime 连接监督（3-C 自动恢复）：daemon 中途死亡时 subscription 重连只在
// 主进程进行，渲染进程无感知，会停在"看似就绪但所有操作都失败"的界面。监督器
// 周期 ping（自带 5s 假死超时），连续失败达阈值广播 runtimeUnavailable（渲染层
// 降级到恢复屏）；降级后探活重新成功广播 runtimeRecovered（渲染层自动
// re-bootstrap，消除 fail-stuck）。不自动重启 daemon——kernel 承载下幂等 ping
// 的重试窗口本身就会尝试重生，重启循环只会掩盖配置错误。
let stopRuntimeProbe: (() => void) | undefined;
let stopClientCapabilityPoller: (() => void) | undefined;
let clientCapabilityToken: string | undefined;
const computerUseExecutor = new ComputerUseExecutor();

function startClientCapabilityPoller(clientToken: string): () => void {
  const clientId = randomUUID();
  const picoHome = resolveCanonicalPicoHome();
  const trustedWorkspaces = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  const activeMcpTools = new Map<string, string>();
  const desktopMcpExecutor = new DesktopMcpExecutor({
    userConfigStore: new UserMcpConfigStore({ picoHome }),
    isTrustedWorkspace: (workspacePath) => trustedWorkspaces.isTrusted(workspacePath),
    createSandboxPolicy: ({ workspacePath, server }) => {
      const scope = createHash("sha256")
        .update(`${workspacePath}\0${server}`)
        .digest("hex")
        .slice(0, 24);
      return createSandboxPolicy({
        profile: "read-only",
        workspaceRoots: [workspacePath],
        scratchRoot: join(picoHome, "sandboxes", "desktop-mcp", scope),
        config: { network: "deny" },
      });
    },
    authorize: async (request) => {
      const tool = activeMcpTools.get(request.commandId);
      if (!tool || (request.tool && request.tool !== tool)) return false;
      const { allowed } = parseRuntimeResult(
        "client.capability.authorize",
        await runtime.request("client.capability.authorize", {
          clientId,
          clientToken,
          commandId: request.commandId,
          sessionId: request.sessionId,
          authorityEpoch: request.authorityEpoch,
          server: request.server,
          tool,
          phase: request.phase,
        }),
      );
      return allowed;
    },
  });
  let stopped = false;
  const run = async (): Promise<void> => {
    while (!stopped) {
      try {
        const { command } = parseRuntimeResult(
          "client.capability.next",
          await runtime.request("client.capability.next", { clientId, clientToken, waitMs: 1_000 }),
        );
        if (!command || stopped) continue;
        let outcome:
          | {
              readonly ok: true;
              readonly result: Awaited<ReturnType<ComputerUseExecutor["execute"]>>;
            }
          | { readonly ok: false; readonly error: string };
        try {
          if (!mainWindow || mainWindow.isDestroyed()) {
            throw new Error("Desktop 客户端窗口已关闭，能力操作被拒绝");
          }
          if (command.action === "desktop_mcp.call") {
            const { workspacePath, authorityEpoch, server, tool, args, toolCallId } = command.input;
            if (
              typeof workspacePath !== "string" ||
              typeof authorityEpoch !== "string" ||
              typeof server !== "string" ||
              typeof tool !== "string" ||
              !args ||
              typeof args !== "object" ||
              Array.isArray(args)
            ) {
              throw new Error("Desktop MCP 命令参数无效");
            }
            activeMcpTools.set(command.commandId, tool);
            const controller = new AbortController();
            const deadline = scheduleDeadline(
              () => controller.abort(new Error("Desktop MCP 命令已超时")),
              Math.max(0, command.expiresAt - Date.now()),
            );
            try {
              outcome = {
                ok: true,
                result: (await desktopMcpExecutor.call({
                  commandId: command.commandId,
                  sessionId: command.sessionId,
                  authorityEpoch,
                  workspacePath,
                  server,
                  tool,
                  args: args as Record<string, unknown>,
                  signal: controller.signal,
                  ...(typeof toolCallId === "string" ? { toolCallId } : {}),
                })) as unknown as Awaited<ReturnType<ComputerUseExecutor["execute"]>>,
              };
            } finally {
              deadline.cancel();
              activeMcpTools.delete(command.commandId);
            }
          } else {
            if (!mainWindow.isVisible()) throw new Error("Desktop 窗口不可见，已拒绝电脑操作");
            outcome = {
              ok: true,
              result: await computerUseExecutor.execute(command, async () => {
                parseRuntimeResult(
                  "client.capability.check",
                  await runtime.request("client.capability.check", {
                    clientId,
                    clientToken,
                    commandId: command.commandId,
                    sessionId: command.sessionId,
                  }),
                );
              }),
            };
          }
        } catch (error) {
          outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (!stopped) {
          parseRuntimeResult(
            "client.capability.resolve",
            await runtime.request("client.capability.resolve", {
              clientId,
              clientToken,
              commandId: command.commandId,
              ...outcome,
            }),
          );
        }
      } catch (error) {
        if (stopped) return;
        mainLogger.error(
          { err: errorMessage(error) },
          "Pico Desktop client capability channel retrying",
        );
        await sleepForRetry(1_000);
      }
    }
  };
  void run();
  return () => {
    stopped = true;
    void desktopMcpExecutor
      .close()
      .catch((error: unknown) =>
        mainLogger.error({ err: errorMessage(error) }, "Pico Desktop MCP cleanup failed"),
      );
  };
}
function startRuntimeProbe(): () => void {
  const notify = (event: RuntimeSupervisorEvent): void => {
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    window.webContents.send(
      event === "unavailable"
        ? DESKTOP_IPC_CHANNELS.runtimeUnavailable
        : DESKTOP_IPC_CHANNELS.runtimeRecovered,
    );
  };
  return startRuntimeSupervisor({
    ping: async () => parseRuntimeResult("runtime.ping", await runtime.request("runtime.ping", {})),
    notify,
  });
}
if (!app.requestSingleInstanceLock()) {
  requestDesktopShutdown();
} else {
  app.on("second-instance", () => lifecycle.showWindow());
  app.on("before-quit", (event) => {
    // daemon 由 kernel 承载独立常驻（cron 调度依赖），本 app 不拥有其生命周期，
    // 但 Workbar Terminal 不跨 Desktop 重启恢复，必须先释放其进程组。
    terminalGeneration.seal();
    lifecycle.markQuitting();
    terminalCleanupFence(event);
  });
  app.on("will-quit", () => {
    stopRuntimeProbe?.();
    stopClientCapabilityPoller?.();
    if (clientCapabilityToken) {
      revokeDesktopClientToken(resolveCanonicalPicoHome(), clientCapabilityToken);
    }
    disposeIpc?.();
    disposeRemoteManagement?.();
    disposeUpdater?.();
    runtime.close();
    void browser
      .dispose()
      .catch((error: unknown) =>
        mainLogger.error({ err: errorMessage(error) }, "Pico desktop browser cleanup failed"),
      );
  });
  app.on("window-all-closed", () => {
    if (!lifecycle.shouldKeepInBackground()) app.quit();
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void openMainWindow();
    else lifecycle.showWindow();
  });

  void app
    .whenReady()
    .then(async () => {
      if (process.platform === "win32") app.setAppUserModelId("com.squirrel.pico_desktop.Pico");
      if (app.dock) app.dock.setIcon(resolveDesktopIconPath());
      await lifecycle.initialize();
      const runtimeStorageReady = await ensureDesktopRuntimeStorageRoot({
        rootPath: resolveCanonicalPicoHome(),
        confirmRepair: async (storagePath) => {
          if (lifecycle.isQuitting()) return false;
          const { response } = await dialog.showMessageBox({
            type: "warning",
            title: "Pico 数据目录需要修复",
            message: "本机 Pico 数据目录的磁盘标识发生了变化",
            detail: `仅当这是本机原来的 Pico 数据目录，而不是复制出的其他目录时，才选择修复。\n\n修复只会更新本机存储身份绑定，保留模型配置、会话和其他数据。\n\n数据目录：${storagePath}`,
            buttons: ["修复并启动", "退出"],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
          });
          return response === 0 && !lifecycle.isQuitting();
        },
      });
      if (!runtimeStorageReady) {
        requestDesktopShutdown();
        return;
      }
      clientCapabilityToken = await rotateDesktopClientToken(resolveCanonicalPicoHome());
      installApplicationMenu(() => mainWindow);
      // 首次 ping 触发 connectOrSpawn：拉起或连上常驻 daemon 后返回。冷启动时
      // daemon 的 recover 窗口（reconcile 注册工作区 + 启动 cron，可达秒级）内
      // 操作会被 host 以 host_not_ready 拒绝（RUNTIME_UNAVAILABLE，可重试）——
      // 有限退避重试覆盖该窗口，避免把正常的冷启动误报成启动失败。
      parseRuntimeResult("runtime.ping", await pingUntilReady());
      if (lifecycle.isQuitting()) return;
      const platform = createPlatformServices();
      disposeIpc = registerDesktopIpcHandlers({
        ipcMain,
        getTrustedWebContents: () => mainWindow?.webContents,
        runtime,
        platform,
        lifecycle,
        browser,
        submitTerminalCreate: (send) => terminalGeneration.submitCreate(send),
      });
      disposeRemoteManagement = registerRemoteManagementIpc({
        ipcMain,
        service: remoteManagement,
        trusted: (event) =>
          event.sender === mainWindow?.webContents &&
          !event.sender.isDestroyed() &&
          event.senderFrame === event.sender.mainFrame,
      });
      // 自启动恢复：有限退避、静默；失败状态由手机连接设置页展示并提供重试。
      void remoteManagement.recoverOnStartup();
      disposeUpdater = configureAutoUpdates(
        () => lifecycle.markQuitting(),
        () => remoteManagement.prepareForUpdate(),
      );
      await seedBuiltinBrowserSkill(resolveCanonicalPicoHome()).catch((error: unknown) => {
        mainLogger.warn({ err: errorMessage(error) }, "Pico built-in browser Skill seeding failed");
      });
      await openMainWindow();
      stopClientCapabilityPoller = startClientCapabilityPoller(clientCapabilityToken);
      stopRuntimeProbe = startRuntimeProbe();
    })
    .catch(async (error: unknown) => {
      mainLogger.error({ err: errorMessage(error) }, "Pico desktop failed to start");
      if (app.isPackaged) {
        const detail = error instanceof Error ? error.message : String(error);
        await dialog
          .showMessageBox({
            type: "error",
            title: "Pico 启动失败",
            message: "本地 Runtime 无法启动，请稍后重试或重新安装。",
            detail: detail.length > 500 ? `${detail.slice(0, 500)}…` : detail,
            buttons: ["退出"],
            defaultId: 0,
            cancelId: 0,
          })
          .catch(() => undefined);
      }
      requestDesktopShutdown(1);
    });
}

async function openMainWindow(): Promise<void> {
  if (lifecycle.isQuitting()) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    lifecycle.showWindow();
    return;
  }
  await openDesktopTerminalGeneration();
  if (lifecycle.isQuitting()) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    lifecycle.showWindow();
    return;
  }
  mainWindow = await createDesktopWindow({
    iconPath: resolveDesktopIconPath(),
    userDataPath: app.getPath("userData"),
    shouldKeepInBackground: () => lifecycle.shouldKeepInBackground(),
    onClosed: () => {
      mainWindow = undefined;
      if (!lifecycle.isQuitting()) {
        void cleanupDesktopTerminalGeneration().catch((error: unknown) => {
          mainLogger.error({ err: errorMessage(error) }, "Pico desktop terminal release failed");
        });
      }
    },
    onRendererGone: () => {
      if (!lifecycle.isQuitting()) {
        void cleanupDesktopTerminalGeneration().catch((error: unknown) => {
          mainLogger.error({ err: errorMessage(error) }, "Pico desktop terminal release failed");
        });
      }
    },
  });
}

function resolveDesktopIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(app.getAppPath(), "assets", "icon.png");
}

const FIRST_PING_DEADLINE_MS = 30_000;
const FIRST_PING_RETRY_DELAY_MS = 500;
async function pingUntilReady(): Promise<unknown> {
  const deadline = Date.now() + FIRST_PING_DEADLINE_MS;
  for (;;) {
    try {
      return await runtime.request("runtime.ping", {});
    } catch (error) {
      if (
        error instanceof RuntimeClientError &&
        error.retryable &&
        Date.now() + FIRST_PING_RETRY_DELAY_MS < deadline
      ) {
        await sleepForRetry(FIRST_PING_RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
}
