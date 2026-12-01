import { useCallback } from "react";
import type { RefObject } from "react";
import type { ConversationComposerHandle } from "./ConversationComposer.js";

export interface ConversationQuoting {
  readonly quoteIntoMainComposer: (text: string) => void;
}

/** Quote selection into the main composer. Side-chat quoting lives with the workbar owner. */
export function useConversationQuoting({
  draft,
  composerInputRef,
}: {
  readonly draft: string;
  readonly composerInputRef: RefObject<ConversationComposerHandle | null>;
}): ConversationQuoting {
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

  return { quoteIntoMainComposer };
}
