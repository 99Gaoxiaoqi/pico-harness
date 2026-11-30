import React from "react";
import type { FileHistorySnapshotSummary, RewindMode } from "@pico/pico-host/file-history";
import type { FileHistoryDiffStat } from "@pico/pico-host/file-history-runtime";
import type { LocalUiCommandAction } from "@pico/commands/command-contracts";
import type { DialogRequest } from "./dialog-arbiter.js";
import {
  ChangesDialogHost,
  type ChangesJumpToRewindAction,
  type ChangesPanelModel,
  type ChangesRestoreFileAction,
} from "./changes-panel.js";
import { InteractiveHelpPanel, type HelpPanelCommand } from "./help-panel.js";
import { isLocalUiCommandAction } from "./local-ui-command.js";
import { InteractiveModelSelector, ModelSelector, type ModelOption } from "./model-selector.js";
import { RewindCommandDialog } from "./rewind-command-dialog.js";
import { RewindSelector } from "./rewind-selector.js";
import {
  InteractiveSessionBrowser,
  SessionBrowser,
  type SessionBrowserSession,
} from "./session-browser.js";

export interface LocalUiDialogHostContext {
  commands?: readonly HelpPanelCommand[] | undefined;
  models?: readonly ModelOption[] | undefined;
  currentModelId?: string | undefined;
  /** 模型选择确认（3-D 客户端接线；in-process 选择器由 repl 自管）。 */
  onModelConfirm?: ((model: ModelOption) => void) | undefined;
  sessions?: readonly SessionBrowserSession[] | undefined;
  /** 会话选择确认 → 宿主派发（mode 区分 /resume 与 /fork）。 */
  onSessionConfirm?:
    | ((session: SessionBrowserSession, mode: "resume" | "fork") => void)
    | undefined;
  rewindSessionId?: string | undefined;
  rewindSnapshots?: readonly FileHistorySnapshotSummary[] | undefined;
  /** rewind preview 数据源（3-D 客户端：rewind.preview RPC 的宿主桥）。 */
  rewindGetDiffStat?: ((messageId: string) => Promise<FileHistoryDiffStat>) | undefined;
  /** rewind 应用回调（rewind.apply RPC；viewOnly 查看型由宿主拦截提示）。 */
  rewindOnApply?:
    | ((snapshot: FileHistorySnapshotSummary, mode: RewindMode) => Promise<void>)
    | undefined;
  /** 查看型（/changes）：confirm 动作不执行回滚。 */
  rewindViewOnly?: boolean | undefined;
  /** 预选 checkpoint（/changes <message-id>）。 */
  rewindSelectedMessageId?: string | undefined;
  /** /changes 单文件恢复（tier2 收口）：checkpoint id + 模型数据源 + 动作回调。 */
  changesMessageId?: string | undefined;
  changesLoadModel?: ((messageId: string) => Promise<ChangesPanelModel>) | undefined;
  changesOnRestoreFile?: ((action: ChangesRestoreFileAction) => void | Promise<void>) | undefined;
  changesOnJumpToRewind?: ((action: ChangesJumpToRewindAction) => void | Promise<void>) | undefined;
  onClose?: ((id: string) => void) | undefined;
  maxHelpItems?: number | undefined;
}

type LocalUiDialogKind = "help" | "model" | "session" | "rewind" | "changes";

const HELP_DIALOG_PRIORITY = 30;
const SELECTOR_DIALOG_PRIORITY = 40;
export const DEFAULT_HELP_PANEL_MAX_ITEMS = 10;

export function createLocalUiDialogRequest(
  action: unknown,
  context: LocalUiDialogHostContext = {},
): DialogRequest | null {
  const kind = resolveLocalUiDialogKind(action);
  if (kind === null) return null;

  return {
    id: localUiDialogId(kind),
    layer: kind === "help" ? "overlay" : "modal",
    priority: kind === "help" ? HELP_DIALOG_PRIORITY : SELECTOR_DIALOG_PRIORITY,
    content: createLocalUiDialogContent(kind, context),
  };
}

export function createLocalUiDialogContent(
  kind: LocalUiDialogKind,
  context: LocalUiDialogHostContext = {},
): React.ReactNode {
  switch (kind) {
    case "help":
      return (
        <InteractiveHelpPanel
          commands={context.commands ?? []}
          maxItems={context.maxHelpItems ?? DEFAULT_HELP_PANEL_MAX_ITEMS}
          onClose={context.onClose}
        />
      );
    case "model":
      // 有确认回调时渲染键盘交互版（对抗评审二轮 P0：纯渲染版无法操作，对话框
      // 会困死 UI）；无回调保持纯浏览（兼容既有调用方）。
      return context.onModelConfirm ? (
        <InteractiveModelSelector
          models={context.models ?? []}
          currentModelId={context.currentModelId}
          onSelect={(modelId) =>
            context.onModelConfirm?.({
              ...((context.models ?? []).find((candidate) => candidate.id === modelId) ?? {
                id: modelId,
                name: modelId,
              }),
            })
          }
          onCancel={() => context.onClose?.(localUiDialogId("model"))}
        />
      ) : (
        <ModelSelector currentModelId={context.currentModelId} models={context.models ?? []} />
      );
    case "session":
      return context.onSessionConfirm ? (
        <InteractiveSessionBrowser
          sessions={context.sessions ?? []}
          onSelect={(session, mode) => context.onSessionConfirm?.(session, mode)}
          onCancel={() => context.onClose?.(localUiDialogId("session"))}
        />
      ) : (
        <SessionBrowser sessions={context.sessions ?? []} />
      );
    case "rewind": {
      // 有 preview 数据源时渲染键盘交互三相版（RewindCommandDialog，与 in-process
      // 同款——对抗评审二轮 P0 教训：纯渲染 RewindSelector 无法操作会困死 UI）；
      // 无数据源保持纯浏览（兼容既有调用方）。
      if (!context.rewindGetDiffStat) {
        return (
          <RewindSelector
            sessionId={context.rewindSessionId ?? ""}
            snapshots={context.rewindSnapshots ?? []}
          />
        );
      }
      const snapshots = context.rewindSnapshots ?? [];
      const selectedIndex = context.rewindSelectedMessageId
        ? snapshots.findIndex((snapshot) => snapshot.messageId === context.rewindSelectedMessageId)
        : -1;
      return (
        <RewindCommandDialog
          sessionId={context.rewindSessionId ?? ""}
          snapshots={snapshots}
          getDiffStat={context.rewindGetDiffStat}
          onRewind={async (snapshot, mode) => {
            if (context.rewindViewOnly || !context.rewindOnApply) {
              return;
            }
            await context.rewindOnApply(snapshot, mode);
          }}
          onClose={() => context.onClose?.(localUiDialogId("rewind"))}
          initialState={
            selectedIndex >= 0
              ? { selector: { phase: "select", selectedIndex }, status: "open" }
              : undefined
          }
        />
      );
    }
    case "changes": {
      // 单文件恢复对话框（/changes）：宿主必须提供模型数据源（rewind.changes
      // RPC 桥）；缺失是接线错误（对齐 hooks panel 的防御先例）。
      if (!context.changesLoadModel || !context.changesMessageId) {
        throw new Error("Changes dialog requires a model data source and checkpoint id");
      }
      return (
        <ChangesDialogHost
          messageId={context.changesMessageId}
          loadModel={context.changesLoadModel}
          onRestoreFile={(action) => context.changesOnRestoreFile?.(action)}
          onJumpToRewind={(action) => context.changesOnJumpToRewind?.(action)}
          onClose={() => context.onClose?.(localUiDialogId("changes"))}
        />
      );
    }
  }
}

function resolveLocalUiDialogKind(action: unknown): LocalUiDialogKind | null {
  if (!isLocalUiCommandAction(action)) return null;

  if (action.kind === "open-panel") {
    if (action.panel === "hooks") return null;
    return panelToDialogKind(action);
  }

  return action.selector;
}

function panelToDialogKind(
  action: Extract<LocalUiCommandAction, { kind: "open-panel" }>,
): LocalUiDialogKind {
  if (action.panel === "sessions") return "session";
  if (action.panel === "hooks") {
    throw new Error("Hooks panel is hosted by the session runtime");
  }
  return action.panel;
}

function localUiDialogId(kind: LocalUiDialogKind): string {
  switch (kind) {
    case "help":
      return "local-ui:help";
    case "model":
      return "local-ui:model-selector";
    case "session":
      return "local-ui:session-selector";
    case "rewind":
      return "local-ui:rewind-selector";
    case "changes":
      return "local-ui:changes";
  }
}
