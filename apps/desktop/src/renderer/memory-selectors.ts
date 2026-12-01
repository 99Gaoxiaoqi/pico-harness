import type {
  RuntimeMemoryItem,
  RuntimeMemoryListItem,
  RuntimeMemorySettings,
} from "@pico/protocol";
import type { AppData } from "./model.js";

export type MemoryEntry = RuntimeMemoryItem | RuntimeMemoryListItem;

/** User-wide settings are versioned; only a newer revision may replace the view. */
export function latestUserMemorySettings(
  current: RuntimeMemorySettings | undefined,
  incoming: RuntimeMemorySettings | undefined,
): RuntimeMemorySettings | undefined {
  return current && (!incoming || current.version > incoming.version) ? current : incoming;
}

/** Paged reads append in order; repeated item ids from a late or duplicate page collapse. */
export function appendMemoryPage(
  items: readonly MemoryEntry[],
  incoming: readonly MemoryEntry[],
): readonly MemoryEntry[] {
  const seen = new Set(items.map((item) => item.itemId));
  return [...items, ...incoming.filter((item) => !seen.has(item.itemId))];
}

export function upsertMemoryItem(
  items: readonly MemoryEntry[],
  item: MemoryEntry,
): readonly MemoryEntry[] {
  return [item, ...items.filter((candidate) => candidate.itemId !== item.itemId)];
}

export function replaceMemoryItem(
  items: readonly MemoryEntry[],
  itemId: string,
  next: MemoryEntry,
): readonly MemoryEntry[] {
  return items.map((candidate) => (candidate.itemId === itemId ? next : candidate));
}

export function removeMemoryItem(
  items: readonly MemoryEntry[],
  itemId: string,
): readonly MemoryEntry[] {
  return items.filter((candidate) => candidate.itemId !== itemId);
}

/** A page cursor is only valid against the revision it was read from. */
export function memoryPageRevisionChanged(
  expected: AppData["memory"]["pageInfo"],
  incoming: AppData["memory"]["pageInfo"],
): boolean {
  return !expected || !incoming || expected.revision !== incoming.revision;
}
