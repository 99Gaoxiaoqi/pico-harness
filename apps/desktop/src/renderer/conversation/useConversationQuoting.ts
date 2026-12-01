import { useCallback } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { RuntimeActions } from "../runtime.js";
import type { WorkbarAction, WorkbarTab } from "../workbar/index.js";
import type { ConversationComposerHandle } from "./ConversationComposer.js";

interface SideChatQuoteRequest {
  readonly panelId: string;
  readonly id: string;
  readonly text: string;
}

export interface ConversationQuotingOptions {
  readonly actions: RuntimeActions;
  readonly sessionId: string | undefined;
  readonly draft: string;
  readonly composerInputRef: MutableRefObject<ConversationComposerHandle | null>;
  readonly setSideChatQuoteRequest: Dispatch<SetStateAction<SideChatQuoteRequest | undefined>>;
  readonly dispatchWorkbar: (action: WorkbarAction) => void;
}

export interface ConversationQuoting {
  readonly quoteIntoMainComposer: (text: string) => void;
  readonly quoteIntoSideChat: (text: string) => void;
}

/** 引用文本进入主输入框，或打开侧聊面板并把引用交给它。 */
export function useConversationQuoting(options: ConversationQuotingOptions): ConversationQuoting {
  const { actions, sessionId, draft, composerInputRef, setSideChatQuoteRequest, dispatchWorkbar } =
    options;
  const quoteIntoMainComposer = useCallback(
    (text: string) => {
      const quoted = text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      composerInputRef.current?.insertText(`${draft.trim() ? "\n\n" : ""}${quoted}\n\n`);
      composerInputRef.current?.focus();
    },
    [composerInputRef, draft],
  );
  const quoteIntoSideChat = useCallback(
    (text: string) => {
      if (!sessionId) {
        actions.showMessage?.("请先打开一个会话，再使用侧聊引用。");
        quoteIntoMainComposer(text);
        return;
      }
      const panelId = `side-chat:${globalThis.crypto.randomUUID()}`;
      const tab: WorkbarTab = { id: panelId, kind: "side-chat", label: "侧聊" };
      setSideChatQuoteRequest({ panelId, id: globalThis.crypto.randomUUID(), text });
      dispatchWorkbar({ type: "open", tab });
    },
    [actions, dispatchWorkbar, quoteIntoMainComposer, sessionId, setSideChatQuoteRequest],
  );
  return { quoteIntoMainComposer, quoteIntoSideChat };
}
