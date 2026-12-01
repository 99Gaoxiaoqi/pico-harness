const UNKNOWN_ERROR_MESSAGE = "Runtime 返回了未知错误。";

export function friendlyErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : UNKNOWN_ERROR_MESSAGE;
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  return friendlyRuntimeMessage(raw, code);
}

/**
 * Actionable fallback for operations whose failure would otherwise surface
 * opaque runtime text. Host-provided Chinese explanations still win (see
 * reportFailure); this only replaces technical text.
 */
export const ACTION_FAILURE_FALLBACKS: Readonly<Record<string, string>> = {
  "send-message": "发送未完成，任务内容已保留 · 重试",
};

/**
 * 把常见的技术性运行时错误归一化为可理解的中文提示 + 可操作建议，让普通用户知道
 * "出错了"和"该怎么做"，而非面对 socket/auth 英文报错。未匹配的原始错误原样返回。
 */
export function friendlyRuntimeMessage(raw: string, code?: string): string {
  if (code === "RUNTIME_UNAVAILABLE" || code === "RUNTIME_DISCONNECTED") {
    return "无法连接本地 Runtime，连接恢复后会自动重试；若持续失败可重启 Pico 桌面应用。";
  }
  if (code === "RUNTIME_REQUEST_TIMEOUT") {
    return "发送响应超时，原请求可能已经执行。请恢复发送结果，或查看原会话；草稿和待确认记录已保留。";
  }
  if (code === "SEND_RECOVERY_UNAVAILABLE") {
    return "Host 已无法提供这次发送的回执（仅保留最近 500 个结果）。原请求可能已经执行，请查看原会话；待确认记录已保留。";
  }
  if (code === "RUNTIME_AUTH_FAILED") {
    return "本地 Runtime 认证失败，请重启 Pico 桌面应用。";
  }
  const lower = raw.toLowerCase();
  if (/api key|unauthorized|\b401\b|invalid.*credential|authentication failed/.test(lower)) {
    return "模型凭证无效或未配置，请到“模型”页检查连接的 API Key。";
  }
  if (/econnrefused|etimedout|fetch failed|socket hang up|network error/.test(lower)) {
    return "无法连接本地 Runtime 或模型服务，请检查网络或重启 Pico。";
  }
  if (/rate limit|\b429\b|too many requests/.test(lower)) {
    return "请求过于频繁或触发限流，请稍后重试。";
  }
  return raw;
}

export function isUnknownErrorMessage(message: string): boolean {
  return message === UNKNOWN_ERROR_MESSAGE;
}
