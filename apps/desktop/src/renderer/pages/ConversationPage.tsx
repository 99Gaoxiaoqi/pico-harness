import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useRuntime } from "../runtime-context.js";
import { TrustWorkspace } from "../workspace-access.js";
import { newSessionHref, workspacePathFromSearch } from "../workspace-session.js";
import {
  readPersistentDraft,
  usePersistentDraft,
  writePersistentDraft,
} from "../conversation/usePersistentDraft.js";
import { useFileDraft } from "../conversation/useFileDraft.js";
import { getComposerResources } from "../conversation/composer-references.js";
import { useTaskExperience } from "../useTaskExperience.js";
import { useExperienceLedger } from "../useExperienceLedger.js";
import { useDesktopCommands } from "../conversation/useDesktopCommands.js";
import { ConversationSurface } from "../conversation/ConversationSurface.js";
import type { ConversationComposerHandle } from "../conversation/ConversationComposer.js";
import type { ComposerBehavior } from "../conversation/types.js";
import { SessionWorkbarLayout } from "../workbar/index.js";
import { ConversationPageComposer } from "../conversation/ConversationPageComposer.js";
import { ConversationPageHeader } from "../conversation/ConversationPageHeader.js";
import { ConversationPageTranscript } from "../conversation/ConversationPageTranscript.js";
import { useConversationApproval } from "../conversation/useConversationApproval.js";
import { useConversationGoalController } from "../conversation/useConversationGoalController.js";
import { useConversationItemInspector } from "../conversation/useConversationItemInspector.js";
import { useConversationModeControls } from "../conversation/useConversationModeControls.js";
import { useConversationPageModel } from "../conversation/useConversationPageModel.js";
import { useConversationQuoting } from "../conversation/useConversationQuoting.js";
import { useConversationSubmission } from "../conversation/useConversationSubmission.js";
import { useConversationWorkbar } from "../conversation/useConversationWorkbar.js";
import type { DesktopCommandController } from "../conversation/useDesktopCommands.js";

export function NewTaskPage() {
  const { data, actions } = useRuntime();
  const location = useLocation();
  const workspacePath = workspacePathFromSearch(location.search);
  const workspace = data.workspaces.find((candidate) => candidate.path === workspacePath);

  useEffect(() => {
    if (workspacePath && workspace && data.workspacePath !== workspacePath) {
      void actions.selectWorkspace(workspacePath);
    }
    return undefined;
  }, [actions, data.workspacePath, workspace, workspacePath]);

  if (workspacePath && !workspace) {
    return <Navigate replace to="/task/new" />;
  }
  if (workspacePath && workspace && data.workspacePath === workspacePath && !data.trusted) {
    return <TrustWorkspace workspacePath={workspacePath} />;
  }
  return <ConversationPage />;
}

export function ConversationPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const page = useConversationPageModel(runtime);
  const fileDraft = useFileDraft(page.draftKey);
  const {
    value: draft,
    update: handleDraftChange,
    clear: clearDraft,
    clearIfUnchanged,
  } = usePersistentDraft(page.draftKey);
  const composerInputRef = useRef<ConversationComposerHandle>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [modelOpenRequest, setModelOpenRequest] = useState(0);
  const [behavior, setBehavior] = useState<ComposerBehavior>("steer");

  const experience = useTaskExperience(runtime, {
    workspacePath: page.workspacePath,
    sessionId: page.sessionId,
    enabled: Boolean(page.sessionRef),
    refreshKey: `${page.activeRun?.id ?? "idle"}:${page.activeRun?.status ?? "idle"}`,
  });
  const ledger = useExperienceLedger(runtime, {
    workspacePath: page.workspacePath,
    sessionId: page.sessionId,
    enabled: Boolean(page.sessionRef),
    refreshKey: `${page.activeRun?.id ?? "idle"}:${page.activeRun?.status ?? "idle"}`,
  });
  const inspector = useConversationItemInspector({
    workspacePath: page.workspacePath,
    sessionId: page.sessionId,
    sessionRef: page.sessionRef,
  });
  const quoting = useConversationQuoting({ draft, composerInputRef });
  const commandsRef = useRef<DesktopCommandController | null>(null);
  const commandBridge = useMemo<Pick<DesktopCommandController, "pending" | "execute">>(
    () => ({
      get pending() {
        return commandsRef.current?.pending ?? false;
      },
      execute: (text) => commandsRef.current?.execute(text) ?? Promise.resolve(false),
    }),
    [],
  );
  const submission = useConversationSubmission({
    runtime,
    model: page,
    draft,
    handleDraftChange,
    clearIfUnchanged,
    fileDraft,
    composerResources: getComposerResources(runtime.data, page.workspacePath),
    composerInputRef,
    commands: commandBridge,
  });
  const commands = useDesktopCommands({
    runtime,
    workspacePath: page.workspacePath,
    sessionId: page.sessionId,
    running: Boolean(page.activeRun),
    initialSettings: page.newTaskSettings,
    draft,
    onConsumeDraft: clearDraft,
    onInitialSettings: page.updateNewTaskSettings,
    onOpenGoal: () => goalControls.openDialog(),
    onGoalControl: (input) => goalControls.control(input),
    onOpenModel: () => setModelOpenRequest((value) => value + 1),
    onOpenControl: (target) => composerInputRef.current?.openControl(target) ?? false,
    onOpenResource: (kind) => composerInputRef.current?.openResources(kind),
    onDraftChange: handleDraftChange,
    blocked: Boolean(page.pendingPrompt || page.pendingApproval),
  });
  commandsRef.current = commands;
  const goalControls = useConversationGoalController({
    runtime,
    page,
    submission,
    draft,
    clearDraft,
  });
  const workbar = useConversationWorkbar({
    draftKey: page.draftKey,
    workspacePath: page.workspacePath,
    sessionId: page.sessionId,
    sessionRef: page.sessionRef,
    session: page.session,
    runtime,
    inspector: inspector.inspector,
    inspectorTab: inspector.inspectorTab,
    setInspectorTab: inspector.setInspectorTab,
    quoteIntoMainComposer: quoting.quoteIntoMainComposer,
    sendRouteRef: submission.sendRouteRef,
  });
  const modes = useConversationModeControls({
    runtime,
    sessionRef: page.sessionRef,
    newTaskSettings: page.newTaskSettings,
    updateNewTaskSettings: page.updateNewTaskSettings,
    researchActive: page.researchActive,
  });
  const approval = useConversationApproval({
    runtime,
    pendingApproval: page.pendingApproval,
    sessionId: page.sessionId,
  });

  useEffect(() => {
    setEditingTitle(false);
  }, [page.sessionId, page.workspacePath]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(page.session?.title ?? "");
  }, [editingTitle, page.session?.title]);

  const changeNewTaskProject = (path: string) => {
    const targetDraftKey = `new:${path || "unbound"}`;
    if (targetDraftKey === page.draftKey) return;
    page.rememberNewTaskSettings(path || "unbound");
    const sourceDraft = readPersistentDraft(page.draftKey);
    if (sourceDraft) {
      const targetDraft = readPersistentDraft(targetDraftKey);
      writePersistentDraft(targetDraftKey, [targetDraft, sourceDraft].filter(Boolean).join("\n\n"));
      clearDraft();
    }
    fileDraft.moveTo(targetDraftKey);
    navigate(newSessionHref(path));
  };

  const chooseProjectFolder = async () => {
    const sourceDraftKey = page.draftKey;
    const path = await runtime.actions.chooseWorkspace();
    if (path && submission.sendRouteRef.current === sourceDraftKey) {
      changeNewTaskProject(path);
    }
  };

  return (
    <SessionWorkbarLayout
      state={workbar.workbar}
      enabled={Boolean(page.sessionRef)}
      showRestoreButton={false}
      launcher={workbar.workbarLauncher}
      notice={
        workbar.workbarError ? (
          <p className="session-workbar__notice" role="alert">
            {workbar.workbarError}
          </p>
        ) : undefined
      }
      presentTab={(tab) => ({
        closable: true,
        ...(tab.kind === "review" && (page.conversation?.changes?.length ?? 0) > 0
          ? { badge: page.conversation?.changes?.length ?? 0 }
          : {}),
      })}
      renderPanel={workbar.renderWorkbarPanel}
      onAction={workbar.handleWorkbarAction}
    >
      <ConversationSurface
        className="session-conversation"
        header={
          <ConversationPageHeader
            runtime={runtime}
            page={page}
            workbar={workbar}
            editingTitle={editingTitle}
            setEditingTitle={setEditingTitle}
            titleDraft={titleDraft}
            setTitleDraft={setTitleDraft}
            requestCompact={commands.requestCompact}
            setInspectorTab={inspector.setInspectorTab}
            sendRouteRef={submission.sendRouteRef}
          />
        }
        composer={
          <ConversationPageComposer
            runtime={runtime}
            page={page}
            submission={submission}
            workbar={workbar}
            modes={modes}
            goalControls={goalControls}
            commands={commands}
            fileDraft={fileDraft}
            draft={draft}
            handleDraftChange={handleDraftChange}
            behavior={behavior}
            setBehavior={setBehavior}
            modelOpenRequest={modelOpenRequest}
            composerInputRef={composerInputRef}
            ledgerDiagnostics={ledger.diagnostics}
            respondToApproval={approval.respondToApproval}
            changeNewTaskProject={changeNewTaskProject}
            chooseProjectFolder={chooseProjectFolder}
          />
        }
      >
        <ConversationPageTranscript
          runtime={runtime}
          page={page}
          experience={experience}
          ledger={ledger}
          draft={draft}
          handleDraftChange={handleDraftChange}
          composerInputRef={composerInputRef}
          beginEditingUserMessage={submission.beginEditingUserMessage}
          quoteIntoMainComposer={quoting.quoteIntoMainComposer}
          quoteIntoSideChat={workbar.quoteIntoSideChat}
          onOpenItem={inspector.openItem}
          openWorkbarTab={workbar.openWorkbarTab}
        />
      </ConversationSurface>
      {goalControls.dialog}
    </SessionWorkbarLayout>
  );
}
