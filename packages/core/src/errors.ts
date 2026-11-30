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

/**
 * 跨层稳定错误类别（ADR-0017）。
 *
 * 类别描述调用方“应如何处理”失败；具体 wire code 仍由各协议拥有并投影到类别。
 * 新增类别必须同时定义 profile，避免各层各自发明 HTTP 状态与重试语义。
 */
export const ERROR_CATEGORIES = [
  "invalid_params",
  "permission",
  "not_found",
  "conflict",
  "unavailable",
  "timeout",
  "internal",
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export interface ErrorCategoryProfile {
  /** Default status for HTTP-shaped transports; protocol layers may override per code. */
  readonly httpStatus: number;
  /**
   * Whether repeating the same request can change the outcome.
   * Timeout is false: the first attempt may still be executing, so automatic replay is unsafe.
   */
  readonly retryable: boolean;
}

export const ERROR_CATEGORY_PROFILES: Readonly<Record<ErrorCategory, ErrorCategoryProfile>> = {
  invalid_params: { httpStatus: 400, retryable: false },
  permission: { httpStatus: 403, retryable: false },
  not_found: { httpStatus: 404, retryable: false },
  conflict: { httpStatus: 409, retryable: false },
  unavailable: { httpStatus: 503, retryable: true },
  timeout: { httpStatus: 504, retryable: false },
  internal: { httpStatus: 500, retryable: false },
};

export function isErrorCategory(value: unknown): value is ErrorCategory {
  return typeof value === "string" && (ERROR_CATEGORIES as readonly string[]).includes(value);
}
