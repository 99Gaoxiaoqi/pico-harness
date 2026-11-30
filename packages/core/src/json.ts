/**
 * JSON / unknown 纯原语（ADR-0012）。
 *
 * core 不引入 Node/DOM/第三方依赖，所有层（含 storage、remote、mobile）可直接复用。
 * 语义对齐 `JSON.stringify` / `JSON.parse`：对象里的 `undefined` 属性在序列化时被忽略，
 * 数组里的 `undefined` 变成 `null`。
 */

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** `unknown` → 普通对象守卫；`null` 与数组不算对象。类实例（含 Error）算对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `unknown` → JSON 值守卫。
 *
 * 只接受 JSON 能表示的纯对象/数组/有限数字/字符串/布尔/`null`；
 * `undefined`、`NaN`/`Infinity`、函数、symbol、Date 等类实例均返回 false。
 */
export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isPlainObject(value) && Object.values(value).every(isJsonValue);
}

/**
 * 通过 JSON 序列化/反序列化把任意可序列化值转换为 JSON 值（丢弃原型与不可序列化字段）。
 *
 * 无法表示为 JSON 的值（顶层 `undefined`、函数、symbol、BigInt）抛出 `Error`。
 */
export function toJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Value cannot be represented as JSON");
  const parsed: unknown = JSON.parse(serialized);
  if (!isJsonValue(parsed)) throw new Error("Value cannot be represented as JSON value");
  return parsed;
}

/**
 * 键递归排序后的 JSON 字符串，用于稳定哈希/去重。
 *
 * 遵循 `JSON.stringify` 的 `undefined` 语义（对象属性丢弃、数组元素变 `null`）；
 * 顶层 `undefined`/函数/symbol 返回字符串 `"undefined"`，保证返回类型稳定。
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonKeys(value)) ?? "undefined";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJsonKeys(value[key])]),
  );
}
