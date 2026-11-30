import type { RuntimeInputAttachment } from "@pico/protocol";

/** Draft restored when an unconfirmed send is explicitly abandoned. */
export interface PendingSendDraft {
  readonly text: string;
  readonly attachments?: readonly RuntimeInputAttachment[];
}
