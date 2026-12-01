import { useSyncExternalStore } from "react";
import { validateUploadFiles } from "../file-upload.js";

export interface DraftFile {
  readonly id: string;
  readonly file: File;
  readonly error?: string;
}

export interface FileDraftState {
  readonly files: readonly DraftFile[];
  readonly validationErrors: readonly (string | undefined)[];
  readonly add: (incoming: readonly File[]) => void;
  readonly moveTo: (targetKey: string) => void;
  readonly remove: (id: string) => void;
  readonly clearSent: (sent: readonly DraftFile[]) => void;
  readonly setError: (file: File, error: string) => void;
}

// File objects deliberately never enter localStorage. Drafts survive route remounts only in memory.
/** @process-local-cache 仅内存的附件草稿，路由重挂载期间保留；不持久化、不影响业务事实。 */
const drafts = new Map<string, readonly DraftFile[]>();
/** @process-local-cache useSyncExternalStore 订阅者集合；随组件树重建。 */
const listeners = new Set<() => void>();
const empty: readonly DraftFile[] = [];
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function update(key: string, value: readonly DraftFile[]) {
  if (value.length) drafts.set(key, value);
  else drafts.delete(key);
  for (const listener of listeners) listener();
}

export function captureFileDraftClear(key: string, files: readonly File[]): () => void {
  const sent = new Set(files);
  const ids = new Set(
    (drafts.get(key) ?? empty).filter(({ file }) => sent.has(file)).map(({ id }) => id),
  );
  return () =>
    update(
      key,
      (drafts.get(key) ?? empty).filter(({ id }) => !ids.has(id)),
    );
}

export function useFileDraft(key: string): FileDraftState {
  const files = useSyncExternalStore(
    subscribe,
    () => drafts.get(key) ?? empty,
    () => empty,
  );
  const validationErrors = validateUploadFiles(files.map(({ file }) => file));
  return {
    files,
    validationErrors,
    add: (incoming: readonly File[]) =>
      update(key, [
        ...(drafts.get(key) ?? empty),
        ...incoming.map((file) => ({ id: crypto.randomUUID(), file })),
      ]),
    moveTo: (targetKey: string) => {
      if (targetKey === key) return;
      const source = drafts.get(key);
      if (!source?.length) return;
      const target = drafts.get(targetKey) ?? empty;
      drafts.delete(key);
      update(targetKey, [...target, ...source]);
    },
    remove: (id: string) =>
      update(
        key,
        (drafts.get(key) ?? empty).filter((item) => item.id !== id),
      ),
    clearSent: (sent: readonly DraftFile[]) => {
      const ids = new Set(sent.map(({ id }) => id));
      update(
        key,
        (drafts.get(key) ?? empty).filter((item) => !ids.has(item.id)),
      );
    },
    setError: (file: File, error: string) =>
      update(
        key,
        (drafts.get(key) ?? empty).map((item) => (item.file === file ? { ...item, error } : item)),
      ),
  };
}
