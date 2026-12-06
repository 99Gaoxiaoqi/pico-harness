import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS,
  deriveMemoryItemSummary,
  type MemoryItemWrite,
} from "@pico/core/atomic-memory-contracts";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";

const write = (overrides: Partial<MemoryItemWrite> = {}): MemoryItemWrite => ({
  content: "First line summary\nSecond line detail",
  kind: "knowledge",
  statementType: "fact",
  temporalType: "undated",
  scopeType: "global",
  observedAt: 100,
  origin: "user_requested",
  keys: [{ key: "summary", keyType: "exact", keyOrigin: "user" }],
  sources: [],
  ...overrides,
});

test("summary derivation uses the first line, truncates long lines and rejects empty input", () => {
  assert.equal(deriveMemoryItemSummary("  首行摘要  \n第二行"), "首行摘要");
  assert.equal(deriveMemoryItemSummary("单行内容"), "单行内容");
  assert.equal(deriveMemoryItemSummary(""), "");
  assert.equal(deriveMemoryItemSummary("  \n第二行"), "");
  const long = "摘".repeat(MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS + 40);
  const derived = deriveMemoryItemSummary(long);
  assert.equal(Array.from(derived).length, MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS);
  assert.equal(derived, long.slice(0, MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS));
  assert.equal(
    deriveMemoryItemSummary(`${"a".repeat(200)}\n${"b".repeat(200)}`),
    "a".repeat(MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS),
  );
});

test("writes persist supplied summaries and derive missing ones on create and update", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-memory-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SqliteMemoryItemStore(join(root, "memory.sqlite"));
  try {
    const supplied = await store.applyMutations({
      operationId: "summary-supplied",
      mutations: [
        {
          type: "create",
          item: write({ summary: "显式摘要", content: "正文第一行\n正文第二行" }),
        },
      ],
    });
    const suppliedId = supplied.results[0]!.itemId;
    assert.equal((await store.readItem(suppliedId))?.item.summary, "显式摘要");

    const derived = await store.applyMutations({
      operationId: "summary-derived",
      mutations: [{ type: "create", item: write() }],
    });
    const derivedId = derived.results[0]!.itemId;
    const created = await store.readItem(derivedId);
    assert.equal(created?.item.summary, "First line summary Second line detail");

    const updated = await store.applyMutations({
      operationId: "summary-update",
      mutations: [
        {
          type: "update",
          itemId: derivedId,
          expectedVersion: created!.item.version,
          item: write({ content: "更新后的首行\n更新后的正文" }),
        },
      ],
    });
    assert.equal(updated.results[0]!.outcome, "updated");
    assert.equal((await store.readItem(derivedId))?.item.summary, "更新后的首行 更新后的正文");

    await assert.rejects(
      store.applyMutations({
        operationId: "summary-too-long",
        mutations: [{ type: "create", item: write({ summary: "x".repeat(121) }) }],
      }),
      /summary must be 120 code points or fewer/,
    );
  } finally {
    store.close();
  }
});

test("legacy memory items are backfilled from content during the v21 upgrade", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-memory-summary-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "memory.sqlite");
  const fixture = await readFile(new URL("./fixtures/memory-v16.sql", import.meta.url), "utf8");
  const legacyContent = "旧库内容摘要";
  const longContent = "长".repeat(200);
  const before = new DatabaseSync(path);
  before.exec(fixture);
  const insert = before.prepare(
    `INSERT INTO memory_items(
       item_id, version, content, kind, statement_type, temporal_type, scope_type,
       scope_key, event_started_at, event_ended_at, observed_at, lifecycle_state,
       origin, content_hash, created_at, updated_at
     ) VALUES (?, 1, ?, 'knowledge', 'fact', 'undated', 'global', NULL, NULL, NULL, 100, 'active', 'user_requested', ?, 100, 100)`,
  );
  insert.run("legacy-summary", legacyContent, sha256(legacyContent));
  insert.run("legacy-long", longContent, sha256(longContent));
  const insertKey = before.prepare(
    `INSERT INTO memory_item_keys(item_id, key_text, normalized_key, key_type, key_origin)
     VALUES (?, ?, ?, 'exact', 'user')`,
  );
  for (const itemId of ["legacy-summary", "legacy-long"]) {
    insertKey.run(itemId, itemId, itemId);
  }
  before.close();

  const store = new SqliteMemoryItemStore(path);
  try {
    assert.equal(store.schemaVersion(), 21);
    assert.equal((await store.readItem("legacy-summary"))?.item.summary, "旧库内容摘要");
    assert.equal(
      (await store.readItem("legacy-long"))?.item.summary,
      "长".repeat(MEMORY_ITEM_SUMMARY_MAX_CODE_POINTS),
    );
  } finally {
    store.close();
  }
  const after = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      (
        after.prepare("SELECT summary FROM memory_items WHERE item_id='legacy-summary'").get() as {
          summary: string;
        }
      ).summary,
      "旧库内容摘要",
    );
  } finally {
    after.close();
  }
});

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
