import { useNavigate } from "react-router-dom";
import type { RuntimeStore } from "../runtime.js";
import { sessionHref, workspaceSessionKey } from "../workspace-session.js";
import {
  useConversationGoal,
  type ConversationGoalController,
} from "./ConversationGoalControls.js";
import { writePersistentDraft } from "./usePersistentDraft.js";
import type { ConversationPageModel } from "./useConversationPageModel.js";
import type { ConversationSubmission } from "./useConversationSubmission.js";

/** Goal controls need the temporary-workspace and route handoff used by first send. */
export function useConversationGoalController({
  runtime,
  page,
  submission,
  draft,
  clearDraft,
}: {
  readonly runtime: RuntimeStore;
  readonly page: ConversationPageModel;
  readonly submission: ConversationSubmission;
  readonly draft: string;
  readonly clearDraft: () => void;
}): ConversationGoalController {
  const navigate = useNavigate();
  const { actions, busy } = runtime;
  const { sessionRef, conversation, conversationKey, workspacePath, newTaskSettings } = page;
  const temporaryPathRef = submission.temporaryPathRef;

  return useConversationGoal({
    snapshot: conversation?.goal,
    disabled:
      Boolean(conversation?.loadError) ||
      page.session?.status === "archived" ||
      Boolean(sessionRef && conversation?.goal === undefined),
    busy: busy === `goal-control:${conversationKey}` || busy === "create-goal-session",
    costCNY: conversation?.usage?.costCNY,
    costStatus: conversation?.usage?.costStatus,
    onArm: async (goalDraft) => {
      let target = sessionRef;
      if (!target) {
        const path =
          workspacePath || temporaryPathRef.current || (await actions.ensureTemporaryWorkspace());
        if (!path) return false;
        target = await actions.createGoalSession(path, newTaskSettings);
        if (!target) return false;
      }
      const succeeded = await actions.controlGoal(target, {
        action: "arm",
        expectedRevision: sessionRef ? (conversation?.goal?.currentGoal?.revision ?? 0) : 0,
        ...goalDraft,
      });
      if (!sessionRef) {
        writePersistentDraft(workspaceSessionKey(target), draft);
        clearDraft();
        navigate(sessionHref(target), { replace: true });
      }
      return succeeded;
    },
    onAction: async (action, goal) =>
      sessionRef
        ? actions.controlGoal(sessionRef, {
            action,
            goalId: goal.id,
            expectedRevision: goal.revision,
          })
        : false,
  });
}
