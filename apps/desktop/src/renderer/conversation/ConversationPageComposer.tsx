import type { RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Folder, FolderGit2, Pencil } from "lucide-react";
import type { ExperienceDiagnostic } from "@pico/core";
import type { RuntimeStore } from "../runtime.js";
import { PendingSendNotice } from "../PendingSendNotice.js";
import { ExperienceDiagnostics } from "../ExperienceUsagePanel.js";
import { ComposerModelPicker } from "../ComposerModelPicker.js";
import { SelectField } from "../ui/primitives.js";
import { ComposerContextGauge } from "./ComposerContextGauge.js";
import { DeepResearchPanel } from "./DeepResearchPanel.js";
import { ConversationGraphBoard } from "./ConversationGraphBoard.js";
import { ConversationQueue } from "./ConversationQueue.js";
import { ConversationComposer, type ConversationComposerHandle } from "./ConversationComposer.js";
import { ConversationInteractionSlot } from "./ConversationInteractionSlot.js";
import type { ComposerBehavior } from "./conversation-types.js";
import type { ConversationPageModel } from "./useConversationPageModel.js";
import type { ConversationSubmission } from "./useConversationSubmission.js";
import type { ConversationWorkbar } from "./useConversationWorkbar.js";
import type { ConversationModeControls } from "./useConversationModeControls.js";
import type { ConversationGoalController } from "./ConversationGoalControls.js";
import type { DesktopCommandController } from "./useDesktopCommands.js";
import { isDesktopCommandInput } from "./useDesktopCommands.js";
import type { FileDraftState } from "./useFileDraft.js";
import { getComposerResources } from "./composer-references.js";
import { sessionHref, workspaceDisplayName } from "../workspace-session.js";

const CHOOSE_PROJECT_OPTION_VALUE = "__choose-project__";

const REASONING_LEVEL_LABELS: Readonly<Record<string, string>> = {
  off: "关闭",
  minimal: "最少",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "更高",
  max: "最高",
};

export interface ConversationPageComposerProps {
  readonly runtime: RuntimeStore;
  readonly page: ConversationPageModel;
  readonly submission: ConversationSubmission;
  readonly workbar: ConversationWorkbar;
  readonly modes: ConversationModeControls;
  readonly goalControls: ConversationGoalController;
  readonly commands: DesktopCommandController;
  readonly fileDraft: FileDraftState;
  readonly draft: string;
  readonly handleDraftChange: (value: string) => void;
  readonly behavior: ComposerBehavior;
  readonly setBehavior: (value: ComposerBehavior) => void;
  readonly modelOpenRequest: number;
  readonly composerInputRef: RefObject<ConversationComposerHandle | null>;
  readonly ledgerDiagnostics: readonly ExperienceDiagnostic[];
  readonly respondToApproval: (
    decision:
      | "allow_once"
      | "allow_session"
      | "deny"
      | "execute"
      | "continue_editing"
      | "reject_exit"
      | "resume_execution"
      | "cancel_execution"
      | "replan_execution",
    feedback?: string,
  ) => void;
  readonly changeNewTaskProject: (path: string) => void;
  readonly chooseProjectFolder: () => Promise<void>;
}

export function ConversationPageComposer({
  runtime,
  page,
  submission,
  workbar,
  modes,
  goalControls,
  commands,
  fileDraft,
  draft,
  handleDraftChange,
  behavior,
  setBehavior,
  modelOpenRequest,
  composerInputRef,
  ledgerDiagnostics,
  respondToApproval,
  changeNewTaskProject,
  chooseProjectFolder,
}: ConversationPageComposerProps) {
  const navigate = useNavigate();
  const { data, actions, busy, preview } = runtime;
  const {
    workspacePath,
    sessionId,
    sessionRef,
    conversationKey,
    conversation,
    activeRun,
    pendingSend,
    pendingResearchSend,
    researchActive,
    composerReady,
    composerModelRouteId,
    composerProvider,
    newTaskModelRoutes,
    newTaskSettings,
    newTaskReasoningLevels,
    usingOpenCodeFree,
    composerStatus,
    graphParentId,
    workspace,
    projectWorkspaceOptions,
    workspaceLabel,
    pendingApproval,
    pendingPrompt,
    session,
    legacyStorageBlocked,
    workspaceReady,
  } = page;
  const {
    editingUserMessage,
    preparingSend,
    referenceError,
    filesDisabledReason,
    draftReferences,
    submit,
    implementResearch,
    cancelEditingUserMessage,
  } = submission;
  const { openWorkbarTab } = workbar;

  return (
    <>
      {researchActive && !preview && (
        <DeepResearchPanel
          key={conversationKey ?? workspacePath}
          workspacePath={workspacePath}
          {...(sessionId ? { sessionId } : {})}
          refreshKey={`${activeRun?.id ?? "idle"}:${activeRun?.status ?? "idle"}:${conversation?.items.length ?? 0}`}
          busy={Boolean(activeRun) || Boolean(busy) || Boolean(pendingResearchSend)}
          onOpenArtifacts={() => openWorkbarTab("files")}
          onImplement={implementResearch}
          onStarter={handleDraftChange}
        />
      )}
      {pendingResearchSend && <PendingSendNotice runtime={runtime} entry={pendingResearchSend} />}
      {sessionRef && !graphParentId && !preview && (
        <ConversationGraphBoard
          key={conversationKey}
          workspacePath={workspacePath}
          sessionId={sessionRef.sessionId}
          enabled={
            conversation?.settings?.orchestrationMode === "graph" ||
            conversation?.settings?.orchestrationMode === "swarm"
          }
          refreshKey={`${activeRun?.id ?? "idle"}:${activeRun?.status ?? "idle"}:${conversation?.items.length ?? 0}`}
          onDetails={() => openWorkbarTab("graph")}
          onOpenSession={(childSessionId) =>
            navigate(
              `${sessionHref({ workspacePath, sessionId: childSessionId })}&graphParent=${encodeURIComponent(sessionRef.sessionId)}`,
            )
          }
        />
      )}
      {goalControls.statusBar && (
        <div className="conversation-composer-region conversation-goal-region">
          {goalControls.statusBar}
        </div>
      )}
      {pendingPrompt || pendingApproval ? (
        <ConversationInteractionSlot
          prompt={pendingPrompt}
          approval={pendingPrompt ? undefined : pendingApproval}
          busy={busy === "approval" || busy === "prompt"}
          onApprovalDecision={respondToApproval}
          onPromptAnswer={(answer) => {
            if (pendingPrompt) void actions.respondPrompt(pendingPrompt.id, answer);
          }}
          onStop={activeRun ? () => void actions.stopRun(activeRun.id) : undefined}
        />
      ) : graphParentId ? (
        <div className="conversation-composer-region conversation-graph-child-notice">
          子任务由主任务调度。
          <Link to={sessionHref({ workspacePath, sessionId: graphParentId })}>
            返回主任务继续对话
          </Link>
        </div>
      ) : (
        <div className="conversation-composer-region">
          {sessionRef && conversation?.queuedInputs?.length ? (
            <ConversationQueue
              actions={actions}
              disabled={Boolean(busy) || session?.status === "archived"}
              items={conversation.queuedInputs}
              sessionRef={sessionRef}
              runId={activeRun?.status === "cancelling" ? undefined : activeRun?.id}
              steerSupported={Boolean(runtime.queueSteerSupported)}
            />
          ) : null}
          {!composerModelRouteId && (
            <p className="conversation-model-notice">
              请先配置模型连接。<Link to="/settings/models">添加连接</Link>
            </p>
          )}
          {usingOpenCodeFree && (
            <p className="conversation-model-notice">
              此 OpenCode 免费模型仅限 OpenCode 客户端使用，Pico 无法发送请求。
              <Link to="/settings/models">先添加连接，再返回会话切换模型</Link>
            </p>
          )}
          {commands.feedback}
          {pendingSend && <PendingSendNotice runtime={runtime} entry={pendingSend} />}
          {referenceError && (
            <p role="alert" className="conversation-model-notice">
              {referenceError}
            </p>
          )}
          {editingUserMessage && (
            <div className="conversation-editing-banner" role="status">
              <span className="conversation-editing-banner__label">
                <Pencil aria-hidden="true" />
                正在修改已发送消息 · 发送后创建新版本
              </span>
              <button type="button" disabled={preparingSend} onClick={cancelEditingUserMessage}>
                取消
              </button>
            </div>
          )}
          <ConversationComposer
            commands={commands.suggestions}
            resources={getComposerResources(data, workspacePath)}
            inputRef={composerInputRef}
            value={draft}
            overlay={
              ledgerDiagnostics.length > 0 ? (
                <ExperienceDiagnostics diagnostics={ledgerDiagnostics} />
              ) : undefined
            }
            files={fileDraft.files}
            fileValidationErrors={fileDraft.validationErrors}
            onFilesAdd={fileDraft.add}
            onFileRemove={fileDraft.remove}
            filesDisabledReason={filesDisabledReason}
            onValueChange={handleDraftChange}
            onSubmit={(value) => void submit(value.text, value.behavior)}
            status={composerStatus}
            startedAt={activeRun?.startedAt}
            behavior={behavior}
            onBehaviorChange={setBehavior}
            busy={preparingSend || commands.pending || busy === "send-message"}
            disabled={Boolean(conversation?.loadError)}
            submitDisabled={
              editingUserMessage
                ? Boolean(pendingSend) || !sessionRef
                : !draftReferences.references.length && isDesktopCommandInput(draft)
                  ? false
                  : Boolean(pendingSend) ||
                    !composerReady ||
                    !composerModelRouteId ||
                    usingOpenCodeFree
            }
            placeholder={
              sessionId
                ? "继续对话，或在运行中调整方向…"
                : !workspacePath
                  ? "向 Pico 发送消息…"
                  : legacyStorageBlocked
                    ? "这个项目需要先迁移旧版会话数据，请按下方提示处理"
                    : !workspaceReady
                      ? "正在准备项目…"
                      : "向 Pico 发送消息…"
            }
            statusText={
              conversation?.queuedCount ? `${conversation.queuedCount} 条消息正在排队` : undefined
            }
            onPause={activeRun ? () => void actions.pauseRun(activeRun.id) : undefined}
            onResume={activeRun ? () => void actions.resumeRun(activeRun.id) : undefined}
            onStop={activeRun ? () => void actions.stopRun(activeRun.id) : undefined}
            onSetGoal={goalControls.openDialog}
            goalDisabled={!goalControls.canSetGoal}
            onAttach={
              !researchActive ? () => composerInputRef.current?.openResources("skill") : undefined
            }
            modes={
              composerReady && (!sessionRef || conversation?.settings)
                ? {
                    researchActive,
                    onResearchChange: modes.changeResearchMode,
                    planActive:
                      (sessionRef
                        ? conversation?.settings?.collaborationMode
                        : newTaskSettings.collaborationMode) === "plan",
                    graphActive:
                      (sessionRef
                        ? conversation?.settings?.orchestrationMode
                        : newTaskSettings.orchestrationMode) === "graph",
                    disabled: Boolean(activeRun) || Boolean(busy),
                    onPlanChange: modes.changePlanMode,
                    onGraphChange: modes.changeGraphMode,
                    swarmActive:
                      (sessionRef
                        ? conversation?.settings?.orchestrationMode
                        : newTaskSettings.orchestrationMode) === "swarm",
                    onSwarmChange: (active) => modes.changeGraphMode(active, "swarm"),
                  }
                : undefined
            }
            leadingAccessory={
              <>
                {!sessionRef ? (
                  <>
                    <div className="conversation-context-option conversation-project-option">
                      <span className="conversation-sr-only">项目</span>
                      <Folder aria-hidden="true" />
                      <SelectField
                        name="workspace"
                        label="项目"
                        placeholder="无项目"
                        value={workspace?.temporary ? "" : workspacePath || ""}
                        onValueChange={(nextWorkspacePath) => {
                          if (nextWorkspacePath === CHOOSE_PROJECT_OPTION_VALUE) {
                            void chooseProjectFolder();
                            return;
                          }
                          changeNewTaskProject(nextWorkspacePath);
                        }}
                        options={[
                          ...projectWorkspaceOptions.map((workspace) => ({
                            value: workspace.path,
                            label: workspaceDisplayName(workspace.path, workspace),
                          })),
                          ...(projectWorkspaceOptions.length > 0
                            ? [{ type: "divider" as const }]
                            : []),
                          { value: CHOOSE_PROJECT_OPTION_VALUE, label: "添加项目…" },
                        ]}
                      />
                    </div>
                    {composerReady && (
                      <>
                        <ComposerModelPicker
                          openRequest={modelOpenRequest}
                          routes={newTaskModelRoutes}
                          providers={data.providerConfig.providers}
                          value={newTaskSettings.modelRouteId}
                          onChange={(modelRouteId) => page.updateNewTaskSettings({ modelRouteId })}
                          onConfigure={() => navigate("/settings/models")}
                        />

                        <div className="conversation-context-option">
                          <span className="conversation-sr-only">权限模式</span>
                          <SelectField
                            name="initial-permission-mode"
                            label="权限模式"
                            value={newTaskSettings.permissionMode ?? "ask"}
                            onValueChange={(value) =>
                              page.updateNewTaskSettings({
                                permissionMode: value as "ask" | "auto" | "full-access",
                              })
                            }
                            options={[
                              { value: "ask", label: "请求批准" },
                              { value: "auto", label: "帮我批准" },
                              { value: "full-access", label: "完全访问" },
                            ]}
                          />
                        </div>
                        {newTaskReasoningLevels.length > 0 && (
                          <div className="conversation-context-option">
                            <SelectField
                              name="initial-thinking-effort"
                              label="思考强度"
                              value={newTaskSettings.thinkingEffort ?? ""}
                              disabled={Boolean(busy) || preparingSend}
                              onValueChange={(thinkingEffort) =>
                                page.updateNewTaskSettings({ thinkingEffort })
                              }
                              options={[
                                { value: "", label: "默认" },
                                ...newTaskReasoningLevels.map((level) => ({
                                  value: level,
                                  label: REASONING_LEVEL_LABELS[level] ?? level,
                                })),
                              ]}
                            />
                          </div>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <span className="conversation-context-label">
                    {data.workspaceMode === "git" ? (
                      <FolderGit2 aria-hidden="true" />
                    ) : (
                      <Folder aria-hidden="true" />
                    )}
                    <span title={workspacePath}>{workspaceLabel}</span>
                  </span>
                )}
                {sessionRef && conversation?.settings && (
                  <>
                    <ComposerModelPicker
                      openRequest={modelOpenRequest}
                      routes={data.modelRoutes}
                      providers={data.providerConfig.providers}
                      value={conversation.settings.modelRouteId}
                      currentLabel={conversation.settings.model}
                      disabled={busy === "send-message" || busy === "session-settings"}
                      readOnly={Boolean(activeRun)}
                      disabledReason={activeRun ? "任务执行中，结束后可切换模型" : "正在更新会话…"}
                      hasHistory={conversation.items.length > 0}
                      onChange={(modelRouteId) =>
                        actions.updateSessionSettings(sessionRef, { modelRouteId })
                      }
                      onConfigure={() => navigate("/settings/models")}
                    />

                    {composerProvider && (
                      <ComposerContextGauge
                        target={{
                          workspacePath,
                          sessionId: sessionRef.sessionId,
                          routeId: conversation.settings.modelRouteId,
                          providerId:
                            composerProvider.modelProtocols?.[conversation.settings.model] ??
                            composerProvider.protocol,
                          modelId: conversation.settings.model,
                          connectionId: composerProvider.id,
                          configurationRevision: composerProvider.fingerprint,
                        }}
                      />
                    )}

                    <div className="conversation-context-option">
                      <span className="conversation-sr-only">权限模式</span>
                      <SelectField
                        name="permission-mode"
                        label="权限模式"
                        value={conversation.settings.permissionMode}
                        disabled={Boolean(activeRun) || Boolean(busy)}
                        onValueChange={(value) =>
                          void actions.updateSessionSettings(sessionRef, {
                            permissionMode: value as "ask" | "auto" | "full-access",
                          })
                        }
                        options={[
                          { value: "ask", label: "请求批准" },
                          { value: "auto", label: "帮我批准" },
                          { value: "full-access", label: "完全访问" },
                        ]}
                      />
                    </div>

                    {conversation.settings.reasoningLevels.length > 0 && (
                      <div className="conversation-context-option">
                        <span className="conversation-sr-only">思考强度</span>
                        <SelectField
                          name="thinking-effort"
                          label="思考强度"
                          value={conversation.settings.thinkingEffort}
                          disabled={Boolean(activeRun) || Boolean(busy)}
                          onValueChange={(value) =>
                            void actions.updateSessionSettings(sessionRef, {
                              thinkingEffort: value,
                            })
                          }
                          options={conversation.settings.reasoningLevels.map((level) => ({
                            value: level,
                            label: REASONING_LEVEL_LABELS[level] ?? level,
                          }))}
                        />
                      </div>
                    )}
                  </>
                )}
              </>
            }
          />
        </div>
      )}
    </>
  );
}
