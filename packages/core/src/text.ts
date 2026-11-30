/**
 * 文本/显示无关的纯原语（ADR-0012、GOV-06）。
 *
 * 按显示宽度截断、终端换行等能力属于 UI 层（依赖 string-width/wrap-ansi），不在 core。
 */

/**
 * 按 Unicode code point 截断，超长时追加 `suffix`（默认 `"..."`）。
 *
 * `maxLength` 是保留的 code point 数（suffix 不计入），因此不会切断代理对。
 * `maxLength <= 0` 返回空串。
 */
export function truncateCodePoints(value: string, maxLength: number, suffix = "..."): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= maxLength) return value;
  if (maxLength <= 0) return "";
  return `${codePoints.slice(0, Math.floor(maxLength)).join("")}${suffix}`;
}

export interface FormatBytesOptions {
  /** 超过 1024 后保留的小数位，默认 1。 */
  readonly decimals?: number;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/**
 * 人类可读字节数（1024 进制）。
 *
 * 只接受有限非负数，其余抛 `RangeError`；“未知大小”等展示文案由 UI 决定。
 * 小数位由调用方决定（`decimals`），便于不同界面保持各自精度。
 */
export function formatBytes(bytes: number, options: FormatBytesOptions = {}): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError(`formatBytes expects a finite non-negative number, received ${bytes}`);
  }
  const decimals = Number.isFinite(options.decimals)
    ? Math.max(0, Math.floor(options.decimals ?? 1))
    : 1;
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(decimals)} ${BYTE_UNITS[unitIndex]}`;
}
