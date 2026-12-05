import { PendingSendList } from "./PendingSendNotice.js";
import { AppShell as AstryxAppShell } from "@astryxdesign/core/AppShell";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import {
  Archive,
  ArrowLeft,
  Box,
  BrainCircuit,
  ChevronDown,
  Download,
  Clock3,
  Folder,
  FolderGit2,
  Gauge,
  Home,
  List,
  MoreHorizontal,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
  Trash2,
  WandSparkles,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { TaskSearchDialog } from "./TaskSearchDialog.js";
import { useArchiveUndo } from "./archive-undo.js";
import { requestConfirm } from "./confirm-dialog.js";
import { PreviewBadge } from "./components.js";
import { removePersistentDraft } from "./conversation/index.js";
import type { ApprovalView, PromptView, RunView, SessionView, WorkspaceView } from "./model.js";
import {
  appPrimaryNavigation,
  filterSettingsNavigationGroups,
  sortSidebarTasks,
  type SidebarTaskGrouping,
} from "./navigation.js";
import { useRuntime } from "./runtime-context.js";
import { formatRelative, isTerminalRun } from "./view-format.js";
import {
  SESSION_ARCHIVE_RUNNING_HINT,
  TEMPORARY_WORKSPACE_GROUP_LABEL,
  isActiveWorkspaceSession,
  newSessionHref,
  sessionHref,
  workspaceDisplayName,
  workspaceHref,
  workspaceName,
  workspacePathFromSearch,
  workspaceSessionKey,
} from "./workspace-session.js";

const primaryNav = [{ ...appPrimaryNavigation[0], icon: Clock3 }] as const;

/** Success/notice toasts clear themselves; the × button stays for early dismissal. */
const TOAST_AUTO_DISMISS_MS = 6000;

interface SidebarProjectGroup {
  readonly key: string;
  readonly label: string;
  readonly git: boolean;
  readonly workspacePaths: Set<string>;
  readonly sessions: SessionView[];
}

export function AppShell() {
  const runtime = useRuntime();
  const { data, preview, message, messageKind, actions, busy } = runtime;
  const hasPendingSends =
    runtime.pendingSends?.some((entry) => entry.scope.picoHome === data.picoHome) ?? false;
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => window.localStorage.getItem("pico.sidebar-collapsed") === "true",
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [projectActionBusy, setProjectActionBusy] = useState(false);
  useEffect(() => {
    const onShortcut = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
      } else if (event.key.toLowerCase() === "n") {
        event.preventDefault();
        setSearchOpen(false);
        navigate(newSessionHref());
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [navigate]);
  const routeWorkspacePath = workspacePathFromSearch(location.search);
  const routeWorkspace = data.workspaces.find((workspace) => workspace.path === routeWorkspacePath);
  const pageTitle = routeTitle(location.pathname);
  const settingsRoute =
    location.pathname.startsWith("/settings") || location.pathname.startsWith("/extensions");
  const settingsReturnTo = window.sessionStorage.getItem("pico.settings-return-to") ?? "";
  const settingsReturnSearch = settingsReturnTo.includes("?")
    ? settingsReturnTo.slice(settingsReturnTo.indexOf("?"))
    : "";
  const navigationWorkspacePath =
    routeWorkspacePath ??
    data.workspacePath ??
    (settingsRoute ? workspacePathFromSearch(settingsReturnSearch) : undefined);
  const conversationRoute =
    location.pathname === "/task/new" || location.pathname.startsWith("/session/");
  const immersiveRoute = conversationRoute || settingsRoute || location.pathname === "/";
  const handleNavKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const links = Array.from(
      event.currentTarget.querySelectorAll<HTMLAnchorElement>("a[data-nav-link]"),
    );
    const current = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (current < 0) {
      // From the Settings search field, ArrowDown / Home enters the list.
      if (event.key === "ArrowDown" || event.key === "Home") {
        event.preventDefault();
        links[0]?.focus();
      }
      return;
    }
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? links.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % links.length
            : (current - 1 + links.length) % links.length;
    links[next]?.focus();
  };
  useEffect(() => {
    window.localStorage.setItem("pico.sidebar-collapsed", String(sidebarCollapsed));
  }, [sidebarCollapsed]);
  // Notices clear themselves; failures stay until the user dismisses them so
  // the next step does not vanish mid-read (UX-28).
  useEffect(() => {
    if (!message || messageKind === "error" || !actions.dismissMessage) return;
    const timer = window.setTimeout(actions.dismissMessage, TOAST_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [actions.dismissMessage, message, messageKind]);
  // Route changes swap the whole page instantly; a short shared fade-up ties the
  // new surface to the navigation that produced it. Driven through WAAPI so the
  // timing comes from the motion tokens and no remount (and no data refetch) is
  // needed to retrigger it.
  const pageRef = useRef<HTMLDivElement>(null);
  const pageAnimationRef = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const node = pageRef.current;
    if (!node || typeof node.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const styles = window.getComputedStyle(node);
    const duration = Number.parseFloat(styles.getPropertyValue("--motion-base")) || 180;
    const easing = styles.getPropertyValue("--motion-ease").trim() || "ease-out";
    pageAnimationRef.current?.cancel();
    pageAnimationRef.current = node.animate(
      [
        { opacity: 0, transform: "translateY(6px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration, easing },
    );
  }, [location.pathname]);
  const { offerArchiveUndo } = useArchiveUndo();
  const sessionRunning = useCallback(
    (session: SessionView) =>
      data.runs.some(
        (run) =>
          run.workspacePath === session.workspacePath &&
          run.sessionId === session.id &&
          !isTerminalRun(run.status),
      ),
    [data.runs],
  );
  const handleArchiveSession = useCallback(
    async (session: SessionView) => {
      // Archiving is reversible, so it never asks for confirmation. A running
      // session stays guarded until it stops, with the same reason everywhere.
      if (sessionRunning(session)) return;
      const archived = await actions.setSessionArchived(
        { workspacePath: session.workspacePath, sessionId: session.id },
        true,
      );
      if (archived) {
        offerArchiveUndo(
          [{ workspacePath: session.workspacePath, sessionId: session.id }],
          `「${session.title}」`,
        );
      }
    },
    [actions, offerArchiveUndo, sessionRunning],
  );
  const handlePinSession = useCallback(
    (session: SessionView) => {
      void actions.setSessionPinned(
        { workspacePath: session.workspacePath, sessionId: session.id },
        !session.pinned,
      );
    },
    [actions],
  );
  const handleArchiveProject = async (project: SidebarProjectGroup) => {
    if (
      projectActionBusy ||
      project.sessions.length === 0 ||
      project.sessions.some((session) => sessionRunning(session))
    )
      return;
    setProjectActionBusy(true);
    try {
      const archivedRefs: { workspacePath: string; sessionId: string }[] = [];
      for (const session of project.sessions) {
        const archived = await actions.setSessionArchived(
          { workspacePath: session.workspacePath, sessionId: session.id },
          true,
        );
        if (!archived) break;
        archivedRefs.push({ workspacePath: session.workspacePath, sessionId: session.id });
      }
      if (archivedRefs.length === 0) return;
      const activeSession = project.sessions.find((session) =>
        isActiveWorkspaceSession(
          { workspacePath: session.workspacePath, sessionId: session.id },
          location.pathname,
          location.search,
        ),
      );
      if (activeSession)
        navigate(
          newSessionHref(project.key === "unassigned" ? undefined : activeSession.workspacePath),
        );
      // Bulk and single archive share one undo slot so the entry point never
      // changes whether the action can be taken back (UX-01 / ④).
      offerArchiveUndo(archivedRefs, `项目「${project.label}」的 ${archivedRefs.length} 条聊天`);
    } finally {
      setProjectActionBusy(false);
    }
  };
  const handleRemoveProject = async (project: SidebarProjectGroup) => {
    const workspacePaths = data.workspaces
      .filter((workspace) => project.workspacePaths.has(workspace.path) && !workspace.temporary)
      .map((workspace) => workspace.path);
    if (
      projectActionBusy ||
      workspacePaths.length === 0 ||
      !(await requestConfirm({
        title: `从 Pico 移除项目「${project.label}」？`,
        body: "项目文件和聊天记录会保留，重新添加文件夹后可继续使用。",
        confirmLabel: "移除",
        tone: "danger",
      }))
    )
      return;
    setProjectActionBusy(true);
    try {
      for (const workspacePath of workspacePaths) {
        if (!(await actions.unregisterWorkspace(workspacePath))) return;
        if (routeWorkspacePath === workspacePath) navigate(newSessionHref());
      }
    } finally {
      setProjectActionBusy(false);
    }
  };
  const handleDeleteSession = useCallback(
    async (session: SessionView) => {
      const confirmed = await requestConfirm({
        title: `永久删除「${session.title}」？`,
        body: "会话记录与运行历史将一并删除，无法恢复。",
        confirmLabel: "删除",
        tone: "danger",
      });
      if (!confirmed) return;
      const deleted = await actions.deleteSession({
        workspacePath: session.workspacePath,
        sessionId: session.id,
      });
      if (deleted) {
        removePersistentDraft(
          workspaceSessionKey({ workspacePath: session.workspacePath, sessionId: session.id }),
        );
      }
      if (
        deleted &&
        isActiveWorkspaceSession(
          { workspacePath: session.workspacePath, sessionId: session.id },
          location.pathname,
          location.search,
        )
      ) {
        navigate(newSessionHref(session.workspacePath));
      }
    },
    [actions, location.pathname, location.search, navigate],
  );
  return (
    <AstryxAppShell
      variant="surface"
      contentPadding={0}
      mobileNav={{ breakpoint: "none", hasToggle: false }}
      sideNav={
        settingsRoute ? (
          <SettingsSidebar workspacePath={navigationWorkspacePath} onKeyDown={handleNavKeys} />
        ) : (
          <aside
            className={`sidebar ${sidebarCollapsed ? "sidebar--collapsed" : ""}`}
            onKeyDown={handleNavKeys}
          >
            <div className="sidebar__header">
              {preview && <span className="preview-dot" title="视觉预览模式" />}
              <AstryxButton
                label="搜索任务"
                variant="ghost"
                className="sidebar__collapse sidebar__search"
                aria-label="搜索任务"
                tooltip="搜索任务 · ⌘K / Ctrl+K"
                onClick={() => setSearchOpen(true)}
              >
                <Search aria-hidden="true" />
              </AstryxButton>
              {data.approvals.length + data.prompts.length > 0 ? (
                <span
                  className="sidebar-pending-count"
                  aria-label={`${data.approvals.length + data.prompts.length} 项待处理`}
                  title="有待处理的审批或提问，请到对应会话查看"
                >
                  {data.approvals.length + data.prompts.length}
                </span>
              ) : null}
              <AstryxButton
                label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
                variant="ghost"
                className="sidebar__collapse"
                aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
                tooltip={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
                onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
              >
                {sidebarCollapsed ? (
                  <PanelLeftOpen aria-hidden="true" />
                ) : (
                  <PanelLeftClose aria-hidden="true" />
                )}
              </AstryxButton>
            </div>
            <Link
              className="sidebar-new-task"
              to={newSessionHref()}
              data-nav-link
              aria-label="新任务"
            >
              <Plus aria-hidden="true" />
              <span>新任务</span>
              <kbd className="sidebar-shortcut">
                {navigator.platform.startsWith("Mac") ? "⌘ N" : "Ctrl+N"}
              </kbd>
            </Link>
            <div className="sidebar__body">
              <NavLink
                className={({ isActive }) => `nav-link ${isActive ? "is-active" : ""}`}
                to="/sessions"
                end
                aria-label="全部任务"
                data-nav-link
              >
                <List aria-hidden="true" />
                <span className="sidebar__label">全部任务</span>
              </NavLink>
              <Link
                className="nav-link"
                to="/extensions/skills"
                aria-label="扩展"
                data-nav-link
                onClick={() =>
                  window.sessionStorage.setItem(
                    "pico.settings-return-to",
                    `${location.pathname}${location.search}`,
                  )
                }
              >
                <Box aria-hidden="true" />
                <span className="sidebar__label">扩展</span>
              </Link>
              <SidebarNav
                items={primaryNav}
                label="主要导航"
                workspacePath={navigationWorkspacePath}
              />
              <SidebarTasks
                sessions={data.sessions}
                workspaces={data.workspaces}
                runs={data.runs}
                approvals={data.approvals}
                prompts={data.prompts}
                activeWorkspacePath={data.workspacePath}
                busy={Boolean(busy) || projectActionBusy}
                onArchiveSession={handleArchiveSession}
                onDeleteSession={handleDeleteSession}
                onPinSession={handlePinSession}
                onArchiveProject={handleArchiveProject}
                onRemoveProject={handleRemoveProject}
              />
            </div>
            <div className="sidebar__footer">
              <NavLink
                to="/settings"
                data-nav-link
                aria-label="设置"
                className={({ isActive }) => `nav-link ${isActive ? "is-active" : ""}`}
                onClick={() =>
                  window.sessionStorage.setItem(
                    "pico.settings-return-to",
                    `${location.pathname}${location.search}`,
                  )
                }
              >
                <Settings aria-hidden="true" />
                <span className="sidebar__label">设置</span>
              </NavLink>
            </div>
          </aside>
        )
      }
      className={`app-shell pico-astryx-shell ${!settingsRoute && sidebarCollapsed ? "is-sidebar-collapsed" : ""} ${settingsRoute ? "is-settings-route" : ""}`}
    >
      <TaskSearchDialog
        open={searchOpen}
        onOpenChange={setSearchOpen}
        sessions={data.sessions}
        workspaces={data.workspaces}
        onSelect={(session) => {
          setSearchOpen(false);
          navigate(sessionHref({ workspacePath: session.workspacePath, sessionId: session.id }));
        }}
      />
      <div
        className={`workspace-frame ${immersiveRoute ? "workspace-frame--immersive" : ""} ${conversationRoute ? "workspace-frame--conversation" : ""} ${message ? "has-toast" : ""} ${hasPendingSends ? "has-pending-send" : ""}`}
      >
        {!immersiveRoute && (
          <header className="titlebar">
            <div>
              <span className="titlebar__context">
                {routeWorkspacePath
                  ? workspaceDisplayName(routeWorkspacePath, routeWorkspace)
                  : "全部项目"}
              </span>
              <h1>{pageTitle}</h1>
            </div>
            <div className="titlebar__actions">
              {preview && <PreviewBadge />}
              <Link className="button button--primary" to={newSessionHref()}>
                <Plus aria-hidden="true" size={16} /> 新任务
              </Link>
            </div>
          </header>
        )}
        <PendingSendList runtime={runtime} />
        {message &&
          !message.startsWith("Legacy session-centric (JSONL) workspace storage exists:") && (
            <div className="toast" role={messageKind === "error" ? "alert" : "status"}>
              <span>{message}</span>
              <AstryxButton
                label="关闭提示"
                variant="ghost"
                className="toast__dismiss"
                aria-label="关闭提示"
                onClick={actions.dismissMessage}
              >
                <X aria-hidden="true" size={14} />
              </AstryxButton>
            </div>
          )}
        <div
          ref={pageRef}
          className={`page ${conversationRoute ? "page--conversation" : ""}`}
          id="main-content"
          tabIndex={-1}
        >
          <Outlet />
        </div>
      </div>
    </AstryxAppShell>
  );
}

function SettingsSidebar({
  workspacePath,
  onKeyDown,
}: {
  readonly workspacePath?: string | undefined;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const groups = useMemo(() => filterSettingsNavigationGroups(query), [query]);
  const openFirstMatch = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter" || !normalizedQuery) return;
    const first = event.currentTarget
      .closest("aside")
      ?.querySelector<HTMLAnchorElement>(".settings-nav-group a[data-nav-link]");
    if (!first) return;
    event.preventDefault();
    first.click();
  };
  const returnTo = window.sessionStorage.getItem("pico.settings-return-to");
  const returnHref =
    returnTo?.startsWith("/") && !returnTo.startsWith("/settings")
      ? returnTo
      : newSessionHref(workspacePath);
  const iconByKind = {
    general: Settings,
    workspaces: Folder,
    models: BrainCircuit,
    subagents: Network,
    memory: BrainCircuit,
    skills: WandSparkles,
    mcp: Network,
    usage: Gauge,
    data: Box,
    externalTasks: Download,
    system: ShieldCheck,
    mobile: Network,
  } as const;
  return (
    <aside className="sidebar settings-sidebar" onKeyDown={onKeyDown}>
      <Link
        className="settings-sidebar__back"
        to={returnHref}
        data-nav-link
        onClick={() => window.sessionStorage.removeItem("pico.settings-return-to")}
      >
        <ArrowLeft aria-hidden="true" />
        <span>返回 Pico</span>
      </Link>

      <label className="settings-sidebar__search">
        <Search aria-hidden="true" size={14} />
        <input
          type="search"
          value={query}
          autoFocus
          placeholder="搜索设置…"
          aria-label="搜索设置"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={openFirstMatch}
        />
      </label>

      <div className="settings-sidebar__body">
        {groups.length === 0 && <p className="settings-sidebar__empty">没有匹配的设置</p>}
        {groups.map((group) => (
          <nav key={group.label} className="settings-nav-group" aria-label={group.label}>
            <span>{group.label}</span>
            {group.items.map((item) => {
              const Icon = iconByKind[item.kind];
              const href =
                "scoped" in item && item.scoped && workspacePath
                  ? workspaceHref(item.to, workspacePath)
                  : item.to;
              return (
                <NavLink
                  key={item.to}
                  to={href}
                  end={"end" in item && item.end}
                  data-nav-link
                  className={({ isActive }) => `nav-link ${isActive ? "is-active" : ""}`}
                >
                  <Icon aria-hidden="true" />
                  <span>{item.label}</span>
                </NavLink>
              );
            })}
          </nav>
        ))}
      </div>
    </aside>
  );
}

function SidebarTasks({
  sessions,
  workspaces,
  runs,
  approvals,
  prompts,
  activeWorkspacePath,
  busy,
  onArchiveSession,
  onDeleteSession,
  onPinSession,
  onArchiveProject,
  onRemoveProject,
}: {
  readonly sessions: readonly SessionView[];
  readonly workspaces: readonly WorkspaceView[];
  readonly runs: readonly RunView[];
  readonly approvals: readonly ApprovalView[];
  readonly prompts: readonly PromptView[];
  readonly activeWorkspacePath?: string | undefined;
  readonly busy: boolean;
  readonly onArchiveSession: (session: SessionView) => void;
  readonly onDeleteSession: (session: SessionView) => void;
  readonly onPinSession: (session: SessionView) => void;
  readonly onArchiveProject: (project: SidebarProjectGroup) => Promise<void>;
  readonly onRemoveProject: (project: SidebarProjectGroup) => Promise<void>;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [grouping, setGrouping] = useState<SidebarTaskGrouping>(() =>
    window.localStorage.getItem("pico.sidebar-task-grouping") === "time" ? "time" : "project",
  );
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const [openProjectMenu, setOpenProjectMenu] = useState<string>();
  useEffect(() => {
    window.localStorage.setItem("pico.sidebar-task-grouping", grouping);
  }, [grouping]);
  const visibleSessions = sortSidebarTasks(
    sessions.filter((session) => session.status !== "archived"),
  );
  const groupedProjects = new Map<string, SidebarProjectGroup>();
  for (const session of visibleSessions) {
    const workspace = workspaces.find((candidate) => candidate.path === session.workspacePath);
    const projectId = session.projectId !== undefined ? session.projectId : workspace?.projectId;
    const unassigned = workspace?.temporary === true || projectId === null;
    const key = unassigned
      ? "unassigned"
      : projectId
        ? `project:${projectId}`
        : `workspace:${session.workspacePath}`;
    let group = groupedProjects.get(key);
    if (!group) {
      group = {
        key,
        label: unassigned
          ? TEMPORARY_WORKSPACE_GROUP_LABEL
          : (session.projectName ??
            workspace?.projectName ??
            workspace?.name ??
            workspaceName(session.workspacePath)),
        git: workspace?.mode === "git",
        workspacePaths: new Set(),
        sessions: [],
      };
      groupedProjects.set(key, group);
    }
    group.workspacePaths.add(session.workspacePath);
    group.sessions.push(session);
  }
  for (const workspace of workspaces) {
    if (!workspace.registered || workspace.temporary || workspace.projectId === null) continue;
    const key = workspace.projectId
      ? `project:${workspace.projectId}`
      : `workspace:${workspace.path}`;
    let group = groupedProjects.get(key);
    if (!group) {
      group = {
        key,
        label: workspace.projectName ?? workspace.name,
        git: workspace.mode === "git",
        workspacePaths: new Set(),
        sessions: [],
      };
      groupedProjects.set(key, group);
    }
    group.workspacePaths.add(workspace.path);
  }
  const groups = [...groupedProjects.values()];
  const renderSession = (session: SessionView, nested = false, workspaceLabel?: string) => {
    const workspace = workspaces.find((candidate) => candidate.path === session.workspacePath);
    const sessionRuns = runs.filter(
      (run) => run.workspacePath === session.workspacePath && run.sessionId === session.id,
    );
    const sessionRunIds = new Set(sessionRuns.map((run) => run.id));
    const hasPendingInteraction =
      activeWorkspacePath === session.workspacePath &&
      (approvals.some(
        (approval) =>
          sessionRunIds.has(approval.runId) &&
          (!approval.sessionId || approval.sessionId === session.id),
      ) ||
        prompts.some((prompt) => sessionRunIds.has(prompt.runId)));
    return (
      <SidebarSessionRow
        key={workspaceSessionKey({ workspacePath: session.workspacePath, sessionId: session.id })}
        session={session}
        nested={nested}
        workspaceLabel={
          workspaceLabel ??
          (!nested && workspace?.temporary ? TEMPORARY_WORKSPACE_GROUP_LABEL : undefined)
        }
        running={sessionRuns.some((run) => !isTerminalRun(run.status))}
        hasPendingInteraction={hasPendingInteraction}
        busy={busy}
        onArchive={onArchiveSession}
        onDelete={onDeleteSession}
        onPin={onPinSession}
      />
    );
  };

  return (
    <section className="sidebar-tasks" aria-labelledby="sidebar-tasks-title">
      <div className="sidebar-section-heading">
        <span id="sidebar-tasks-title">任务</span>
        <div className="sidebar-task-grouping" role="group" aria-label="任务分组方式">
          <AstryxButton
            label="按时间分组"
            variant="ghost"
            className={grouping === "time" ? "is-active" : ""}
            aria-pressed={grouping === "time"}
            onClick={() => setGrouping("time")}
          >
            时间
          </AstryxButton>
          <AstryxButton
            label="按项目分组"
            variant="ghost"
            className={grouping === "project" ? "is-active" : ""}
            aria-pressed={grouping === "project"}
            onClick={() => setGrouping("project")}
          >
            项目
          </AstryxButton>
        </div>
      </div>
      {(grouping === "time" ? visibleSessions.length === 0 : groups.length === 0) ? (
        <p className="sidebar-tasks__empty">发送第一条消息后，任务会出现在这里。</p>
      ) : grouping === "time" ? (
        <div className="sidebar-recent-sessions">
          {visibleSessions.map((session) => renderSession(session))}
        </div>
      ) : (
        groups.map((group) => {
          const projectWorkspaces = workspaces.filter(
            (workspace) => group.workspacePaths.has(workspace.path) && !workspace.temporary,
          );
          const primaryWorkspace =
            projectWorkspaces.find((workspace) => workspace.name === group.label) ??
            projectWorkspaces[0];
          const running = runs.some(
            (run) => group.workspacePaths.has(run.workspacePath) && !isTerminalRun(run.status),
          );
          return (
            <div className="sidebar-project" key={group.key}>
              <div className="sidebar-project__row">
                <AstryxButton
                  label={group.label}
                  variant="ghost"
                  className="sidebar-project__header"
                  aria-expanded={!collapsedProjects.has(group.key)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setOpenProjectMenu(group.key);
                  }}
                  onClick={() =>
                    setCollapsedProjects((current) => {
                      const next = new Set(current);
                      if (next.has(group.key)) next.delete(group.key);
                      else next.add(group.key);
                      return next;
                    })
                  }
                >
                  {group.git ? <FolderGit2 aria-hidden="true" /> : <Folder aria-hidden="true" />}
                  <span>{group.label}</span>
                  <small>{group.sessions.length}</small>
                  <ChevronDown aria-hidden="true" />
                </AstryxButton>
                <DropdownMenu
                  className="pico-sidebar-menu"
                  button={{
                    label: `项目操作 ${group.label}`,
                    icon: <MoreHorizontal aria-hidden="true" />,
                    isIconOnly: true,
                    variant: "ghost",
                    className: "pico-sidebar-menu-trigger sidebar-project__menu-trigger",
                  }}
                  isMenuOpen={openProjectMenu === group.key}
                  onOpenChange={(open) => setOpenProjectMenu(open ? group.key : undefined)}
                  hasChevron={false}
                  menuWidth={168}
                  alignment="end"
                  presentation="popover"
                >
                  <DropdownMenuItem
                    icon={<BrainCircuit aria-hidden="true" />}
                    label="查看项目记忆"
                    onClick={() => {
                      window.sessionStorage.setItem(
                        "pico.settings-return-to",
                        `${location.pathname}${location.search}${location.hash}`,
                      );
                      navigate(
                        primaryWorkspace
                          ? workspaceHref("/settings/memory", primaryWorkspace.path)
                          : "/settings/memory?scope=unassigned",
                      );
                    }}
                  />
                  <DropdownMenuItem
                    icon={<Archive aria-hidden="true" />}
                    label="归档聊天"
                    description={running ? SESSION_ARCHIVE_RUNNING_HINT : undefined}
                    isDisabled={busy || running || group.sessions.length === 0}
                    onClick={() => void onArchiveProject(group)}
                  />
                  {group.key !== "unassigned" && projectWorkspaces.length > 0 && (
                    <DropdownMenuItem
                      icon={<Trash2 aria-hidden="true" />}
                      label="移除项目"
                      description={running ? "有聊天正在运行，结束后可移除" : undefined}
                      variant="destructive"
                      isDisabled={busy || running}
                      onClick={() => void onRemoveProject(group)}
                    />
                  )}
                </DropdownMenu>
                <AstryxButton
                  label={`新建任务 ${group.label}`}
                  tooltip="新建任务"
                  icon={<SquarePen aria-hidden="true" />}
                  isIconOnly
                  variant="ghost"
                  className="pico-sidebar-menu-trigger sidebar-project__new-task"
                  isDisabled={busy}
                  onClick={() => navigate(newSessionHref(primaryWorkspace?.path))}
                />
              </div>
              {!collapsedProjects.has(group.key) && (
                <div className="sidebar-project__sessions">
                  {group.sessions.map((session) => {
                    const workspace = workspaces.find(
                      (candidate) => candidate.path === session.workspacePath,
                    );
                    const workspaceLabel =
                      group.workspacePaths.size > 1 && workspace?.temporary !== true
                        ? (workspace?.name ?? workspaceName(session.workspacePath))
                        : undefined;
                    return renderSession(session, true, workspaceLabel);
                  })}
                </div>
              )}
            </div>
          );
        })
      )}
    </section>
  );
}

function SidebarSessionRow({
  session,
  nested = false,
  workspaceLabel,
  running,
  hasPendingInteraction,
  busy,
  onArchive,
  onDelete,
  onPin,
}: {
  readonly session: SessionView;
  readonly nested?: boolean;
  readonly workspaceLabel?: string | undefined;
  readonly running: boolean;
  readonly hasPendingInteraction: boolean;
  readonly busy: boolean;
  readonly onArchive: (session: SessionView) => void;
  readonly onDelete: (session: SessionView) => void;
  readonly onPin: (session: SessionView) => void;
}) {
  const location = useLocation();
  const sessionRef = { workspacePath: session.workspacePath, sessionId: session.id };
  const active = isActiveWorkspaceSession(sessionRef, location.pathname, location.search);
  const archiveSession = () => onArchive(session);
  const deleteSession = () => onDelete(session);
  const pinSession = () => onPin(session);
  return (
    <div className={`sidebar-session-row ${nested ? "is-nested" : ""}`}>
      <NavLink
        className={() =>
          `sidebar-task-link ${active ? "is-active" : ""} ${session.pinned ? "is-pinned" : ""}`
        }
        to={sessionHref(sessionRef)}
        data-nav-link
      >
        <span
          className={`sidebar-task-link__status ${running && !hasPendingInteraction ? "is-running" : ""}`}
          style={hasPendingInteraction ? { background: "#d97706" } : undefined}
          aria-label={
            hasPendingInteraction
              ? "等待审批或回答"
              : running
                ? "运行中"
                : session.pinned
                  ? "已置顶"
                  : "会话"
          }
        />
        <span title={workspaceLabel ? `${workspaceLabel} · ${session.title}` : session.title}>
          {workspaceLabel ? `${workspaceLabel} · ${session.title}` : session.title}
        </span>
        <time dateTime={new Date(session.updatedAt).toISOString()}>
          {formatRelative(session.updatedAt)}
        </time>
      </NavLink>
      <DropdownMenu
        className="pico-sidebar-menu"
        button={{
          label: `更多操作 ${session.title}`,
          icon: <MoreHorizontal aria-hidden="true" />,
          isIconOnly: true,
          variant: "ghost",
          className: "pico-sidebar-menu-trigger",
        }}
        hasChevron={false}
        menuWidth={168}
        alignment="end"
        presentation="popover"
      >
        <DropdownMenuItem
          icon={<Archive aria-hidden="true" />}
          label="归档"
          description={running ? SESSION_ARCHIVE_RUNNING_HINT : undefined}
          isDisabled={busy || running}
          onClick={archiveSession}
        />
        <DropdownMenuItem
          icon={<Trash2 aria-hidden="true" />}
          label="删除"
          description={running ? "运行中的会话不能删除" : undefined}
          variant="destructive"
          isDisabled={busy || running}
          onClick={deleteSession}
        />
        <DropdownMenuItem
          icon={<Pin aria-hidden="true" />}
          label={session.pinned ? "取消置顶" : "置顶"}
          isDisabled={busy}
          onClick={pinSession}
        />
      </DropdownMenu>
    </div>
  );
}

function SidebarNav({
  items,
  label,
  caption,
  workspacePath,
}: {
  readonly items: readonly {
    readonly to: string;
    readonly label: string;
    readonly icon: typeof Home;
    readonly end?: boolean;
    readonly scoped?: boolean;
  }[];
  readonly label: string;
  readonly caption?: string;
  readonly workspacePath?: string | undefined;
}) {
  return (
    <nav className="sidebar-nav" aria-label={label}>
      {caption && <span className="sidebar-nav__caption">{caption}</span>}
      {items.map(({ to, label: itemLabel, icon: Icon, end, scoped }) => (
        <NavLink
          key={to}
          to={scoped && workspacePath ? workspaceHref(to, workspacePath) : to}
          {...(end === undefined ? {} : { end })}
          data-nav-link
          aria-label={itemLabel}
          className={({ isActive }) => `nav-link ${isActive ? "is-active" : ""}`}
        >
          <Icon aria-hidden="true" />
          <span>{itemLabel}</span>
        </NavLink>
      ))}
    </nav>
  );
}

function routeTitle(pathname: string): string {
  if (pathname === "/task/new") return "新任务";
  if (pathname.startsWith("/session/")) return "会话";
  if (pathname.startsWith("/extensions")) return "扩展";
  if (pathname.startsWith("/settings")) return "设置";
  return (
    (
      {
        "/sessions": "会话",
        "/automations": "定时任务",
        "/review": "更改审阅",
      } as Readonly<Record<string, string>>
    )[pathname] ?? "Pico"
  );
}
