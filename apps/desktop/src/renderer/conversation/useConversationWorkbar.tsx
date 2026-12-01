import { Bot, Code2, FileDiff, Folder, TerminalSquare } from "lucide-react";
import {
  useCallback,
  useEffect,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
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
  type WorkbarAction,
  type WorkbarState,
  type WorkbarTab,
  type WorkbarToolKind,
} from "../workbar/index.js";
import type { RuntimeStore } from "../runtime.js";
import { workspaceName } from "../workspace-session.js";
import type { ConversationInspectorView } from "./types.js";

export interface ConversationWorkbarOptions {
  readonly workbar: WorkbarState;
  readonly dispatchWorkbar: (action: WorkbarAction) => void;
  readonly sessionId: string | undefined;
  readonly sessionStatus: "active" | "archived" | undefined;
  readonly workspacePath: string;
  readonly sessionBound: boolean;
  readonly runtime: RuntimeStore;
  readonly inspector: ConversationInspectorView | undefined;
  readonly inspectorTab: "timeline" | "overview";
  readonly setInspectorTab: (tab: "timeline" | "overview") => void;
  readonly sideChatQuoteRequest:
    | { readonly panelId: string; readonly id: string; readonly text: string }
    | undefined;
  readonly onQuoteFallback: (text: string) => void;
  readonly draftKey: string;
  readonly sendRouteRef: RefObject<string>;
  readonly closingTerminalTabsRef: MutableRefObject<Set<string>>;
  readonly setWorkbarError: (message: string | undefined) => void;
}

/**
 * Workbar interaction controller shared by the conversation page.
 * Panel rendering, close transactions and keyboard shortcuts stay independent of the store.
 */
export function useConversationWorkbar({
  workbar,
  dispatchWorkbar,
  sessionId,
  sessionStatus,
  workspacePath,
  sessionBound,
  runtime,
  inspector,
  inspectorTab,
  setInspectorTab,
  sideChatQuoteRequest,
  onQuoteFallback,
  draftKey,
  sendRouteRef,
  closingTerminalTabsRef,
  setWorkbarError,
}: ConversationWorkbarOptions) {
  const renderWorkbarPanel = useCallback(
    (tab: WorkbarTab): ReactNode => {
      const active = isWorkbarPanelActive(workbar, tab.id, { sessionBound });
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
            readOnly={sessionStatus === "archived"}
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
            active={isBrowserPanelActive(active, sessionStatus)}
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
            onQuoteFallback={onQuoteFallback}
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
      onQuoteFallback,
      runtime,
      sessionBound,
      sessionId,
      sessionStatus,
      sideChatQuoteRequest,
      setInspectorTab,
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
    [
      closingTerminalTabsRef,
      dispatchWorkbar,
      draftKey,
      sendRouteRef,
      sessionId,
      setWorkbarError,
      workbar.tabs,
      workspacePath,
    ],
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
    [dispatchWorkbar, setWorkbarError, workspacePath],
  );

  useEffect(() => {
    const handleShortcut = (event: globalThis.KeyboardEvent) => {
      const kind = resolveWorkbarShortcut(event);
      if (!kind || !sessionBound) return;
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
  }, [openWorkbarTab, sessionBound]);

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

  return { renderWorkbarPanel, handleWorkbarAction, openWorkbarTab, workbarLauncher };
}
