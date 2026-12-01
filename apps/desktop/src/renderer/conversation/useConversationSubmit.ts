import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { RuntimeUserDefaults } from "@pico/protocol";
import type { NavigateFunction } from "react-router-dom";
import type { SessionView } from "../model.js";
import type { RuntimeActions } from "../runtime.js";
import { sessionHref, type WorkspaceSessionRef } from "../workspace-session.js";
import type { ComposerResources } from "./CommandSuggestions.js";
import { isDesktopCommandInput } from "./useDesktopCommands.js";
import { parseComposerDraft, validateComposerReferences } from "./composer-references.js";
import type { ComposerBehavior } from "./types.js";
import type { FileDraft } from "./useFileDraft.js";
import type { EditingUserMessage } from "./useConversationMessageEditing.js";

/** 提交只依赖命令面板的待定状态与执行入口。 */
export interface ConversationSubmitCommands {
  readonly pending: boolean;
  execute(text: string): Promise<unknown>;
}

export interface ConversationSubmitOptions {
  readonly actions: RuntimeActions;
  readonly commands: ConversationSubmitCommands;
  readonly fileDraft: FileDraft;
  readonly composerResources: ComposerResources;
  readonly dataSessions: readonly SessionView[];
  readonly draft: string;
  readonly draftKey: string;
  readonly sessionId: string | undefined;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly workspacePath: string;
  readonly editingUserMessage: EditingUserMessage | undefined;
  readonly filesDisabledReason: string | undefined;
  readonly composerReady: boolean;
  readonly composerModelRouteId: string | undefined;
  readonly usingOpenCodeFree: boolean;
  readonly pendingSend: boolean;
  readonly activeRunId: string | undefined;
  readonly newTaskSettings: RuntimeUserDefaults;
  readonly setReferenceError: Dispatch<SetStateAction<string | undefined>>;
  readonly setPreparingSend: Dispatch<SetStateAction<boolean>>;
  readonly setAwaitingFirstSession: Dispatch<SetStateAction<boolean>>;
  readonly sendingRef: MutableRefObject<boolean>;
  readonly sendRouteRef: MutableRefObject<string>;
  readonly temporaryPathRef: MutableRefObject<string | undefined>;
  readonly firstSendSourceRef: MutableRefObject<string | undefined>;
  readonly firstSendBaselineRef: MutableRefObject<ReadonlySet<string>>;
  readonly revisionRequestRef: MutableRefObject<
    { readonly text: string; readonly key: string } | undefined
  >;
  readonly clearIfUnchanged: (snapshot: string) => void;
  readonly reviseUserMessage: (
    item: Extract<EditingUserMessage["item"], { kind: "userMessage" }>,
    replacementText: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  readonly navigate: NavigateFunction;
}

export type ConversationSubmit = (text: string, behavior: ComposerBehavior) => Promise<void>;

/** 发送事务：编辑重发、命令、附件校验、首会话创建与路由跳转。 */
export function useConversationSubmit(options: ConversationSubmitOptions): ConversationSubmit {
  const {
    actions,
    commands,
    fileDraft,
    composerResources,
    dataSessions,
    draft,
    draftKey,
    sessionId,
    sessionRef,
    workspacePath,
    editingUserMessage,
    filesDisabledReason,
    composerReady,
    composerModelRouteId,
    usingOpenCodeFree,
    pendingSend,
    activeRunId,
    newTaskSettings,
    setReferenceError,
    setPreparingSend,
    setAwaitingFirstSession,
    sendingRef,
    sendRouteRef,
    temporaryPathRef,
    firstSendSourceRef,
    firstSendBaselineRef,
    revisionRequestRef,
    clearIfUnchanged,
    reviseUserMessage,
    navigate,
  } = options;

  return async (text: string, nextBehavior: ComposerBehavior) => {
    if (sendingRef.current || commands.pending) return;
    if (
      fileDraft.files.length &&
      (filesDisabledReason || fileDraft.validationErrors.some(Boolean))
    ) {
      setReferenceError(filesDisabledReason ?? "请移除或更换无效附件后发送。");
      return;
    }
    if (editingUserMessage) {
      if (!sessionRef || !text.trim()) return;
      setReferenceError(undefined);
      sendingRef.current = true;
      setPreparingSend(true);
      if (revisionRequestRef.current?.text !== text) {
        revisionRequestRef.current = { text, key: globalThis.crypto.randomUUID() };
      }
      try {
        await reviseUserMessage(editingUserMessage.item, text, revisionRequestRef.current.key);
      } catch (error) {
        actions.showMessage?.(
          error instanceof Error ? error.message : "编辑并重发失败，请检查连接后重试。",
        );
      } finally {
        sendingRef.current = false;
        setPreparingSend(false);
      }
      return;
    }
    const parsedDraft = parseComposerDraft(text);
    const referenceFailure = validateComposerReferences(
      parsedDraft.references,
      composerResources.skills,
      composerResources.agents,
    );
    if (referenceFailure) {
      setReferenceError(referenceFailure);
      return;
    }
    if (!parsedDraft.references.length && isDesktopCommandInput(text)) {
      await commands.execute(text);
      return;
    }
    if (
      !composerReady ||
      !composerModelRouteId ||
      usingOpenCodeFree ||
      (!parsedDraft.text &&
        !parsedDraft.references.some((ref) => ref.kind === "skill") &&
        !fileDraft.files.length)
    )
      return;
    if (pendingSend) {
      actions.showMessage?.("请先恢复发送结果或放弃恢复，再发送这份草稿。");
      return;
    }
    setReferenceError(undefined);
    sendingRef.current = true;
    setPreparingSend(true);
    const sourceDraftKey = draftKey;
    const sentFiles = fileDraft.files;
    if (!sessionId && workspacePath && !sentFiles.length) {
      firstSendSourceRef.current = sourceDraftKey;
      firstSendBaselineRef.current = new Set(
        dataSessions
          .filter((candidate) => candidate.workspacePath === workspacePath)
          .map((candidate) => candidate.id),
      );
      setAwaitingFirstSession(true);
    }
    try {
      const targetWorkspacePath =
        workspacePath || temporaryPathRef.current || (await actions.ensureTemporaryWorkspace());
      if (!targetWorkspacePath || sendRouteRef.current !== sourceDraftKey) {
        setAwaitingFirstSession(false);
        return;
      }
      if (!workspacePath) temporaryPathRef.current = targetWorkspacePath;
      const result = await actions.sendMessage({
        workspacePath: targetWorkspacePath,
        sourceKey: sourceDraftKey,
        draftSnapshot: draft,
        ...(sessionId ? { sessionId } : {}),
        ...(!sessionId ? { initialSettings: newTaskSettings } : {}),
        text: parsedDraft.text,
        ...(sentFiles.length ? { files: sentFiles.map(({ file }) => file) } : {}),
        behavior: nextBehavior,
        ...(activeRunId ? { expectedRunId: activeRunId } : {}),
        ...(parsedDraft.references.some((ref) => ref.kind === "skill")
          ? {
              skills: parsedDraft.references
                .filter((ref) => ref.kind === "skill")
                .map(({ name, sourceId, sourcePath }) => ({
                  name,
                  ...(sourceId ? { sourceId } : {}),
                  ...(sourcePath ? { sourcePath } : {}),
                })),
            }
          : {}),
        ...(parsedDraft.references[0]?.kind === "agent"
          ? { activation: parsedDraft.references[0] }
          : {}),
      });
      if (!result.succeeded) {
        if (result.fileError) fileDraft.setError(result.fileError.file, result.fileError.message);
        setAwaitingFirstSession(false);
        return;
      }
      clearIfUnchanged(draft);
      fileDraft.clearSent(sentFiles);
      if (sendRouteRef.current !== sourceDraftKey) return;
      setReferenceError(undefined);
      if (!sessionId && result.sessionId) {
        setAwaitingFirstSession(false);
        navigate(
          sessionHref({
            workspacePath: result.workspacePath ?? targetWorkspacePath,
            sessionId: result.sessionId,
          }),
          { replace: true },
        );
      }
    } finally {
      sendingRef.current = false;
      firstSendSourceRef.current = undefined;
      setAwaitingFirstSession(false);
      setPreparingSend(false);
    }
  };
}
