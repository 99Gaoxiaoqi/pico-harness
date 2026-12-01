import { useCallback } from "react";
import type { RuntimeStore } from "../runtime.js";
import type { ApprovalView } from "../model.js";

export type ApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "deny"
  | "execute"
  | "continue_editing"
  | "reject_exit"
  | "resume_execution"
  | "cancel_execution"
  | "replan_execution";

export interface ConversationApprovalResponse {
  readonly respondToApproval: (decision: ApprovalDecision, feedback?: string) => void;
}

/** Plan and tool approval decisions stay on their distinct Runtime methods. */
export function useConversationApproval({
  runtime,
  pendingApproval,
  sessionId,
}: {
  readonly runtime: RuntimeStore;
  readonly pendingApproval: ApprovalView | undefined;
  readonly sessionId: string | undefined;
}): ConversationApprovalResponse {
  const { actions } = runtime;

  const respondToApproval = useCallback(
    (decision: ApprovalDecision, feedback?: string) => {
      if (!pendingApproval) return;
      if (
        pendingApproval.kind === "plan" &&
        (decision === "execute" ||
          decision === "continue_editing" ||
          decision === "reject_exit" ||
          decision === "resume_execution" ||
          decision === "cancel_execution" ||
          decision === "replan_execution")
      ) {
        if (!sessionId) return;
        const planFeedback = feedback ?? pendingApproval.planFeedback;
        void actions.respondPlan({
          planId: pendingApproval.planId,
          sessionId,
          action: decision,
          expectedRevision: pendingApproval.expectedRevision,
          expectedSessionSequence: pendingApproval.expectedSessionSequence,
          controlEpoch: pendingApproval.controlEpoch,
          ...(planFeedback === undefined ? {} : { feedback: planFeedback }),
        });
        return;
      }
      void actions.respondApproval(
        pendingApproval.id,
        decision as "allow_once" | "allow_session" | "deny",
      );
    },
    [actions, pendingApproval, sessionId],
  );

  return { respondToApproval };
}
