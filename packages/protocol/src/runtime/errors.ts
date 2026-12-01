// Protocol error identities and construction shared by transport and domain boundaries.

import { ERROR_CATEGORY_PROFILES, type ErrorCategory } from "@pico/core/errors";

export const RUNTIME_ERROR_CODES = {
  INVALID_JSON: "INVALID_JSON",
  VERSION_MISMATCH: "VERSION_MISMATCH",
  INVALID_KIND: "INVALID_KIND",
  INVALID_AUTH: "INVALID_AUTH",
  INVALID_REQUEST: "INVALID_REQUEST",
  METHOD_NOT_FOUND: "METHOD_NOT_FOUND",
  INVALID_PARAMS: "INVALID_PARAMS",
  FRAME_TOO_LARGE: "FRAME_TOO_LARGE",
  CONFLICT: "CONFLICT",
  RESET_REQUIRED: "RESET_REQUIRED",
  NOT_FOUND: "NOT_FOUND",
  FORBIDDEN: "FORBIDDEN",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  /** Attachment validation failed before a user message or run was accepted. */
  ATTACHMENT_REJECTED: "ATTACHMENT_REJECTED",
  SEND_RECOVERY_UNAVAILABLE: "SEND_RECOVERY_UNAVAILABLE",
} as const;

export type RuntimeErrorCode = (typeof RUNTIME_ERROR_CODES)[keyof typeof RUNTIME_ERROR_CODES];

/** Runtime wire code → core category. Wire names stay protocol-owned; semantics do not. */
export const RUNTIME_ERROR_CATEGORIES: Readonly<Record<RuntimeErrorCode, ErrorCategory>> = {
  INVALID_JSON: "invalid_params",
  VERSION_MISMATCH: "conflict",
  INVALID_KIND: "invalid_params",
  INVALID_AUTH: "permission",
  INVALID_REQUEST: "invalid_params",
  METHOD_NOT_FOUND: "permission",
  INVALID_PARAMS: "invalid_params",
  FRAME_TOO_LARGE: "invalid_params",
  CONFLICT: "conflict",
  RESET_REQUIRED: "conflict",
  NOT_FOUND: "not_found",
  FORBIDDEN: "permission",
  INTERNAL_ERROR: "internal",
  ATTACHMENT_REJECTED: "invalid_params",
  SEND_RECOVERY_UNAVAILABLE: "conflict",
};

export function runtimeErrorCategory(code: RuntimeErrorCode): ErrorCategory {
  return RUNTIME_ERROR_CATEGORIES[code];
}

export class RuntimeProtocolError extends Error {
  readonly code: RuntimeErrorCode;

  constructor(code: RuntimeErrorCode, message: string);
  constructor(code: RuntimeErrorCode, message: string) {
    super(message);
    this.name = "RuntimeProtocolError";
    this.code = code;
  }

  get category(): ErrorCategory {
    return runtimeErrorCategory(this.code);
  }

  get httpStatus(): number {
    return ERROR_CATEGORY_PROFILES[this.category].httpStatus;
  }

  get retryable(): boolean {
    return ERROR_CATEGORY_PROFILES[this.category].retryable;
  }
}

export function isRuntimeErrorCode(value: unknown): value is RuntimeErrorCode {
  return (
    typeof value === "string" &&
    (Object.values(RUNTIME_ERROR_CODES) as readonly string[]).includes(value)
  );
}

export function protocolError(code: RuntimeErrorCode, message: string): RuntimeProtocolError {
  return new RuntimeProtocolError(code, message);
}

export function invalidParams(message: string): RuntimeProtocolError {
  return protocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, message);
}

export function invalidResult(message: string): RuntimeProtocolError {
  return protocolError(RUNTIME_ERROR_CODES.INVALID_REQUEST, `Runtime 响应不兼容: ${message}`);
}
