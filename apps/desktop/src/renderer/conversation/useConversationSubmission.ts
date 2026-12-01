import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { uploadMimeType } from "../file-upload.js";
import { sessionHref } from "../workspace-session.js";
import { isRecord } from "@pico/core/json";
import type { RuntimeStore } from "../runtime.js";
import {
  parseComposerDraft,
  validateComposerReferences,
  type ParsedComposerDraft,
} from "./composer-references.js";
import { isDesktopCommandInput, type DesktopCommandController } from "./useDesktopCommands.js";
import { writePersistentDraft } from "./usePersistentDraft.js";
import type { FileDraftState } from "./useFileDraft.js";
import type { ComposerResources } from "./CommandSuggestions.js";
import type { ConversationComposerHandle } from "./ConversationComposer.js";
import type { ComposerBehavior, ConversationItemView } from "./conversation-types.js";
import type { ConversationPageModel } from "./useConversationPageModel.js";
import type { RefObject } from "react";

export interface ConversationEditingUserMessage {
  readonly item: Extract<ConversationItemView, { readonly kind: "userMessage" }>;
  readonly previousDraft: string;
}

export interface ConversationSubmission {
  readonly editingUserMessage: ConversationEditingUserMessage | undefined;
  readonly preparingSend: boolean;
  readonly referenceError: string | undefined;
  readonly filesDisabledReason: string | undefined;
  readonly draftReferences: ParsedComposerDraft;
  readonly submit: (text: string, behavior: ComposerBehavior) => Promise<void>;
  readonly beginEditingUserMessage: (
    item: Extract<ConversationItemView, { readonly kind: "userMessage" }>,
  ) => void;
  readonly cancelEditingUserMessage: () => void;
  readonly implementResearch: (prompt: string) => Promise<void>;
  readonly setReferenceError: (value: string | undefined) => void;
  readonly sendRouteRef: RefObject<string>;
  readonly temporaryPathRef: RefObject<string | undefined>;
}

export interface UseConversationSubmissionInput {
  readonly runtime: RuntimeStore;
  readonly model: ConversationPageModel;
  readonly draft: string;
  readonly handleDraftChange: (value: string) => void;
  readonly clearIfUnchanged: (value: string) => void;
  readonly fileDraft: FileDraftState;
  readonly composerResources: ComposerResources;
  readonly composerInputRef: RefObject<ConversationComposerHandle | null>;
  readonly commands: Pick<DesktopCommandController, "pending" | "execute">;
}

/**
 * Composer submission domain: draft edit/revise, first-send routing, research implementation
 * and pending-send safety. DOM and transcript composition stay in the page sections.
 */
export function useConversationSubmission({
  runtime,
  model,
  draft,
  handleDraftChange,
  clearIfUnchanged,
  fileDraft,
  composerResources,
  composerInputRef,
  commands,
}: UseConversationSubmissionInput): ConversationSubmission {
  const { data, actions, preview } = runtime;
  const navigate = useNavigate();
  const {
    draftKey,
    researchSourceKey,
    workspacePath,
    sessionId,
    sessionRef,
    conversation,
    activeRun,
    newTaskSettings,
    pendingSend,
    pendingResearchSend,
    researchActive,
    composerReady,
    composerModelRouteId,
    composerCapabilities,
    usingOpenCodeFree,
  } = model;
  const [editingUserMessage, setEditingUserMessage] = useState<ConversationEditingUserMessage>();
  const revisionRequestRef = useRef<{ readonly text: string; readonly key: string } | undefined>(
    undefined,
  );
  const [referenceError, setReferenceError] = useState<string>();
  const sendingRef = useRef(false);
  const temporaryPathRef = useRef<string | undefined>(undefined);
  const [preparingSend, setPreparingSend] = useState(false);
  const sendRouteRef = useRef(draftKey);
  sendRouteRef.current = draftKey;
  useEffect(() => {
    sendRouteRef.current = draftKey;
    return () => {
      sendRouteRef.current = "";
    };
  }, [draftKey]);
  useEffect(() => {
    temporaryPathRef.current = undefined;
  }, [draftKey]);
  const firstSendSourceRef = useRef<string | undefined>(undefined);
  const firstSendBaselineRef = useRef<ReadonlySet<string>>(new Set());
  const [awaitingFirstSession, setAwaitingFirstSession] = useState(false);

  useEffect(() => {
    if (
      !awaitingFirstSession ||
      sessionId ||
      !workspacePath ||
      firstSendSourceRef.current !== draftKey
    )
      return;
    const createdSession = data.sessions
      .filter(
        (candidate) =>
          candidate.workspacePath === workspacePath &&
          !firstSendBaselineRef.current.has(candidate.id),
      )
      .sort((left, right) => right.updatedAt - left.updatedAt)[0];
    if (!createdSession) return;
    setAwaitingFirstSession(false);
    navigate(
      sessionHref({ workspacePath: createdSession.workspacePath, sessionId: createdSession.id }),
      { replace: true },
    );
  }, [awaitingFirstSession, data.sessions, draftKey, navigate, sessionId, workspacePath]);

  useEffect(() => {
    setEditingUserMessage(undefined);
    revisionRequestRef.current = undefined;
    setReferenceError(undefined);
  }, [sessionId, workspacePath]);

  const draftReferences = parseComposerDraft(draft);
  const attachmentOrchestration = sessionId
    ? conversation?.settings?.orchestrationMode
    : newTaskSettings.orchestrationMode;
  const imageModelNotice =
    isRecord(composerCapabilities) &&
    composerCapabilities.vision === false &&
    fileDraft.files.some(({ file }) => uploadMimeType(file)?.startsWith("image/"))
      ? "当前模型不支持图片；请切换到支持视觉的模型，或移除图片后发送。"
      : undefined;
  const filesDisabledReason =
    imageModelNotice ??
    (editingUserMessage
      ? "编辑已发送消息时暂不支持附件；请取消编辑后发送。"
      : preview
        ? "预览模式不支持上传附件。"
        : researchActive ||
            attachmentOrchestration === "graph" ||
            attachmentOrchestration === "swarm"
          ? "当前模式暂不支持附件；请切换到普通对话后发送。"
          : draftReferences.references.length || isDesktopCommandInput(draft)
            ? "技能、Agent 与斜杠命令暂不支持附件；请使用普通消息发送。"
            : undefined);

  const reviseUserMessage = useCallback(
    async (
      item: Extract<ConversationItemView, { readonly kind: "userMessage" }>,
      replacementText: string,
      idempotencyKey: string,
    ): Promise<boolean> => {
      if (!sessionRef) return false;
      const prefix = "message:";
      const suffix = ":user";
      if (!item.id.startsWith(prefix) || !item.id.endsWith(suffix)) {
        actions.showMessage?.("这条记录没有可用的 Runtime 事件锚点，无法编辑。");
        return false;
      }
      const targetEventId = item.id.slice(prefix.length, -suffix.length);
      const target = await actions.reviseSessionMessage(
        sessionRef,
        targetEventId,
        replacementText,
        idempotencyKey,
      );
      if (!target) return false;
      clearIfUnchanged(draft);
      revisionRequestRef.current = undefined;
      setEditingUserMessage(undefined);
      navigate(sessionHref(target), { replace: true });
      return true;
    },
    [actions, clearIfUnchanged, draft, navigate, sessionRef],
  );

  const submit = useCallback(
    async (text: string, nextBehavior: ComposerBehavior) => {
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
          data.sessions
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
          ...(activeRun ? { expectedRunId: activeRun.id } : {}),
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
    },
    [
      actions,
      activeRun,
      clearIfUnchanged,
      commands,
      composerModelRouteId,
      composerReady,
      composerResources.agents,
      composerResources.skills,
      data.sessions,
      draft,
      draftKey,
      editingUserMessage,
      fileDraft,
      filesDisabledReason,
      navigate,
      newTaskSettings,
      pendingSend,
      reviseUserMessage,
      sessionId,
      sessionRef,
      usingOpenCodeFree,
      workspacePath,
    ],
  );

  const implementResearch = useCallback(
    async (prompt: string) => {
      const sourceDraftKey = draftKey;
      if (pendingResearchSend)
        throw new Error("实施任务的发送待确认，请先恢复发送结果或放弃恢复。");
      writePersistentDraft(researchSourceKey, prompt);
      const result = await actions.sendMessage({
        workspacePath,
        sourceKey: researchSourceKey,
        draftSnapshot: prompt,
        text: prompt,
        initialSettings: {
          ...newTaskSettings,
          collaborationMode: "agent",
          orchestrationMode: "default",
          ...(conversation?.settings?.modelRouteId
            ? { modelRouteId: conversation.settings.modelRouteId }
            : {}),
        },
      });
      if (sendRouteRef.current !== sourceDraftKey) return;
      if (!result.succeeded || !result.sessionId)
        throw new Error("实施任务发送未确认，请查看待确认发送列表；原请求可能已经执行。");
      navigate(
        sessionHref({
          workspacePath: result.workspacePath ?? workspacePath,
          sessionId: result.sessionId,
        }),
      );
    },
    [
      actions,
      conversation?.settings?.modelRouteId,
      draftKey,
      navigate,
      newTaskSettings,
      pendingResearchSend,
      researchSourceKey,
      workspacePath,
    ],
  );

  const beginEditingUserMessage = useCallback(
    (item: Extract<ConversationItemView, { readonly kind: "userMessage" }>) => {
      if (item.media?.length || item.text.includes("pico://artifact/")) {
        const quoted = item.text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n");
        composerInputRef.current?.insertText(`${draft.trim() ? "\n\n" : ""}${quoted}\n\n`);
        composerInputRef.current?.focus();
        actions.showMessage?.("已把原消息引用到输入框，补充说明后发送。");
        return;
      }
      setEditingUserMessage({ item, previousDraft: draft });
      revisionRequestRef.current = undefined;
      handleDraftChange(item.text);
      window.requestAnimationFrame(() => composerInputRef.current?.focus());
    },
    [actions, composerInputRef, draft, handleDraftChange],
  );

  const cancelEditingUserMessage = useCallback(() => {
    if (!editingUserMessage) return;
    handleDraftChange(editingUserMessage.previousDraft);
    revisionRequestRef.current = undefined;
    setEditingUserMessage(undefined);
  }, [editingUserMessage, handleDraftChange]);

  return {
    editingUserMessage,
    preparingSend,
    referenceError,
    filesDisabledReason,
    draftReferences,
    submit,
    beginEditingUserMessage,
    cancelEditingUserMessage,
    implementResearch,
    setReferenceError,
    sendRouteRef,
    temporaryPathRef,
  };
}
