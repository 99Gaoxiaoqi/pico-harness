import { useCallback, useEffect, useState } from "react";
import type { MutableRefObject } from "react";
import type { DesktopBridge } from "../preload/contract.js";
import type { AppData, AppRuntimePhase } from "./model.js";
import { WORKSPACE_MEMORY_CAPABILITY } from "./runtime-capabilities.js";
import { friendlyErrorMessage } from "./runtime-errors.js";
import { invoke } from "./runtime-request.js";
import type { RuntimePorts } from "./runtime-ports.js";
import { stringValue } from "./runtime-projections/projection-values.js";

export interface RuntimeConnectionPorts extends RuntimePorts {
  readonly getBridge: () => DesktopBridge | undefined;
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly reportFailure: (error: unknown, fallback?: string) => void;
  readonly loadWorkspaceIndex: (bridge: DesktopBridge, reset?: boolean) => Promise<unknown>;
  readonly loadGlobalProviderConfig: (bridge: DesktopBridge) => Promise<void>;
  readonly loadUserCapabilities: (bridge: DesktopBridge) => Promise<void>;
  readonly loadDesktopPreferences: (bridge: DesktopBridge) => Promise<void>;
  readonly loadUserMemorySettings: (
    bridge: DesktopBridge,
  ) => Promise<AppData["memory"]["settings"]>;
  readonly loadWorkspace: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly workspaceLoadIntentRef: MutableRefObject<string | undefined>;
}

export interface RuntimeConnection {
  readonly connection: AppRuntimePhase;
  readonly bootstrap: () => Promise<void>;
}

/**
 * Owns the runtime connection phase: bootstrap, supervisor unavailable/recovered
 * transitions, and the focus-driven refresh. The renderer never retries on its
 * own; reconnect stays in Main's supervisor + shared client.
 */
export function useRuntimeConnection(ports: RuntimeConnectionPorts): RuntimeConnection {
  const {
    preview,
    dataRef,
    setData,
    notify,
    getBridge,
    runtimeCapabilitiesRef,
    reportFailure,
    loadWorkspaceIndex,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadDesktopPreferences,
    loadUserMemorySettings,
    loadWorkspace,
    workspaceLoadIntentRef,
  } = ports;
  const [connection, setConnection] = useState<AppRuntimePhase>(
    preview ? { kind: "ready" } : { kind: "loading" },
  );

  const bootstrap = useCallback(async () => {
    if (preview) return;
    setConnection({ kind: "loading" });
    notify(undefined);
    const bridge = getBridge();
    if (!bridge) {
      setConnection({
        kind: "error",
        detail: "安全桥接未加载。请从 Pico 桌面应用启动，而不是直接打开页面。",
        retryable: false,
      });
      return;
    }
    try {
      const pingValue = await invoke(bridge, "runtime.ping", {});
      const capabilities = pingValue.capabilities.map((capability) => stringValue(capability));
      runtimeCapabilitiesRef.current = new Set(capabilities);
      if (!capabilities.includes("session-conversation-v1")) {
        throw new Error("当前 Runtime 缺少会话能力。请完全退出并重新启动 Pico。");
      }
      await loadWorkspaceIndex(bridge, true);
      setData((current) => ({ ...current, picoHome: pingValue.picoHome }));
      await Promise.all([
        loadUserCapabilities(bridge),
        loadGlobalProviderConfig(bridge),
        loadDesktopPreferences(bridge),
      ]);
      setConnection({ kind: "ready" });
    } catch (error) {
      setConnection({ kind: "error", detail: friendlyErrorMessage(error), retryable: true });
    }
  }, [
    getBridge,
    loadDesktopPreferences,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadWorkspaceIndex,
    notify,
    preview,
    runtimeCapabilitiesRef,
    setData,
  ]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // 主进程监督器判定 Runtime 不可达（连续探活失败）时降级到恢复屏；降级后重新
  // 探活成功则广播 recovered，自动 re-bootstrap 回到就绪（3-C：消除 fail-stuck，
  // 渲染层只消费推送相位，不自建重试循环）。
  useEffect(() => {
    if (preview) return;
    const bridge = getBridge();
    if (!bridge) return;
    return bridge.onUnavailable(() => {
      setConnection((current) =>
        current.kind === "error"
          ? current
          : {
              kind: "error",
              detail: "本地 Runtime 已断开，正在自动恢复连接…",
              retryable: true,
            },
      );
    });
  }, [getBridge, preview]);

  useEffect(() => {
    if (preview) return;
    const bridge = getBridge();
    if (!bridge) return;
    return bridge.onRecovered(() => {
      // 恢复路径与手动"立即重试"同源：重新引导（能力/工作区索引/配置）后重载
      // 当前工作区数据；会话 transcript 由路由树重挂载时的 loadSession 效应
      // 重取（error 相位下路由整体卸载，回 ready 后自然重挂）。失败则留在
      // 恢复屏等待下一轮 recovered。
      void bootstrap()
        .then(async () => {
          const workspacePath = dataRef.current.workspacePath;
          const recoveredBridge = getBridge();
          if (!workspacePath || !recoveredBridge) return;
          await loadWorkspace(recoveredBridge, workspacePath);
        })
        .catch(() => undefined);
    });
  }, [bootstrap, dataRef, getBridge, loadWorkspace, preview]);

  useEffect(() => {
    if (preview || connection.kind !== "ready") return;
    const bridge = getBridge();
    if (!bridge) return;
    const refreshOnFocus = () => {
      const workspacePath = dataRef.current.workspacePath;
      void loadWorkspaceIndex(bridge)
        .then(() =>
          Promise.all([
            loadUserCapabilities(bridge),
            loadGlobalProviderConfig(bridge),
            loadDesktopPreferences(bridge),
            runtimeCapabilitiesRef.current.has(WORKSPACE_MEMORY_CAPABILITY)
              ? loadUserMemorySettings(bridge)
              : undefined,
          ]),
        )
        .then(() =>
          workspacePath &&
          dataRef.current.workspacePath === workspacePath &&
          workspaceLoadIntentRef.current === workspacePath
            ? loadWorkspace(bridge, workspacePath)
            : undefined,
        )
        .catch(reportFailure);
    };
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [
    connection.kind,
    dataRef,
    getBridge,
    loadDesktopPreferences,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadUserMemorySettings,
    loadWorkspace,
    loadWorkspaceIndex,
    preview,
    reportFailure,
    runtimeCapabilitiesRef,
    workspaceLoadIntentRef,
  ]);

  return { connection, bootstrap };
}
