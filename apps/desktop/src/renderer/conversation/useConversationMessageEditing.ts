import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { RuntimeActions } from "../runtime.js";
import type { WorkspaceSessionRef } from "../workspace-session.js";
import { sessionHref } from "../workspace-session.js";
import type { ConversationComposerHandle } from "./ConversationComposer.js";
import type { ConversationItemView } from "./types.js";

type UserMessageItem = Extract<ConversationItemView, { kind: "userMessage" }>;

export interface EditingUserMessage {
  readonly item: UserMessageItem;
  readonly previousDraft: string;
}

export interface ConversationMessageEditingOptions {
  readonly actions: RuntimeActions;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly draft: string;
  readonly editingUserMessage: EditingUserMessage | undefined;
  readonly composerInputRef: MutableRefObject<ConversationComposerHandle | null>;
  readonly revisionRequestRef: MutableRefObject<
    { readonly text: string; readonly key: string } | undefined
  >;
  readonly setEditingUserMessage: Dispatch<SetStateAction<EditingUserMessage | undefined>>;
  readonly handleDraftChange: (value: string) => void;
  readonly clearIfUnchanged: (snapshot: string) => void;
  readonly quoteIntoMainComposer: (text: string) => void;
  readonly navigate: NavigateFunction;
}

export interface ConversationMessageEditing {
  readonly reviseUserMessage: (
    item: UserMessageItem,
    replacementText: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  readonly beginEditingUserMessage: (item: UserMessageItem) => void;
  readonly cancelEditingUserMessage: () => void;
}

/** 已发送消息的“编辑并重发”事务：事件锚点解析、幂等键、草稿与路由回退。 */
export function useConversationMessageEditing(
  options: ConversationMessageEditingOptions,
): ConversationMessageEditing {
  const {
    actions,
    sessionRef,
    draft,
    editingUserMessage,
    composerInputRef,
    revisionRequestRef,
    setEditingUserMessage,
    handleDraftChange,
    clearIfUnchanged,
    quoteIntoMainComposer,
    navigate,
  } = options;

  const reviseUserMessage = async (
    item: UserMessageItem,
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
  };

  const beginEditingUserMessage = (item: UserMessageItem) => {
    if (item.media?.length || item.text.includes("pico://artifact/")) {
      quoteIntoMainComposer(item.text);
      actions.showMessage?.("已把原消息引用到输入框，补充说明后发送。");
      return;
    }
    setEditingUserMessage({ item, previousDraft: draft });
    revisionRequestRef.current = undefined;
    handleDraftChange(item.text);
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const cancelEditingUserMessage = () => {
    if (!editingUserMessage) return;
    handleDraftChange(editingUserMessage.previousDraft);
    revisionRequestRef.current = undefined;
    setEditingUserMessage(undefined);
  };

  return { reviseUserMessage, beginEditingUserMessage, cancelEditingUserMessage };
}
