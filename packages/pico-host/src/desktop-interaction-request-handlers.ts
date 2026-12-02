import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonValue } from "@pico/protocol";
import type { DesktopRequestHandlers } from "./desktop-request-router.js";
import { toJsonValue } from "./desktop-protocol-values.js";
import type { PlanControlPort } from "./plan-control-port.js";

/** Runtime-side approval/prompt sinks supplied by the production host. */
export interface DesktopRuntimeInteractions {
  respondApproval(input: {
    readonly workspacePath: string;
    readonly approvalId: string;
    readonly runId?: string;
    readonly sessionId?: string;
    readonly decision: "allow_once" | "allow_session" | "deny";
    readonly reason?: string;
    readonly idempotencyKey?: string;
  }):
    | { readonly accepted: boolean; readonly alreadyResolved: boolean }
    | Promise<{ readonly accepted: boolean; readonly alreadyResolved: boolean }>;
  respondPrompt(input: {
    readonly workspacePath: string;
    readonly promptId: string;
    readonly runId?: string;
    readonly sessionId?: string;
    readonly answer: JsonValue;
    readonly idempotencyKey?: string;
  }):
    | { readonly accepted: boolean; readonly alreadyResolved: boolean }
    | Promise<{ readonly accepted: boolean; readonly alreadyResolved: boolean }>;
  cancelPrompt(input: {
    readonly workspacePath: string;
    readonly promptId: string;
    readonly runId?: string;
    readonly sessionId?: string;
    readonly reason?: string;
  }): { readonly cancelled: boolean } | Promise<{ readonly cancelled: boolean }>;
}

/**
 * Narrow control-plane boundary for approval/plan/prompt responses. The handlers
 * only check capability wiring and wake Goal continuation; interaction state
 * stays with the injected ports.
 */
export interface DesktopInteractionRequestContext {
  readonly interactions?: DesktopRuntimeInteractions;
  readonly planControl?: PlanControlPort;
  readonly wakeWorkspace: (workspacePath: string) => void;
}

export function createDesktopInteractionRequestHandlers(
  context: DesktopInteractionRequestContext,
): Pick<
  DesktopRequestHandlers,
  "approval.respond" | "plan.respond" | "prompt.respond" | "prompt.cancel"
> {
  const requireInteractions = (method: string): DesktopRuntimeInteractions => {
    if (!context.interactions) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
        `${method} 尚未连接可验证的 Runtime 能力，本次请求未执行`,
      );
    }
    return context.interactions;
  };

  return {
    "approval.respond": async (request) => {
      const result = await requireInteractions(request.method).respondApproval(request.params);
      context.wakeWorkspace(request.params.workspacePath);
      return result;
    },
    "plan.respond": async (request) => {
      if (!context.planControl) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.METHOD_NOT_FOUND,
          `${request.method} 尚未连接持久化 PlanControlPort，本次请求未执行`,
        );
      }
      const result = await context.planControl.respond(request.params);
      context.wakeWorkspace(request.params.workspacePath);
      return {
        accepted: result.accepted,
        projection: toJsonValue(result.projection),
        ...(result.run ? { run: toJsonValue(result.run) } : {}),
      };
    },
    "prompt.respond": (request) =>
      requireInteractions(request.method).respondPrompt(request.params),
    "prompt.cancel": (request) => requireInteractions(request.method).cancelPrompt(request.params),
  };
}
