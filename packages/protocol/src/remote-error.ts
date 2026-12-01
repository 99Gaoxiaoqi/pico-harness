import { ERROR_CATEGORY_PROFILES, type ErrorCategory } from "@pico/core/errors";

/**
 * Remote wire code → core category (ADR-0017).
 *
 * Every remote/gateway/client layer projects its own wire names through this table;
 * status and retry defaults come from the core category profile, not local copies.
 */
export const REMOTE_ERROR_CATEGORIES: Readonly<Record<string, ErrorCategory>> = {
  INVALID_REQUEST: "invalid_params",
  INVALID_PARAMS: "invalid_params",
  INVALID_FRAME: "invalid_params",
  INVALID_ENDPOINT: "invalid_params",
  INVALID_RELAY: "invalid_params",
  INVALID_PAIRING: "invalid_params",
  INVALID_ADMIN_METHOD: "invalid_params",
  FRAME_TOO_LARGE: "invalid_params",
  PRIVATE_BIND_REQUIRED: "invalid_params",
  INVALID_AUTH: "permission",
  UNAUTHORIZED: "permission",
  FORBIDDEN: "permission",
  METHOD_NOT_FOUND: "permission",
  DEVICE_REVOKED: "permission",
  HOST_REVOKED: "permission",
  HOST_AUTH_FAILED: "permission",
  ADMIN_AUTH_FAILED: "permission",
  INVALID_INVITATION: "permission",
  PAIRING_EXPIRED: "permission",
  CERTIFICATE_ERROR: "permission",
  RELAY_IDENTITY_ERROR: "permission",
  NOT_FOUND: "not_found",
  CHANNEL_NOT_FOUND: "not_found",
  HOST_NOT_FOUND: "not_found",
  CONFLICT: "conflict",
  RESET_REQUIRED: "conflict",
  VERSION_MISMATCH: "conflict",
  GATEWAY_MISMATCH: "conflict",
  ALREADY_RUNNING: "conflict",
  HOST_ALREADY_CONNECTED: "conflict",
  SEND_RECOVERY_UNAVAILABLE: "conflict",
  MCP_CONFIG_REVISION_CONFLICT: "conflict",
  RUNTIME_UNAVAILABLE: "unavailable",
  RUNTIME_DISCONNECTED: "unavailable",
  RUNTIME_CLIENT_CLOSED: "unavailable",
  RATE_LIMITED: "unavailable",
  HOST_OFFLINE: "unavailable",
  HOST_LIMIT: "unavailable",
  CHANNEL_LIMIT: "unavailable",
  CONNECTION_LIMIT: "unavailable",
  CONNECTION_FAILED: "unavailable",
  DNS_ERROR: "unavailable",
  ADMIN_UNAVAILABLE: "unavailable",
  REQUEST_TIMEOUT: "timeout",
  RUNTIME_REQUEST_TIMEOUT: "timeout",
  ADMIN_TIMEOUT: "timeout",
  INTERNAL_ERROR: "internal",
  INVALID_RESULT: "internal",
  INVALID_RESPONSE: "internal",
  RUNTIME_INVALID_RESPONSE: "internal",
  RUNTIME_SHUTDOWN_UNCONFIRMED: "internal",
};

export function remoteErrorCategory(code: string): ErrorCategory {
  return REMOTE_ERROR_CATEGORIES[code] ?? "internal";
}

export class RemoteProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly outcome?: "not_executed" | "unknown",
  ) {
    super(message);
    this.name = "RemoteProtocolError";
  }

  get category(): ErrorCategory {
    return remoteErrorCategory(this.code);
  }

  get httpStatus(): number {
    return ERROR_CATEGORY_PROFILES[this.category].httpStatus;
  }
}
