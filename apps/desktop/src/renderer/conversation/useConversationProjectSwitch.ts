import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { RuntimeUserDefaults } from "@pico/protocol";
import type { NavigateFunction } from "react-router-dom";
import type { RuntimeActions } from "../runtime.js";
import { newSessionHref } from "../workspace-session.js";
import type { FileDraft } from "./useFileDraft.js";
import { readPersistentDraft, writePersistentDraft } from "./usePersistentDraft.js";

export interface ConversationProjectSwitchOptions {
  readonly actions: RuntimeActions;
  readonly draftKey: string;
  readonly newTaskSettings: RuntimeUserDefaults;
  readonly setNewTaskSettingOverrides: Dispatch<
    SetStateAction<Readonly<Record<string, RuntimeUserDefaults>>>
  >;
  readonly clearDraft: () => void;
  readonly fileDraft: FileDraft;
  readonly sendRouteRef: MutableRefObject<string>;
  readonly navigate: NavigateFunction;
}

export interface ConversationProjectSwitch {
  readonly changeNewTaskProject: (path: string) => void;
  readonly chooseProjectFolder: () => Promise<void>;
}

/** 新任务切换工作区：草稿与附件随路由迁移，设置按项目分别记忆。 */
export function useConversationProjectSwitch(
  options: ConversationProjectSwitchOptions,
): ConversationProjectSwitch {
  const {
    actions,
    draftKey,
    newTaskSettings,
    setNewTaskSettingOverrides,
    clearDraft,
    fileDraft,
    sendRouteRef,
    navigate,
  } = options;

  const changeNewTaskProject = (path: string) => {
    const targetDraftKey = `new:${path || "unbound"}`;
    if (targetDraftKey === draftKey) return;
    setNewTaskSettingOverrides((current) => ({ ...current, [path || "unbound"]: newTaskSettings }));
    const sourceDraft = readPersistentDraft(draftKey);
    if (sourceDraft) {
      const targetDraft = readPersistentDraft(targetDraftKey);
      writePersistentDraft(targetDraftKey, [targetDraft, sourceDraft].filter(Boolean).join("\n\n"));
      clearDraft();
    }
    fileDraft.moveTo(targetDraftKey);
    navigate(newSessionHref(path));
  };

  const chooseProjectFolder = async () => {
    const sourceDraftKey = draftKey;
    const path = await actions.chooseWorkspace();
    if (path && sendRouteRef.current === sourceDraftKey) {
      changeNewTaskProject(path);
    }
  };

  return { changeNewTaskProject, chooseProjectFolder };
}
