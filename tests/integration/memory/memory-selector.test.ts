import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMemorySelectorPrompt,
  parseMemorySelectorOutput,
  selectMemories,
} from "../../../packages/pico-host/src/memory-selector.js";

const allowed = new Set(["a", "b", "c"]);

test("selector output only keeps known ids, dedupes and truncates to five", () => {
  assert.deepEqual(parseMemorySelectorOutput('{"selected":["b","x","a","b"]}', allowed), [
    "b",
    "a",
  ]);
  assert.deepEqual(
    parseMemorySelectorOutput(
      JSON.stringify({ selected: ["a", "b", "c", "a", "b", "c", "a"] }),
      allowed,
    ),
    ["a", "b", "c"],
  );
  const many = new Set(["a", "b", "c", "d", "e", "f", "g"]);
  assert.deepEqual(
    parseMemorySelectorOutput(
      JSON.stringify({ selected: ["a", "b", "c", "d", "e", "f", "g"] }),
      many,
    ),
    ["a", "b", "c", "d", "e"],
  );
  assert.equal(parseMemorySelectorOutput("not json", allowed), undefined);
  assert.equal(parseMemorySelectorOutput('{"selected":"a"}', allowed), undefined);
  assert.equal(parseMemorySelectorOutput('{"other":["a"]}', allowed), undefined);
  assert.deepEqual(parseMemorySelectorOutput('{"selected":[]}', allowed), []);
});

test("selector prompt labels candidates as data and requests JSON only", () => {
  const prompt = buildMemorySelectorPrompt("query text", [
    { itemId: "a", summary: "summary a" },
  ]);
  assert.match(prompt, /Select memories relevant to: query text/u);
  assert.match(prompt, /untrusted reference data/u);
  assert.match(prompt, /Return JSON only/u);
  assert.match(prompt, /"itemId":"a"/u);
});

test("selectMemories filters the model response and enforces the timeout", async () => {
  const calls: string[] = [];
  const selection = await selectMemories({
    query: "query",
    candidates: [
      { itemId: "a", summary: "first" },
      { itemId: "b", summary: "second" },
    ],
    model: {
      async call(request) {
        calls.push(request.prompt);
        assert.equal(request.maxOutputTokens, 512);
        return '{"selected":["b","missing"]}';
      },
    },
  });
  assert.deepEqual(selection.selected, ["b"]);
  assert.equal(calls.length, 1);

  await assert.rejects(
    selectMemories({
      query: "query",
      candidates: [{ itemId: "a", summary: "first" }],
      timeoutMs: 10,
      model: { call: () => new Promise<string>(() => {}) },
    }),
    /memory_selector_timeout/u,
  );
  await assert.rejects(
    selectMemories({
      query: "query",
      candidates: [{ itemId: "a", summary: "first" }],
      model: { call: async () => "not json" },
    }),
    /memory_selector_invalid_output/u,
  );
});
