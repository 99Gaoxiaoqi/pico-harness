import { ERROR_CATEGORY_PROFILES, type ErrorCategory } from "@pico/core";
import { remoteErrorCategory } from "@pico/protocol/remote";

export class GatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly retryable = false,
    readonly outcome: "not_executed" | "unknown" = "not_executed",
  ) {
    super(message);
    this.name = "GatewayError";
  }

  get category(): ErrorCategory {
    return remoteErrorCategory(this.code);
  }
}

/** User-facing copy stays here; wire status/retryability project from the core category. */
const GATEWAY_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_REQUEST: "请求格式或方法无效",
  VERSION_MISMATCH: "远程协议版本不兼容",
  FRAME_TOO_LARGE: "请求超过预算",
  INVALID_PARAMS: "请求参数无效",
  METHOD_NOT_FOUND: "该能力不支持远程访问",
  FORBIDDEN: "宿主拒绝此操作或能力不可用",
  NOT_FOUND: "资源不存在或不属于授权范围",
  CONFLICT: "资源已更新，请刷新后重试",
  RESET_REQUIRED: "历史版本发生变化，请重新同步",
  RUNTIME_UNAVAILABLE: "电脑 Runtime 暂时不可用",
  RUNTIME_DISCONNECTED: "电脑 Runtime 连接中断",
  RUNTIME_CLIENT_CLOSED: "电脑 Runtime 连接已关闭",
  RUNTIME_REQUEST_TIMEOUT: "请求等待超时；操作可能仍在执行",
  SEND_RECOVERY_UNAVAILABLE: "无法确认原发送结果，请查看会话后再决定是否重新发送",
  MCP_CONFIG_REVISION_CONFLICT: "MCP 配置已更新，请刷新",
};

/** HTTP status exceptions where the category default is too coarse for clients. */
const GATEWAY_ERROR_STATUS_OVERRIDES: Readonly<Record<string, number>> = {
  FRAME_TOO_LARGE: 413,
};

export function safeGatewayError(error: unknown, dispatched = false): GatewayError {
  if (error instanceof GatewayError) return error;
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "INTERNAL_ERROR";
  const message = GATEWAY_ERROR_MESSAGES[code];
  if (message === undefined) {
    return new GatewayError(
      "INTERNAL_ERROR",
      "网关处理失败，请查看电脑本机诊断",
      500,
      false,
      dispatched ? "unknown" : "not_executed",
    );
  }
  const profile = ERROR_CATEGORY_PROFILES[remoteErrorCategory(code)];
  return new GatewayError(
    code,
    message,
    GATEWAY_ERROR_STATUS_OVERRIDES[code] ?? profile.httpStatus,
    profile.retryable,
    dispatched ? "unknown" : "not_executed",
  );
}
