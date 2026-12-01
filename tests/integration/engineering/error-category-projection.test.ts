import assert from "node:assert/strict";
import test from "node:test";
import {
  ERROR_CATEGORIES,
  ERROR_CATEGORY_PROFILES,
  FINISH_REASONS,
  isErrorCategory,
  isFailedFinishReason,
  isTruncatedFinishReason,
  normalizeFinishReason,
} from "@pico/core";
import {
  RUNTIME_ERROR_CATEGORIES,
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
} from "@pico/protocol";
import { RemoteProtocolError, remoteErrorCategory } from "@pico/protocol/remote";
import { safeGatewayError } from "@pico/remote-gateway";
import { RelayError } from "@pico/remote-relay";

/**
 * GOV-27 / ADR-0017：错误类别在 core 定义，各层只投影 wire code。
 * 旧实现没有类别导出，本文件在导入阶段即失败。
 */

test("core 为每个错误类别提供唯一状态/重试画像", () => {
  assert.equal(new Set(ERROR_CATEGORIES).size, ERROR_CATEGORIES.length);
  for (const category of ERROR_CATEGORIES) {
    const profile = ERROR_CATEGORY_PROFILES[category];
    assert.ok(Number.isInteger(profile.httpStatus) && profile.httpStatus >= 400);
    assert.equal(typeof profile.retryable, "boolean");
    assert.equal(isErrorCategory(category), true);
  }
  assert.equal(isErrorCategory("mystery"), false);
  assert.equal(isErrorCategory(undefined), false);
});

test("runtime wire code 全部投影到 core 类别", () => {
  const codes = Object.values(RUNTIME_ERROR_CODES);
  assert.deepEqual(Object.keys(RUNTIME_ERROR_CATEGORIES).sort(), codes.slice().sort());
  for (const code of codes) {
    const error = new RuntimeProtocolError(code, "x");
    assert.ok(ERROR_CATEGORIES.includes(error.category));
    assert.equal(error.category, RUNTIME_ERROR_CATEGORIES[code]);
    assert.equal(error.httpStatus, ERROR_CATEGORY_PROFILES[error.category].httpStatus);
    assert.equal(error.retryable, ERROR_CATEGORY_PROFILES[error.category].retryable);
  }
});

test("gateway wire 契约由 core 类别投影保持", () => {
  const expected: Readonly<Record<string, readonly [number, boolean]>> = {
    INVALID_REQUEST: [400, false],
    VERSION_MISMATCH: [409, false],
    FRAME_TOO_LARGE: [413, false],
    INVALID_PARAMS: [400, false],
    METHOD_NOT_FOUND: [403, false],
    FORBIDDEN: [403, false],
    NOT_FOUND: [404, false],
    CONFLICT: [409, false],
    RESET_REQUIRED: [409, false],
    RUNTIME_UNAVAILABLE: [503, true],
    RUNTIME_DISCONNECTED: [503, true],
    RUNTIME_CLIENT_CLOSED: [503, true],
    RUNTIME_REQUEST_TIMEOUT: [504, false],
    SEND_RECOVERY_UNAVAILABLE: [409, false],
    MCP_CONFIG_REVISION_CONFLICT: [409, false],
  };
  for (const [code, [status, retryable]] of Object.entries(expected)) {
    const safe = safeGatewayError({ code, message: "wire" });
    assert.equal(safe.code, code);
    assert.equal(safe.status, status);
    assert.equal(safe.retryable, retryable);
    assert.equal(safe.category, remoteErrorCategory(code));
  }
  const unknown = safeGatewayError({ code: "NOT_A_WIRE_CODE" });
  assert.equal(unknown.code, "INTERNAL_ERROR");
  assert.equal(unknown.status, 500);
  assert.equal(unknown.category, "internal");
});

test("RemoteProtocolError 与 RelayError 从各自 wire code 投影类别", () => {
  assert.equal(new RemoteProtocolError("UNAUTHORIZED", "x").category, "permission");
  assert.equal(new RemoteProtocolError("RUNTIME_UNAVAILABLE", "x").category, "unavailable");
  assert.equal(new RemoteProtocolError("NEW_REMOTE_CODE", "x").category, "internal");

  const relayExpected: Readonly<Record<string, readonly [number, string]>> = {
    RATE_LIMITED: [429, "unavailable"],
    BYTE_RATE_LIMITED: [429, "unavailable"],
    INVALID_INVITATION: [403, "permission"],
    INVALID_FRAME: [400, "invalid_params"],
    FRAME_TOO_LARGE: [400, "invalid_params"],
    NOT_FOUND: [404, "not_found"],
    ALREADY_RUNNING: [409, "conflict"],
    HOST_LIMIT: [503, "unavailable"],
    ADMIN_TIMEOUT: [504, "timeout"],
    ADMIN_FAILED: [500, "internal"],
  };
  for (const [code, [status, category]] of Object.entries(relayExpected)) {
    const error = new RelayError(code);
    assert.equal(error.httpStatus, status);
    assert.equal(error.category, category);
  }
});

test("finishReason 归一化覆盖 SDK 别名与失败状态", () => {
  for (const reason of FINISH_REASONS) assert.equal(normalizeFinishReason(reason), reason);
  assert.equal(normalizeFinishReason("tool-calls"), "tool_calls");
  assert.equal(normalizeFinishReason("content-filter"), "content_filter");
  assert.equal(normalizeFinishReason("provider-specific"), "unknown");
  assert.equal(normalizeFinishReason(undefined), "unknown");
  assert.equal(normalizeFinishReason(42), "unknown");

  assert.equal(isTruncatedFinishReason("length"), true);
  assert.equal(isTruncatedFinishReason("stop"), false);
  assert.equal(isTruncatedFinishReason(undefined), false);
  assert.equal(isFailedFinishReason("error"), true);
  assert.equal(isFailedFinishReason("interrupted"), true);
  assert.equal(isFailedFinishReason("other"), false);
  assert.equal(isFailedFinishReason("stop"), false);
  assert.equal(isFailedFinishReason("unknown"), false);
});
