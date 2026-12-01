import assert from "node:assert/strict";
import test from "node:test";
import type {
  RuntimeMemoryItem,
  RuntimeMemoryPageInfo,
  RuntimeMemorySettings,
} from "@pico/protocol";
import {
  appendMemoryPage,
  latestUserMemorySettings,
  memoryPageRevisionChanged,
  removeMemoryItem,
  replaceMemoryItem,
  upsertMemoryItem,
} from "../../../apps/desktop/src/renderer/memory-selectors.js";

function item(itemId: string, content = itemId): RuntimeMemoryItem {
  return {
    itemId,
    version: 1,
    content,
    kind: "note",
    statementType: "fact",
    temporalType: "undated",
    scopeType: "workspace",
    scopeKey: "/workspace",
    eventStartedAt: null,
    eventEndedAt: null,
    observedAt: 1,
    lifecycleState: "active",
    origin: "user_requested",
    contentHash: `hash:${itemId}`,
    createdAt: 1,
    updatedAt: 1,
    sources: [],
  };
}

function pageInfo(revision: number, nextCursor?: string): RuntimeMemoryPageInfo {
  return {
    revision,
    ...(nextCursor ? { nextCursor } : {}),
    counts: { active: 1, archived: 0, total: 1 },
  };
}

function settings(version: number, enabled = true): RuntimeMemorySettings {
  return { enabled, autoExtract: true, recallEnabled: true, version };
}

test("paged appends keep order and collapse duplicate ids", () => {
  assert.deepEqual(appendMemoryPage([], []), []);
  const first = [item("a"), item("b")];
  assert.deepEqual(appendMemoryPage(first, []), first);
  const appended = appendMemoryPage(first, [item("b"), item("c")]);
  assert.deepEqual(
    appended.map((entry) => entry.itemId),
    ["a", "b", "c"],
    "重复页不得重复追加同一 item",
  );
});

test("create/update/delete transitions expose exactly one visible item", () => {
  const created = upsertMemoryItem([item("a")], item("b"));
  assert.deepEqual(
    created.map((entry) => entry.itemId),
    ["b", "a"],
    "新建条目置顶且只出现一次",
  );
  const updated = replaceMemoryItem(created, "a", { ...item("a"), content: "新内容" });
  assert.equal(updated.find((entry) => entry.itemId === "a")?.content, "新内容");
  assert.equal(updated.length, 2);

  const deleted = removeMemoryItem(updated, "a");
  assert.equal(
    deleted.some((entry) => entry.itemId === "a"),
    false,
    "删除后条目不得从任何合并路径重新可见",
  );
});

test("page revision mismatch blocks stale cursor continuation", () => {
  assert.equal(memoryPageRevisionChanged(undefined, pageInfo(1)), true);
  assert.equal(memoryPageRevisionChanged(pageInfo(1), undefined), true);
  assert.equal(memoryPageRevisionChanged(pageInfo(1), pageInfo(1, "cursor")), false);
  assert.equal(memoryPageRevisionChanged(pageInfo(1), pageInfo(2, "cursor")), true);
});

test("settings only advance to a newer version", () => {
  assert.equal(latestUserMemorySettings(undefined, settings(1))?.version, 1);
  assert.equal(latestUserMemorySettings(settings(2, true), settings(1, false))?.enabled, true);
  assert.equal(latestUserMemorySettings(settings(1, true), settings(2, false))?.enabled, false);
  assert.equal(latestUserMemorySettings(settings(2), undefined)?.version, 2);
});
