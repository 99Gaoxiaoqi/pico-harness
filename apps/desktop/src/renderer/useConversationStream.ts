import { useEffect, useRef } from "react";
import type { MutableRefObject } from "react";
import type { RuntimeNotification } from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import type { AppData, AppRuntimePhase } from "./model.js";
import {
  applyRuntimeNotification,
  type RuntimeNotificationEffect,
} from "./runtime-notification.js";
import type { RuntimePorts } from "./runtime-ports.js";
import type { TerminalInteractions } from "./runtime-projections/terminal-interactions.js";
import { stringValue } from "./runtime-projections/projection-values.js";

const MAX_RENDERER_SEEN_EVENT_IDS = 10_000;

export interface ConversationStreamPorts extends RuntimePorts {
  readonly connectionKind: AppRuntimePhase["kind"];
  readonly workspacePath: string | undefined;
  readonly getBridge: () => DesktopBridge | undefined;
  readonly reportFailure: (error: unknown, fallback?: string) => void;
  readonly terminalInteractions: MutableRefObject<TerminalInteractions>;
  readonly workspaceLoadIntentRef: MutableRefObject<string | undefined>;
  readonly loadWorkspace: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly loadConversation: (
    bridge: DesktopBridge,
    workspacePath: string,
    sessionId: string,
  ) => Promise<void>;
  readonly loadMemory: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly loadUserMemorySettings: (
    bridge: DesktopBridge,
  ) => Promise<AppData["memory"]["settings"]>;
  readonly loadGlobalProviderConfig: (bridge: DesktopBridge) => Promise<void>;
  readonly loadUserCapabilities: (bridge: DesktopBridge) => Promise<void>;
  readonly loadScopedCapabilities: (
    bridge: DesktopBridge,
    kind: "skills" | "mcp",
    workspacePath: string,
  ) => Promise<void>;
  readonly bumpExecutionLearningRevision: () => void;
  readonly disposeDesktopContinuity: () => void;
}

/**
 * Owns the workspace event subscription: replay boundary, event-id
 * deduplication, coalesced hydration, and effect execution for folded
 * notifications. Disconnects never cancel tasks; they only surface through
 * Main's connection phase.
 */
export function useConversationStream(ports: ConversationStreamPorts): void {
  const {
    preview,
    dataRef,
    setData,
    connectionKind,
    workspacePath: currentWorkspacePath,
    getBridge,
    reportFailure,
    terminalInteractions,
    workspaceLoadIntentRef,
    loadWorkspace,
    loadConversation,
    loadMemory,
    loadUserMemorySettings,
    loadGlobalProviderConfig,
    loadUserCapabilities,
    loadScopedCapabilities,
    bumpExecutionLearningRevision,
    disposeDesktopContinuity,
  } = ports;
  const seenEventIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (preview || connectionKind !== "ready" || !currentWorkspacePath) return;
    const bridge = getBridge();
    if (!bridge) return;
    seenEventIdsRef.current.clear();
    const workspacePath = currentWorkspacePath;
    let disposed = false;
    let subscription: ReturnType<DesktopBridge["events"]["subscribe"]> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let memoryRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    const dirtySessions = new Set<string>();
    const scheduleHydration = (sessionId?: string) => {
      if (sessionId) dirtySessions.add(sessionId);
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (disposed) return;
        const activeWorkspace = dataRef.current.workspacePath;
        if (!activeWorkspace) return;
        const sessions = [...dirtySessions];
        dirtySessions.clear();
        void loadWorkspace(bridge, activeWorkspace)
          .then(() =>
            Promise.all(
              sessions.map((candidate) => loadConversation(bridge, activeWorkspace, candidate)),
            ),
          )
          .catch(reportFailure);
      }, 25);
    };
    const scheduleMemoryRefresh = () => {
      if (memoryRefreshTimer) return;
      memoryRefreshTimer = setTimeout(() => {
        memoryRefreshTimer = undefined;
        if (disposed || dataRef.current.workspacePath !== workspacePath) return;
        void loadMemory(bridge, workspacePath).catch(reportFailure);
      }, 25);
    };
    const applyEffects = (effects: readonly RuntimeNotificationEffect[]) => {
      for (const effect of effects) {
        switch (effect.kind) {
          case "hydrate-session":
            scheduleHydration(effect.sessionId);
            break;
          case "hydrate-workspace":
            scheduleHydration();
            break;
          case "refresh-memory":
            scheduleMemoryRefresh();
            break;
          case "reload-user-memory-settings":
            void loadUserMemorySettings(bridge).catch(reportFailure);
            break;
          case "bump-execution-learning-revision":
            bumpExecutionLearningRevision();
            break;
          case "reload-capabilities":
            void loadUserCapabilities(bridge)
              .then(async () => {
                const current = dataRef.current;
                await Promise.all([
                  effect.skills && current.skillScope.workspacePath
                    ? loadScopedCapabilities(bridge, "skills", current.skillScope.workspacePath)
                    : undefined,
                  effect.mcp && current.mcpScope.workspacePath
                    ? loadScopedCapabilities(bridge, "mcp", current.mcpScope.workspacePath)
                    : undefined,
                ]);
              })
              .catch(reportFailure);
            break;
          case "reload-provider-config":
            void loadGlobalProviderConfig(bridge).catch(reportFailure);
            break;
          case "mark-terminal-runs":
            terminalInteractions.current.record(effect.runs);
            break;
        }
      }
    };
    const handleEvent = (event: RuntimeNotification) => {
      const scope = event.scope;
      const scopedWorkspacePath = stringValue(scope.workspacePath);
      if (scopedWorkspacePath && scopedWorkspacePath !== dataRef.current.workspacePath) return;
      const eventId = stringValue(event.eventId);
      if (eventId && seenEventIdsRef.current.has(eventId)) return;
      if (eventId) {
        seenEventIdsRef.current.add(eventId);
        if (seenEventIdsRef.current.size > MAX_RENDERER_SEEN_EVENT_IDS) {
          const oldest = seenEventIdsRef.current.values().next().value;
          if (oldest !== undefined) seenEventIdsRef.current.delete(oldest);
        }
      }
      const context = {
        workspacePath,
        isTerminalRun: (runId: string) => terminalInteractions.current.has(workspacePath, runId),
      };
      // Effects are topic-shaped and data-independent; compute them once, then
      // fold the data patch against the latest queued state.
      const effects = applyRuntimeNotification(dataRef.current, event, context).effects;
      setData((current) => applyRuntimeNotification(current, event, context).data);
      applyEffects(effects);
    };
    void (async () => {
      // Capture the durable boundary first, hydrate current state once, then only
      // subscribe after that high-watermark. Historical events never enter the
      // Main/preload pending buffers or trigger one refresh per old event.
      const boundary = await bridge.runtime["events.replay"]({ workspacePath, limit: 1 });
      if (!boundary.ok) throw new Error(boundary.error.message);
      if (
        disposed ||
        dataRef.current.workspacePath !== workspacePath ||
        workspaceLoadIntentRef.current !== workspacePath
      ) {
        return;
      }
      await loadWorkspace(bridge, workspacePath);
      if (disposed) return;
      const highWatermarkEventId = boundary.value.highWatermarkEventId;
      subscription = bridge.events.subscribe(
        {
          workspacePath,
          ...(highWatermarkEventId ? { afterEventId: highWatermarkEventId } : {}),
        },
        handleEvent,
      );
      const result = await subscription.ready;
      if (!result.ok && !disposed) ports.notify(`事件订阅失败：${result.error.message}`, "error");
    })().catch((error: unknown) => {
      if (!disposed) reportFailure(error);
    });
    return () => {
      disposed = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (memoryRefreshTimer) clearTimeout(memoryRefreshTimer);
      subscription?.dispose();
      disposeDesktopContinuity();
    };
  }, [
    bumpExecutionLearningRevision,
    connectionKind,
    currentWorkspacePath,
    dataRef,
    disposeDesktopContinuity,
    getBridge,
    loadConversation,
    loadGlobalProviderConfig,
    loadMemory,
    loadScopedCapabilities,
    loadUserCapabilities,
    loadUserMemorySettings,
    loadWorkspace,
    ports,
    preview,
    reportFailure,
    setData,
    terminalInteractions,
    workspaceLoadIntentRef,
  ]);
}
