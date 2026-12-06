import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteMemoryItemStore } from "@pico/storage/sqlite/sqlite-memory-item-store";
import {
  AtomicMemoryContextBuilder,
  MEMORY_TIME_DECAY_DEFAULTS,
  memoryAgeAsOf,
  memoryTimeDecayWeight,
} from "@pico/runtime/atomic-memory/context-builder";
import {
  consecutiveTriggerStats,
  evaluateAdaptiveTrigger,
} from "../../../packages/pico-host/src/memory-trigger-policy.js";

const DAY = 24 * 60 * 60 * 1_000;
const NOW = Date.UTC(2026, 11, 1);

test("adaptive trigger skips only long-miss continuation or short prompts", () => {
  const fiveMisses = ["no_hits", "no_hits", "no_hits", "no_hits", "no_hits"];
  assert.deepEqual(consecutiveTriggerStats(fiveMisses), { misses: 5, skips: 0 });
  assert.deepEqual(consecutiveTriggerStats([...fiveMisses, "skipped_trigger", "skipped_trigger"]), {
    misses: 7,
    skips: 2,
  });
  assert.deepEqual(consecutiveTriggerStats(["skipped_trigger", "skipped_trigger", "no_hits"]), {
    misses: 3,
    skips: 0,
  });
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "继续",
      outcomes: fiveMisses,
      selectorTopicMatch: false,
    }),
    { skip: true, reason: "skip" },
  );
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "好的",
      outcomes: fiveMisses,
      selectorTopicMatch: false,
    }),
    { skip: true, reason: "skip" },
  );
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "继续完成一个很长的独立任务描述",
      outcomes: fiveMisses,
      selectorTopicMatch: false,
    }),
    { skip: false, reason: "not_predictable" },
  );
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "继续",
      outcomes: fiveMisses.slice(0, 4),
      selectorTopicMatch: false,
    }),
    { skip: false, reason: "insufficient_misses" },
  );
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "继续",
      outcomes: fiveMisses,
      selectorTopicMatch: true,
    }),
    { skip: false, reason: "selector_history" },
  );
  assert.deepEqual(
    evaluateAdaptiveTrigger({
      rawPrompt: "继续",
      outcomes: [
        ...fiveMisses.slice(0, 2),
        "skipped_trigger",
        "skipped_trigger",
        "skipped_trigger",
      ],
      selectorTopicMatch: false,
    }),
    { skip: false, reason: "skip_cap" },
  );
});

test("time decay boosts fresh items, leaves 30-90 days neutral and penalizes older ones", () => {
  assert.equal(memoryTimeDecayWeight(NOW - DAY, { now: NOW }), 1.1);
  assert.equal(memoryTimeDecayWeight(NOW - 45 * DAY, { now: NOW }), 1);
  assert.equal(memoryTimeDecayWeight(NOW - 120 * DAY, { now: NOW }), 0.5);
  assert.equal(memoryTimeDecayWeight(NOW - 120 * DAY, { now: NOW, oldWeight: 0.2 }), 0.2);
  assert.equal(memoryTimeDecayWeight(1_000, { now: NOW }), 1, "synthetic fixtures are not aged");
  assert.equal(memoryAgeAsOf(NOW - 120 * DAY, { now: NOW }), "2026-08-03");
  assert.equal(memoryAgeAsOf(NOW - 45 * DAY, { now: NOW }), undefined);
  assert.equal(memoryAgeAsOf(1_000, { now: NOW }), undefined);
  assert.ok(MEMORY_TIME_DECAY_DEFAULTS.oldAfterMs > MEMORY_TIME_DECAY_DEFAULTS.staleAfterMs);
});

test("lexical ranking demotes memories older than 90 days", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-time-decay-"));
  let now = NOW - 120 * DAY;
  const store = new SqliteMemoryItemStore(join(root, "memory.sqlite"), {
    now: () => now,
    idFactory: (() => {
      let next = 0;
      return () => `decay-${++next}`;
    })(),
  });
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const write = (content: string) => ({
    content,
    kind: "knowledge" as const,
    statementType: "fact" as const,
    temporalType: "undated" as const,
    scopeType: "workspace" as const,
    scopeKey: "decay-workspace",
    origin: "user_requested" as const,
    keys: [{ key: "unrelated", keyType: "exact" as const, keyOrigin: "user" as const }],
    sources: [],
  });
  const old = await store.applyMutations({
    operationId: "decay-old",
    mutations: [
      {
        type: "create",
        item: { ...write("DecayAnchor BetaAnchor"), observedAt: now },
      },
    ],
  });
  now = NOW;
  const fresh = await store.applyMutations({
    operationId: "decay-fresh",
    mutations: [{ type: "create", item: { ...write("DecayAnchor"), observedAt: now } }],
  });
  const oldId = old.results[0]!.itemId;
  const freshId = fresh.results[0]!.itemId;
  const builder = new AtomicMemoryContextBuilder(store, "decay-workspace");
  const neutral = await builder.build("DecayAnchor BetaAnchor", {
    timeDecay: { now: NOW, oldWeight: 1, freshBoost: 0 },
  });
  assert.deepEqual(
    neutral.items.map((record) => record.item.itemId),
    [oldId, freshId],
  );
  const decayed = await builder.build("DecayAnchor BetaAnchor", {
    timeDecay: { now: NOW, oldWeight: 0.05 },
  });
  assert.deepEqual(
    decayed.items.map((record) => record.item.itemId),
    [freshId, oldId],
  );
  assert.match(decayed.block, /as of \d{4}-\d{2}-\d{2}/u);
});
