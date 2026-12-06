#!/usr/bin/env node
/**
 * Export a shadow-vs-lexical recall comparison table from durable traces.
 *
 * Usage:
 *   node scripts/memory-shadow-report.mjs <events.jsonl | events.json | runtime-events.sqlite>
 *
 * Input may be:
 *   - a SQLite runtime event database (reads runtime_events.payload_json), or
 *   - a JSON array, or JSON Lines, of `memory.recall.recorded` events/traces.
 *
 * The output is a Markdown table plus aggregate agreement/token statistics used
 * for the Wave 2 rollout criterion (relevance +20% or tokens -30%).
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

const input = process.argv[2];
if (!input) {
  console.error(
    "Usage: node scripts/memory-shadow-report.mjs <events.jsonl|events.json|db.sqlite>",
  );
  process.exit(2);
}

const traces = await loadTraces(input);
const lexical = traces.filter((trace) => trace.mode === "automatic");
const selectors = traces.filter((trace) => trace.mode === "selector");
const shadows = traces.filter((trace) => trace.mode === "selector_shadow");
if (!shadows.length) {
  console.log("No selector_shadow traces found.");
  process.exit(0);
}

const usedLexical = new Set();
const pairKey = (trace) =>
  [
    trace.queryHash,
    trace.queryRef?.eventId ?? "",
    trace.queryRef?.anchorEventId ?? "",
    trace.queryRef?.toolCallId ?? "",
  ].join("|");
const rows = [];
for (const shadow of shadows) {
  const exact = lexical.find(
    (candidate) => !usedLexical.has(candidate) && pairKey(candidate) === pairKey(shadow),
  );
  const fallback =
    exact ??
    lexical.find(
      (candidate) => !usedLexical.has(candidate) && candidate.queryHash === shadow.queryHash,
    );
  if (fallback) usedLexical.add(fallback);
  const lexicalIds = selectedIds(fallback);
  const shadowIds = Array.isArray(shadow.shadowSelected) ? shadow.shadowSelected : [];
  const overlap = shadowIds.filter((id) => lexicalIds.includes(id));
  rows.push({
    queryHash: (shadow.queryHash ?? "").slice(0, 12),
    lexicalIds,
    shadowIds,
    overlap: overlap.length,
    agreement: overlap.length / Math.max(1, Math.max(lexicalIds.length, shadowIds.length)),
    lexicalTokens: tokenCount(fallback),
    shadowTokens: tokenCount(shadow),
    outcome: shadow.outcome,
  });
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const average = (values) => (values.length ? sum(values) / values.length : 0);
const lexicalTokens = sum(rows.map((row) => row.lexicalTokens));
const shadowTokens = sum(rows.map((row) => row.shadowTokens));
const tokenDelta = lexicalTokens ? (shadowTokens - lexicalTokens) / lexicalTokens : 0;

console.log(
  "| queryHash | lexical ids | shadow ids | overlap | agreement | lexical tokens | shadow tokens |",
);
console.log("| --- | --- | --- | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  console.log(
    `| ${row.queryHash} | ${row.lexicalIds.length} | ${row.shadowIds.length} | ${row.overlap} | ${(row.agreement * 100).toFixed(1)}% | ${row.lexicalTokens} | ${row.shadowTokens} |`,
  );
}
console.log("");
console.log("## Summary");
console.log(`- shadow turns: ${rows.length}`);
console.log(`- selector traces (hybrid/selector): ${selectors.length}`);
console.log(`- avg lexical items: ${average(rows.map((row) => row.lexicalIds.length)).toFixed(2)}`);
console.log(`- avg shadow items: ${average(rows.map((row) => row.shadowIds.length)).toFixed(2)}`);
console.log(`- avg agreement: ${(average(rows.map((row) => row.agreement)) * 100).toFixed(1)}%`);
console.log(
  `- lexical tokens: ${lexicalTokens} (avg ${average(rows.map((row) => row.lexicalTokens)).toFixed(1)})`,
);
console.log(
  `- shadow summary tokens (estimated): ${shadowTokens} (avg ${average(rows.map((row) => row.shadowTokens)).toFixed(1)})`,
);
console.log(`- token delta: ${(tokenDelta * 100).toFixed(1)}%`);

function selectedIds(trace) {
  if (!trace) return [];
  if (Array.isArray(trace.shadowSelected)) return trace.shadowSelected;
  return Array.isArray(trace.selected)
    ? trace.selected.map((item) => item.itemId).filter((id) => typeof id === "string")
    : [];
}

function tokenCount(trace) {
  return typeof trace?.budget?.usedTokens === "number" ? trace.budget.usedTokens : 0;
}

async function loadTraces(path) {
  if ([".sqlite", ".db", ".sqlite3"].includes(extname(path).toLowerCase())) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db
        .prepare("SELECT payload_json FROM runtime_events WHERE kind='memory.recall.recorded'")
        .all()
        .flatMap((row) => normalize(JSON.parse(String(row.payload_json))));
    } finally {
      db.close();
    }
  }
  const text = (await readFile(path, "utf8")).trim();
  if (!text) return [];
  if (text.startsWith("[")) return JSON.parse(text).flatMap(normalize);
  return text
    .split(/\r?\n/u)
    .filter(Boolean)
    .flatMap((line) => normalize(JSON.parse(line)));
}

function normalize(value) {
  if (!value || typeof value !== "object") return [];
  if (value.kind === "memory.recall.recorded" && value.data) return [value.data];
  if (typeof value.mode === "string" && typeof value.queryHash === "string") return [value];
  return [];
}
