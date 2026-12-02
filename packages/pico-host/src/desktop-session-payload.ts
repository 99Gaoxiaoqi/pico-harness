import type { JsonObject } from "@pico/protocol";
import type { SqliteSessionCatalogEntry } from "@pico/storage/sqlite/sqlite-runtime-event-store";

/** Durable catalog projection shared by session reads and requireSession. */
export function sessionPayload(entry: SqliteSessionCatalogEntry): JsonObject {
  const summary = entry.summary;
  return {
    sessionId: summary.id,
    workspacePath: summary.cwd,
    title: summary.title ?? summary.firstMessage ?? "未命名会话",
    status: entry.isArchived ? "archived" : "active",
    pinned: entry.isPinned,
    createdAt: summary.createdAt.getTime(),
    updatedAt: summary.updatedAt.getTime(),
    ...(summary.messageCount !== undefined ? { messageCount: summary.messageCount } : {}),
    ...(summary.lastMessage ? { lastMessage: summary.lastMessage } : {}),
    ...(summary.forkFrom ? { forkFrom: summary.forkFrom } : {}),
  };
}
