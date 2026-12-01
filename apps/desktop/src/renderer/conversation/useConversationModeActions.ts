import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { RuntimeUserDefaults } from "@pico/protocol";
import type { NavigateFunction } from "react-router-dom";
import type { RuntimeActions, RuntimeStore } from "../runtime.js";
import { sessionHref, type WorkspaceSessionRef } from "../workspace-session.js";
import { writePersistentDraft } from "./usePersistentDraft.js";
import { applyConversationSettings } from "./conversation-settings.js";

export interface ConversationModeActionsOptions {
  readonly runtime: RuntimeStore;
  readonly actions: RuntimeActions;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly workspacePath: string;
  readonly draftKey: string;
  readonly researchSourceKey: string;
  readonly researchActive: boolean;
  readonly pendingResearchSend: boolean;
  readonly newTaskSettings: RuntimeUserDefaults;
  readonly updateNewTaskSettings: (patch: RuntimeUserDefaults) => void;
  readonly conversationModelRouteId: string | undefined;
  readonly sendRouteRef: MutableRefObject<string>;
  readonly setReferenceError: Dispatch<SetStateAction<string | undefined>>;
  readonly navigate: NavigateFunction;
}

export interface ConversationModeActions {
  readonly changePlanMode: (active: boolean) => Promise<void>;
  readonly changeResearchMode: (active: boolean) => Promise<void>;
  readonly implementResearch: (prompt: string) => Promise<void>;
  readonly changeGraphMode: (active: boolean, mode?: "graph" | "swarm") => Promise<void>;
}

/** 计划/研究/编排模式切换：新任务写本地默认，与会话写 runtime settings。 */
export function useConversationModeActions(
  options: ConversationModeActionsOptions,
): ConversationModeActions {
  const {
    runtime,
    actions,
    sessionRef,
    workspacePath,
    draftKey,
    researchSourceKey,
    researchActive,
    pendingResearchSend,
    newTaskSettings,
    updateNewTaskSettings,
    conversationModelRouteId,
    sendRouteRef,
    setReferenceError,
    navigate,
  } = options;

  const changePlanMode = async (active: boolean) => {
    await applyConversationSettings(
      runtime,
      sessionRef,
      newTaskSettings,
      { collaborationMode: active ? "plan" : "agent" },
      updateNewTaskSettings,
    );
  };

  const changeResearchMode = async (active: boolean) => {
    const patch = {
      collaborationMode: active ? ("research" as const) : ("agent" as const),
      orchestrationMode: "default" as const,
    };
    setReferenceError(undefined);
    await applyConversationSettings(
      runtime,
      sessionRef,
      newTaskSettings,
      patch,
      updateNewTaskSettings,
    );
  };

  const implementResearch = async (prompt: string) => {
    const sourceDraftKey = draftKey;
    if (pendingResearchSend) throw new Error("实施任务的发送待确认，请先恢复发送结果或放弃恢复。");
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
        ...(conversationModelRouteId ? { modelRouteId: conversationModelRouteId } : {}),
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
  };

  const changeGraphMode = async (active: boolean, mode: "graph" | "swarm" = "graph") => {
    if (active && researchActive) {
      actions.showMessage?.("研究模式不启动 Graph/Swarm。请完成研究后新建实施任务。");
      return;
    }
    const orchestrationMode = active ? mode : "default";
    if (!sessionRef) {
      updateNewTaskSettings({ orchestrationMode });
      return;
    }
    await actions.updateSessionSettings(sessionRef, { orchestrationMode });
  };

  return { changePlanMode, changeResearchMode, implementResearch, changeGraphMode };
}
