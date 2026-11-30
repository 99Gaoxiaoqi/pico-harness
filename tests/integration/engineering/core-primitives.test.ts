import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  computeBackoffDelay,
  errorMessage,
  formatBytes,
  isJsonValue,
  isNodeCode,
  isRecord,
  stableStringify,
  toJsonValue,
  truncateCodePoints,
} from "@pico/core";
import {
  raceWithDeadline,
  raceWithDeadlineReject,
  scheduleDeadline,
  waitForAbortableDelay,
  waitForDelay,
} from "@pico/core/async";

/**
 * GOV-02（ADR-0012）：core 纯原语基座。
 *
 * 这些断言锁定“唯一实现”的边界语义；旧实现没有对应导出，测试会在导入阶段失败，
 * 迁移任务（GOV-05/06/07/08）不得在调用方重建同名本地实现。
 */

test("isRecord 只接受非 null、非数组对象", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord({ a: 1 }), true);
  assert.equal(isRecord(new Date()), true);
  assert.equal(isRecord(new Error("x")), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord(undefined), false);
  assert.equal(isRecord("object"), false);
  assert.equal(isRecord(1), false);
});

test("isJsonValue 只接受 JSON 可表示的值", () => {
  assert.equal(isJsonValue(null), true);
  assert.equal(isJsonValue("x"), true);
  assert.equal(isJsonValue(1.5), true);
  assert.equal(isJsonValue(false), true);
  assert.equal(isJsonValue({ a: [1, "x", null, { b: true }] }), true);
  assert.equal(isJsonValue(undefined), false);
  assert.equal(isJsonValue(Number.NaN), false);
  assert.equal(isJsonValue(Number.POSITIVE_INFINITY), false);
  assert.equal(
    isJsonValue(() => 1),
    false,
  );
  assert.equal(isJsonValue(Symbol("x")), false);
  assert.equal(isJsonValue(new Date()), false);
  assert.equal(isJsonValue({ a: undefined }), false);
});

test("toJsonValue 走 JSON 往返并拒绝不可序列化的值", () => {
  assert.deepEqual(toJsonValue({ a: undefined, b: 1, c: [undefined] }), { b: 1, c: [null] });
  assert.equal(toJsonValue(new Date(0)), "1970-01-01T00:00:00.000Z");
  assert.throws(() => toJsonValue(undefined), /cannot be represented as JSON/u);
  assert.throws(() => toJsonValue(() => 1), /cannot be represented as JSON/u);
});

test("stableStringify 递归排序键并遵循 JSON 的 undefined 语义", () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableStringify([undefined, 1]), "[null,1]");
  assert.equal(stableStringify([{ b: 1, a: 2 }, 3]), '[{"a":2,"b":1},3]');
  assert.equal(stableStringify(undefined), "undefined");
  assert.equal(stableStringify(null), "null");
  assert.equal(stableStringify("x"), '"x"');
  assert.equal(stableStringify({ z: [{ y: 2, x: 1 }], a: 0 }), '{"a":0,"z":[{"x":1,"y":2}]}');
});

test("errorMessage 与 isNodeCode 覆盖 Error 与跨边界普通对象", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage("boom"), "boom");
  assert.equal(errorMessage(null), "null");
  assert.equal(errorMessage({ message: "x" }), "[object Object]");

  assert.equal(isNodeCode(Object.assign(new Error("x"), { code: "ENOENT" }), "ENOENT"), true);
  assert.equal(isNodeCode({ code: "ENOENT" }, "ENOENT"), true);
  assert.equal(isNodeCode({ code: "ENOENT" }, "EACCES"), false);
  assert.equal(isNodeCode(null, "ENOENT"), false);
  assert.equal(isNodeCode("ENOENT", "ENOENT"), false);
});

test("computeBackoffDelay 指数增长、封顶且抖动有界", () => {
  const base = { baseMs: 1_000, maxMs: 60_000 } as const;
  assert.equal(computeBackoffDelay({ ...base, attempt: 0 }), 1_000);
  assert.equal(computeBackoffDelay({ ...base, attempt: 1 }), 2_000);
  assert.equal(computeBackoffDelay({ ...base, attempt: -3 }), 1_000);
  assert.equal(computeBackoffDelay({ ...base, attempt: 5 }), 32_000);
  assert.equal(computeBackoffDelay({ ...base, attempt: 6 }), 60_000);
  assert.equal(computeBackoffDelay({ ...base, attempt: 100 }), 60_000);
  assert.equal(computeBackoffDelay({ baseMs: 10, maxMs: 1_000, attempt: 1, factor: 3 }), 30);

  // 正向抖动：random()=0 不加，random()=1 达到上界；封顶只作用于基准。
  const jitter = { ...base, attempt: 0, jitterRatio: 0.25, random: () => 0 };
  assert.equal(computeBackoffDelay(jitter), 1_000);
  assert.equal(computeBackoffDelay({ ...jitter, random: () => 1 }), 1_250);
  assert.equal(
    computeBackoffDelay({ ...jitter, attempt: 6, random: () => 1 }),
    75_000,
    "抖动在封顶后的基准上叠加",
  );

  assert.throws(() => computeBackoffDelay({ baseMs: -1, maxMs: 10, attempt: 0 }), RangeError);
  assert.throws(
    () => computeBackoffDelay({ baseMs: 1, maxMs: Number.NaN, attempt: 0 }),
    RangeError,
  );
  assert.throws(
    () => computeBackoffDelay({ baseMs: 1, maxMs: 10, attempt: 0, factor: 0 }),
    RangeError,
  );
});

test("truncateCodePoints 按 code point 截断且不切断代理对", () => {
  assert.equal(truncateCodePoints("hello", 5), "hello");
  assert.equal(truncateCodePoints("hello", 4), "hell...");
  assert.equal(truncateCodePoints("hello", 4, ""), "hell");
  assert.equal(truncateCodePoints("😀😀😀", 2), "😀😀...");
  assert.equal(truncateCodePoints("😀😀", 1), "😀...");
  assert.equal(truncateCodePoints("hello", 0), "");
  assert.equal(truncateCodePoints("hello", -1), "");
});

test("formatBytes 使用 1024 进制并拒绝非有限/负数", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatBytes(1024 ** 3), "1.0 GB");
  assert.equal(formatBytes(1536, { decimals: 0 }), "2 KB");
  assert.equal(formatBytes(1536, { decimals: 2 }), "1.50 KB");
  assert.throws(() => formatBytes(-1), RangeError);
  assert.throws(() => formatBytes(Number.NaN), RangeError);
  assert.throws(() => formatBytes(Number.POSITIVE_INFINITY), RangeError);
});

test("waitForDelay 在事件循环中异步完成", async () => {
  const order: string[] = [];
  const pending = waitForDelay(1).then(() => order.push("delay"));
  order.push("sync");
  await pending;
  assert.deepEqual(order, ["sync", "delay"]);
});

test("raceWithDeadline 目标先完成返回 true，超时返回 false", async () => {
  assert.equal(await raceWithDeadline(Promise.resolve("done"), 100), true);
  // 真实定时器是原语语义本身；使用短延迟并只断言竞速结果。
  assert.equal(await raceWithDeadline(waitForDelay(50), 5), false);
  assert.equal(await raceWithDeadline([], 5), true);
  assert.equal(
    await raceWithDeadline([Promise.resolve(1), Promise.reject(new Error("ignored"))], 100),
    true,
    "数组形式走 allSettled：reject 也算已结算",
  );
});

test("raceWithDeadlineReject 保留目标结果/错误并在超时使用调用方错误", async () => {
  assert.equal(
    await raceWithDeadlineReject(Promise.resolve(7), 100, () => new Error("timeout")),
    7,
  );
  await assert.rejects(
    raceWithDeadlineReject(waitForDelay(50), 5, () => new Error("deadline")),
    /deadline/u,
  );
  await assert.rejects(
    raceWithDeadlineReject(Promise.reject(new Error("target failed")), 100, () => new Error("x")),
    /target failed/u,
  );
});

test("scheduleDeadline 触发一次且 cancel 后不再触发", async () => {
  const fired = Promise.withResolvers<void>();
  let count = 0;
  scheduleDeadline(() => {
    count += 1;
    fired.resolve();
  }, 1);
  await fired.promise;
  assert.equal(count, 1);

  let cancelled = false;
  const handle = scheduleDeadline(() => {
    cancelled = true;
  }, 10);
  handle.cancel();
  await waitForDelay(20);
  assert.equal(cancelled, false);
});

test("waitForAbortableDelay 支持正常完成、预取消与途中取消", async () => {
  await waitForAbortableDelay(1, new AbortController().signal);

  const preAborted = new AbortController();
  preAborted.abort(new Error("pre-aborted"));
  await assert.rejects(waitForAbortableDelay(100, preAborted.signal), /pre-aborted/u);

  const controller = new AbortController();
  const pending = waitForAbortableDelay(100, controller.signal);
  controller.abort(new Error("mid-flight"));
  await assert.rejects(pending, /mid-flight/u);
});

test("core 包保持零 workspace/第三方依赖（纯原语约束）", () => {
  const packageJson = JSON.parse(
    readFileSync(
      join(resolve(import.meta.dirname, "../../.."), "packages/core/package.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  assert.equal(packageJson["dependencies"], undefined);
  assert.equal(packageJson["peerDependencies"], undefined);
});
