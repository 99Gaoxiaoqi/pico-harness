import { useCallback } from "react";
import type { RuntimeUserDefaults } from "@pico/protocol";
import type { RuntimeStore } from "../runtime.js";
import type { WorkspaceSessionRef } from "../workspace-session.js";
import { applyConversationSettings } from "./conversation-settings.js";

export interface ConversationModeControls {
  readonly changePlanMode: (active: boolean) => Promise<void>;
  readonly changeResearchMode: (active: boolean) => Promise<void>;
  readonly changeGraphMode: (active: boolean, mode?: "graph" | "swarm") => Promise<void>;
}

/** Plan/Research/Graph/Swarm toggles share the canonical settings write path. */
export function useConversationModeControls({
  runtime,
  sessionRef,
  newTaskSettings,
  updateNewTaskSettings,
  researchActive,
}: {
  readonly runtime: RuntimeStore;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly newTaskSettings: RuntimeUserDefaults;
  readonly updateNewTaskSettings: (patch: RuntimeUserDefaults) => void;
  readonly researchActive: boolean;
}): ConversationModeControls {
  const { actions } = runtime;

  const changePlanMode = useCallback(
    async (active: boolean) => {
      await applyConversationSettings(
        runtime,
        sessionRef,
        newTaskSettings,
        { collaborationMode: active ? "plan" : "agent" },
        updateNewTaskSettings,
      );
    },
    [newTaskSettings, runtime, sessionRef, updateNewTaskSettings],
  );

  const changeResearchMode = useCallback(
    async (active: boolean) => {
      const patch = {
        collaborationMode: active ? ("research" as const) : ("agent" as const),
        orchestrationMode: "default" as const,
      };
      await applyConversationSettings(
        runtime,
        sessionRef,
        newTaskSettings,
        patch,
        updateNewTaskSettings,
      );
    },
    [newTaskSettings, runtime, sessionRef, updateNewTaskSettings],
  );

  const changeGraphMode = useCallback(
    async (active: boolean, mode: "graph" | "swarm" = "graph") => {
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
    },
    [actions, researchActive, sessionRef, updateNewTaskSettings],
  );

  return { changePlanMode, changeResearchMode, changeGraphMode };
}
