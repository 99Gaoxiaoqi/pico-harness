import type { RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Folder, GitFork, PanelRightClose, PanelRightOpen } from "lucide-react";
import type { RuntimeStore } from "../runtime.js";
import { Button, TextField } from "../ui/primitives.js";
import { PreviewBadge, StatusPill } from "../components.js";
import { formatCompact } from "../view-format.js";
import { sessionHref } from "../workspace-session.js";
import { ConversationActionsMenu } from "./ConversationActionsMenu.js";
import { createWorkbarToolTab } from "../workbar/index.js";
import type { ConversationPageModel } from "./useConversationPageModel.js";
import type { ConversationWorkbar } from "./useConversationWorkbar.js";

export interface ConversationPageHeaderProps {
  readonly runtime: RuntimeStore;
  readonly page: ConversationPageModel;
  readonly workbar: ConversationWorkbar;
  readonly editingTitle: boolean;
  readonly setEditingTitle: (value: boolean) => void;
  readonly titleDraft: string;
  readonly setTitleDraft: (value: string) => void;
  readonly requestCompact: () => void;
  readonly setInspectorTab: (tab: "timeline" | "overview") => void;
  readonly sendRouteRef: RefObject<string>;
}

export function ConversationPageHeader({
  runtime,
  page,
  workbar,
  editingTitle,
  setEditingTitle,
  titleDraft,
  setTitleDraft,
  requestCompact,
  setInspectorTab,
  sendRouteRef,
}: ConversationPageHeaderProps) {
  const navigate = useNavigate();
  const { data, actions, busy, preview } = runtime;
  const {
    sessionRef,
    sessionId,
    workspacePath,
    conversationKey,
    parentRef,
    parentTitle,
    childParent,
    graphParentId,
    session,
    conversation,
    activeRun,
    projectLabel,
    draftKey,
  } = page;
  const {
    workbar: workbarState,
    dispatchWorkbar,
    openWorkbarTab,
    copyPathError,
    copyWorkspacePath,
  } = workbar;

  if (!sessionRef) return undefined;

  return (
    <div className="conversation-session-header">
      <div className="conversation-session-header__identity">
        {workspacePath && (
          <div className="conversation-session-project-tools">
            <span className="conversation-session-project" title={workspacePath}>
              <Folder aria-hidden="true" /> {projectLabel}
            </span>
            <span className="conversation-session-worktree" title={workspacePath}>
              {workspacePath}
              {data.workspaceBranch ? ` · ${data.workspaceBranch}` : ""}
            </span>
          </div>
        )}
        {parentRef && (
          <Link
            className="conversation-graph-parent"
            aria-label={`返回父任务：${parentTitle}`}
            title={parentTitle}
            to={sessionHref(parentRef)}
          >
            ‹ {parentTitle}
          </Link>
        )}
        {editingTitle && sessionRef ? (
          <form
            className="conversation-title-editor"
            onSubmit={(event) => {
              event.preventDefault();
              void actions.renameSession(sessionRef, titleDraft).then(() => setEditingTitle(false));
            }}
          >
            <label className="conversation-sr-only" htmlFor="conversation-title">
              会话标题
            </label>
            <TextField
              label="会话标题"
              id="conversation-title"
              name="conversation-title"
              autoComplete="off"
              value={titleDraft}
              autoFocus
              onChange={(event) => setTitleDraft(event.target.value)}
            />
            <Button type="submit" variant="quiet" disabled={!titleDraft.trim() || Boolean(busy)}>
              保存
            </Button>
            <Button type="button" variant="quiet" onClick={() => setEditingTitle(false)}>
              取消
            </Button>
          </form>
        ) : (
          <h1>
            {childParent?.name ??
              session?.title ??
              (graphParentId ? "Graph 子任务" : sessionId ? "正在载入会话…" : "新任务")}
          </h1>
        )}
        <span className="conversation-agent-role" data-child={Boolean(parentRef)}>
          {parentRef ? "子智能体" : session ? "主智能体" : "智能体"}
        </span>
      </div>
      {copyPathError && (
        <p className="conversation-copy-failure" role="alert">
          复制失败
          <button type="button" onClick={copyWorkspacePath}>
            重试
          </button>
        </p>
      )}
      <div className="conversation-session-header__meta">
        {preview && <PreviewBadge />}
        {conversation?.usage?.totalTokens !== undefined && (
          <Button
            type="button"
            variant="quiet"
            aria-label="查看 Token 用量总览"
            title={`会话累计 Token：${conversation.usage.totalTokens.toLocaleString("zh-CN")}`}
            onClick={() => {
              setInspectorTab("overview");
              dispatchWorkbar({ type: "open", tab: createWorkbarToolTab("inspector") });
            }}
          >
            会话累计 Token {formatCompact(conversation.usage.totalTokens)}
          </Button>
        )}
        {activeRun && <StatusPill status={activeRun.status} />}
        {conversation?.settings?.orchestrationMode === "graph" && (
          <Button
            variant="quiet"
            type="button"
            className="conversation-graph-status"
            aria-label="打开 Graph 面板"
            onClick={() => openWorkbarTab("graph")}
          >
            <GitFork aria-hidden="true" /> Graph
          </Button>
        )}
        {sessionRef && (
          <div className="conversation-session-actions" aria-label="会话操作">
            <ConversationActionsMenu
              key={conversationKey}
              disabledReason={busy ? "正在处理，请稍后操作" : undefined}
              compactDisabledReason={activeRun ? "任务运行中，停止后可压缩上下文" : undefined}
              onReview={() =>
                navigate(
                  `/review?${new URLSearchParams({ workspace: workspacePath, sessionId: sessionRef.sessionId })}`,
                )
              }
              onRename={() => setEditingTitle(true)}
              onFork={async () => {
                const source = draftKey;
                const forked = await actions.forkSession(sessionRef);
                if (!forked || sendRouteRef.current !== source) return false;
                navigate(sessionHref(forked));
                return true;
              }}
              onCompact={requestCompact}
              onOpenWorkspace={() => void actions.openWorkspace(workspacePath)}
              onCopyWorkspacePath={copyWorkspacePath}
            />
          </div>
        )}
        {sessionRef && (
          <Button
            variant="quiet"
            type="button"
            className="conversation-panel-toggle"
            id="workbar-toggle-right"
            aria-label={workbarState.collapsed ? "打开任务工作栏" : "收起任务工作栏"}
            aria-expanded={!workbarState.collapsed}
            onClick={() =>
              dispatchWorkbar({
                type: "setCollapsed",
                collapsed: !workbarState.collapsed,
              })
            }
          >
            {workbarState.collapsed ? (
              <PanelRightOpen aria-hidden="true" />
            ) : (
              <PanelRightClose aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
