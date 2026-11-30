/**
 * 错误相关纯原语（ADR-0012）。
 *
 * 不引入 Node 类型；浏览器 / 移动端 / worker 中的抛出值同样适用。
 */

import { isRecord } from "./json.js";

/** 把任意抛出值转换为可展示消息：`Error` 取 `message`，其余 `String()`。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * errno/Node 错误码判定。
 *
 * 接受 `Error`（含跨 realm 实例）与带 `code` 的普通对象，不要求 `instanceof Error`，
 * 因为跨 worker/IPC 的错误经常退化为普通对象。
 */
export function isNodeCode(error: unknown, code: string): boolean {
  return isRecord(error) && error["code"] === code;
}
