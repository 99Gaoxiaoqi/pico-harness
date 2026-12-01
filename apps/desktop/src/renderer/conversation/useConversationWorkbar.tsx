import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Bot, Code2, FileDiff, Folder, TerminalSquare } from "lucide-react";
import type { RuntimeStore } from "../runtime.js";
import type { SessionView } from "../model.js";
import type { WorkspaceSessionRef } from "../workspace-session.js";
import { workspaceName } from "../workspace-session.js";
import { copyText } from "../clipboard.js";
import { BrowserWorkbarPanel } from "../workbar-panels/BrowserWorkbarPanel.js";
import { SideChatPanelController } from "../workbar-panels/SideChatPanelController.js";
import {
  WorkbarPanelHost,
  stopWorkbarTerminalInstance,
  type WorkbarPanelHostKind,
} from "../workbar-panels/WorkbarPanelHost.js";
import { isBrowserPanelActive } from "../workbar-panels/browser-agent-lease-controller.js";
import {
  WorkbarLauncher,
  createWorkbarToolTab,
  getWorkbarTool,
  isWorkbarPanelActive,
  resolveWorkbarShortcut,
  saveWorkbarState,
  type WorkbarAction,
  type WorkbarState,
  type WorkbarTab,
  type WorkbarToolKind,
} from "../workbar/index.js";
import { useSessionWorkbar } from "../workbar/useSessionWorkbar.js";
import type { ConversationInspectorView } from "./conversation-types.js";

export interface SideChatQuoteRequest {
  readonly panelId: string;
  readonly id: string;
  readonly text: string;
}

export interface ConversationWorkbar {
  readonly workbar: WorkbarState;
  readonly dispatchWorkbar: (action: WorkbarAction) => void;
  readonly workbarError: string | undefined;
  readonly copyPathError: boolean;
  readonly copyWorkspacePath: () => void;
  readonly workbarLauncher: ReactNode | undefined;
  readonly renderWorkbarPanel: (tab: WorkbarTab) => ReactNode;
  readonly handleWorkbarAction: (action: WorkbarAction) => void;
  readonly sideChatQuoteRequest: SideChatQuoteRequest | undefined;
  readonly quoteIntoSideChat: (text: string) => void;
  readonly openWorkbarTab: (
    kind: WorkbarToolKind,
    terminalMode?: "open" | "toggle" | "new",
  ) => void;
}

/**
 * Workbar state, panel presentation, shortcut routing and terminal close handshakes.
 * The page only composes the returned layout surfaces.
 */
export function useConversationWorkbar({
  draftKey,
  workspacePath,
  sessionId,
  sessionRef,
  session,
  runtime,
  inspector,
  inspectorTab,
  setInspectorTab,
  quoteIntoMainComposer,
  sendRouteRef,
}: {
  readonly draftKey: string;
  readonly workspacePath: string;
  readonly sessionId: string | undefined;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly session: SessionView | undefined;
  readonly runtime: RuntimeStore;
  readonly inspector: ConversationInspectorView | undefined;
  readonly inspectorTab: "timeline" | "overview";
  readonly setInspectorTab: (tab: "timeline" | "overview") => void;
  readonly quoteIntoMainComposer: (text: string) => void;
  readonly sendRouteRef: RefObject<string>;
}): ConversationWorkbar {
  const [workbar, dispatchWorkbar] = useSessionWorkbar(draftKey);
  const [workbarError, setWorkbarError] = useState<string>();
  const [sideChatQuoteRequest, setSideChatQuoteRequest] = useState<SideChatQuoteRequest>();
  const [copyPathError, setCopyPathError] = useState(false);
  const closingTerminalTabsRef = useRef(new Set<string>());
  const wasWorkbarCollapsedRef = useRef(workbar.collapsed);
  useEffect(() => {
    const collapsed = workbar.collapsed && !wasWorkbarCollapsedRef.current;
    wasWorkbarCollapsedRef.current = workbar.collapsed;
    if (!collapsed) return;
    const frame = window.requestAnimationFrame(() =>
      document.getElementById("workbar-toggle-right")?.focus(),
    );
    return () => window.cancelAnimationFrame(frame);
  }, [workbar.collapsed]);

  useEffect(() => {
    if (typeof window !== "undefined") saveWorkbarState(window.localStorage, workbar);
  }, [workbar]);

  useEffect(
    () => () => dispatchWorkbar({ type: "close", tabId: "inspector-preview" }),
    [dispatchWorkbar],
  );

  useEffect(() => {
    if (!inspector) {
      dispatchWorkbar({ type: "close", tabId: "inspector-preview" });
      return;
    }
    dispatchWorkbar({
      type: "openPreview",
      tab: { id: "inspector-preview", kind: "inspector", label: inspector.title },
    });
  }, [inspector]);

  useEffect(() => {
    setWorkbarError(undefined);
    setSideChatQuoteRequest(undefined);
  }, [sessionId, workspacePath]);

  const quoteIntoSideChat = useCallback(
    (text: string) => {
      if (!sessionId) {
        runtime.actions.showMessage?.("请先打开一个会话，再使用侧聊引用。");
        quoteIntoMainComposer(text);
        return;
      }
      const panelId = `side-chat:${globalThis.crypto.randomUUID()}`;
      const tab: WorkbarTab = { id: panelId, kind: "side-chat", label: "侧聊" };
      setSideChatQuoteRequest({ panelId, id: globalThis.crypto.randomUUID(), text });
      dispatchWorkbar({ type: "open", tab });
    },
    [dispatchWorkbar, quoteIntoMainComposer, runtime.actions, sessionId],
  );

  const copyWorkspacePath = useCallback(() => {
    void copyText(workspacePath).then(
      () => {
        setCopyPathError(false);
        runtime.actions.showMessage?.("已复制当前会话的项目路径。");
      },
      () => setCopyPathError(true),
    );
  }, [runtime.actions, workspacePath]);

  const renderWorkbarPanel = useCallback(
    (tab: WorkbarTab): ReactNode => {
      const active = isWorkbarPanelActive(workbar, tab.id, {
        sessionBound: Boolean(sessionRef),
      });
      if (tab.kind === "inspector") {
        const showPreview = tab.id === "inspector-preview" && inspector;
        if (showPreview) {
          return (
            <div data-panel-active={active || undefined}>
              <section className="conversation-inspector" aria-label={inspector.title}>
                <header className="conversation-inspector__header">
                  <div>
                    <h2>{inspector.title}</h2>
                    {inspector.subtitle && <p>{inspector.subtitle}</p>}
                  </div>
                </header>
                <div className="conversation-inspector__body">{inspector.content}</div>
              </section>
            </div>
          );
        }
      }
      if (!sessionId) return null;
      if (
        tab.kind === "inspector" ||
        tab.kind === "review" ||
        tab.kind === "tasks" ||
        tab.kind === "files" ||
        tab.kind === "terminal" ||
        tab.kind === "graph"
      ) {
        return (
          <WorkbarPanelHost
            kind={tab.kind as WorkbarPanelHostKind}
            workspacePath={workspacePath}
            sessionId={sessionId}
            instanceId={tab.id}
            active={active}
            readOnly={session?.status === "archived"}
            {...(tab.kind === "terminal" ? { terminalTitle: tab.label } : {})}
            inspectorTab={inspectorTab}
            onInspectorTabChange={setInspectorTab}
          />
        );
      }
      if (tab.kind === "browser" && sessionId) {
        return (
          <BrowserWorkbarPanel
            bridge={window.pico}
            sessionId={sessionId}
            active={isBrowserPanelActive(active, session?.status)}
          />
        );
      }
      if (tab.kind === "side-chat") {
        return (
          <SideChatPanelController
            key={JSON.stringify([workspacePath, sessionId, tab.id])}
            runtime={runtime}
            workspacePath={workspacePath}
            sourceSessionId={sessionId}
            panelId={tab.id}
            active={active}
            quoteRequest={
              sideChatQuoteRequest?.panelId === tab.id
                ? { id: sideChatQuoteRequest.id, text: sideChatQuoteRequest.text }
                : undefined
            }
            onQuoteFallback={quoteIntoMainComposer}
            onRequestClose={() => dispatchWorkbar({ type: "close", tabId: tab.id })}
          />
        );
      }
      return null;
    },
    [
      dispatchWorkbar,
      inspector,
      inspectorTab,
      quoteIntoMainComposer,
      runtime,
      session?.status,
      sessionId,
      sessionRef,
      setInspectorTab,
      sideChatQuoteRequest,
      workbar,
      workspacePath,
    ],
  );

  const handleWorkbarAction = useCallback(
    (action: WorkbarAction) => {
      if (
        !sessionId ||
        (action.type !== "close" && action.type !== "closeOthers" && action.type !== "closeRight")
      ) {
        dispatchWorkbar(action);
        return;
      }
      const tabs = workbar.tabs;
      if (!tabs.some((tab) => tab.id === action.tabId)) {
        dispatchWorkbar(action);
        return;
      }
      const targetIndex = tabs.findIndex((tab) => tab.id === action.tabId);
      const closingTabs =
        action.type === "close"
          ? tabs.filter((tab) => tab.id === action.tabId)
          : action.type === "closeOthers"
            ? tabs.filter((tab) => tab.id !== action.tabId)
            : tabs.slice(targetIndex + 1);
      const routeKey = draftKey;
      setWorkbarError(undefined);
      for (const tab of closingTabs) {
        if (tab.kind !== "terminal") {
          dispatchWorkbar({ type: "close", tabId: tab.id });
          continue;
        }
        const closingKey = JSON.stringify([workspacePath, sessionId, tab.id]);
        if (closingTerminalTabsRef.current.has(closingKey)) continue;
        closingTerminalTabsRef.current.add(closingKey);
        void stopWorkbarTerminalInstance(window.pico.runtime, {
          workspacePath,
          sessionId,
          instanceId: tab.id,
        })
          .then(() => {
            dispatchWorkbar({ type: "close", tabId: tab.id });
          })
          .catch((cause: unknown) => {
            if (sendRouteRef.current !== routeKey) return;
            const reason = cause instanceof Error ? cause.message : "请重试。";
            setWorkbarError(`未能关闭“${tab.label}”：${reason}`);
          })
          .finally(() => closingTerminalTabsRef.current.delete(closingKey));
      }
    },
    [dispatchWorkbar, draftKey, sendRouteRef, sessionId, workbar.tabs, workspacePath],
  );

  const openWorkbarTab = useCallback(
    (kind: WorkbarToolKind, terminalMode: "open" | "toggle" | "new" = "open") => {
      setWorkbarError(undefined);
      if (kind === "terminal") {
        dispatchWorkbar({
          type: "openTerminal",
          mode: terminalMode,
          tab: {
            id: `terminal:${globalThis.crypto.randomUUID()}`,
            kind,
            label: workspaceName(workspacePath) || "终端",
          },
        });
        return;
      }
      const tool = getWorkbarTool(kind);
      const tab = tool.multiple
        ? {
            id: `${kind}:${globalThis.crypto.randomUUID()}`,
            kind,
            label: tool.label,
          }
        : createWorkbarToolTab(kind);
      dispatchWorkbar({ type: "open", tab });
    },
    [dispatchWorkbar, workspacePath],
  );

  useEffect(() => {
    const handleShortcut = (event: globalThis.KeyboardEvent) => {
      const kind = resolveWorkbarShortcut(event);
      if (!kind || !sessionRef) return;
      event.preventDefault();
      if (event.repeat) return;
      if (
        kind === "browser" &&
        event.target instanceof Element &&
        event.target.closest(".tool-panel__terminal-screen")
      ) {
        openWorkbarTab("terminal", "new");
        return;
      }
      openWorkbarTab(kind, kind === "terminal" ? "toggle" : "open");
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [openWorkbarTab, sessionRef]);

  const workbarLauncher = workbar.launcherOpen ? (
    <WorkbarLauncher
      renderIcon={(kind) =>
        kind === "review" ? (
          <FileDiff size={15} />
        ) : kind === "terminal" ? (
          <TerminalSquare size={15} />
        ) : kind === "side-chat" ? (
          <Bot size={15} />
        ) : kind === "files" ? (
          <Folder size={15} />
        ) : (
          <Code2 size={15} />
        )
      }
      onOpen={(kind) => openWorkbarTab(kind, "new")}
      onClose={() => dispatchWorkbar({ type: "setLauncherOpen", open: false })}
    />
  ) : undefined;

  return {
    workbar,
    dispatchWorkbar,
    workbarError,
    copyPathError,
    copyWorkspacePath,
    workbarLauncher,
    renderWorkbarPanel,
    handleWorkbarAction,
    sideChatQuoteRequest,
    quoteIntoSideChat,
    openWorkbarTab,
  };
}
