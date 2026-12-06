import assert from "node:assert/strict";
import test from "node:test";
import { MEMORY_RECALL_MODES } from "@pico/core/atomic-memory-runtime-contracts";
import { parseUserConfig } from "@pico/pico-host/config/user-config-store";
import {
  DEFAULT_MEMORY_RECALL_MODE,
  resolveMemoryRecallMode,
} from "../../../packages/pico-host/src/memory-recall-query.js";

const config = (memory: unknown) => ({ version: 1, providers: {}, defaults: { memory } });

test("memory recallMode config parses known modes and resolves to lexical by default", () => {
  assert.deepEqual(MEMORY_RECALL_MODES, ["lexical", "selector", "hybrid"]);
  for (const recallMode of MEMORY_RECALL_MODES) {
    assert.deepEqual(parseUserConfig(config({ recallMode }), "config.json").defaults?.memory, {
      recallMode,
    });
  }
  assert.equal(DEFAULT_MEMORY_RECALL_MODE, "lexical");
  assert.equal(resolveMemoryRecallMode(undefined), "lexical");
  assert.equal(resolveMemoryRecallMode("hybrid"), "hybrid");
  assert.deepEqual(
    parseUserConfig(
      config({ recallMode: "hybrid", recallShadow: true }),
      "config.json",
    ).defaults?.memory,
    { recallMode: "hybrid", recallShadow: true },
  );
  assert.deepEqual(
    parseUserConfig(config({ recallShadow: false }), "config.json").defaults?.memory,
    { recallShadow: false },
  );
  assert.throws(
    () => parseUserConfig(config({ recallMode: "vector" }), "config.json"),
    /defaults.memory/,
  );
  assert.throws(
    () => parseUserConfig(config({ recallMode: "lexical", extra: true }), "config.json"),
    /defaults.memory/,
  );
  assert.throws(() => parseUserConfig(config({}), "config.json"), /defaults.memory/);
});
