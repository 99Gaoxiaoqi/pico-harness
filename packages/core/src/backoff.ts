/**
 * 退避计算纯原语（ADR-0012、GOV-07）。
 *
 * 只做数学计算，不负责睡眠/取消；定时器与 `AbortSignal` 由各层自行处理
 * （Node 定时器、浏览器定时器、移动端语义不同）。
 */

export interface BackoffDelayOptions {
  /** 第几次重试，0 表示第一次重试；负数按 0 处理。 */
  readonly attempt: number;
  /** 首次重试的基准延迟（毫秒）。 */
  readonly baseMs: number;
  /** 基准延迟上限（毫秒）。抖动可让最终返回值略高于它。 */
  readonly maxMs: number;
  /** 指数因子，默认 2。 */
  readonly factor?: number;
  /** 正向抖动比例 [0, 1]，默认 0；实际延迟 = 基准 + random() × 基准 × 比例。 */
  readonly jitterRatio?: number;
  /** 随机源，默认 `Math.random`；测试可注入以固定抖动。 */
  readonly random?: () => number;
}

/**
 * 有界指数退避：
 * `ceil(min(maxMs, baseMs × factor ** attempt) × (1 + random() × jitterRatio))`。
 *
 * `maxMs` 只封顶基准，抖动在其上叠加（与既有 provider-retry 的“正向抖动”一致）。
 * 参数非法（非有限/负数）抛出 `RangeError`，避免静默产出错误时序。
 */
export function computeBackoffDelay(options: BackoffDelayOptions): number {
  const factor = options.factor ?? 2;
  if (!Number.isFinite(options.baseMs) || options.baseMs < 0) {
    throw new RangeError(`baseMs must be a finite non-negative number, received ${options.baseMs}`);
  }
  if (!Number.isFinite(options.maxMs) || options.maxMs < 0) {
    throw new RangeError(`maxMs must be a finite non-negative number, received ${options.maxMs}`);
  }
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new RangeError(`factor must be a finite positive number, received ${factor}`);
  }
  const attempt = Number.isFinite(options.attempt) ? Math.max(0, Math.floor(options.attempt)) : 0;
  const base = Math.min(options.maxMs, options.baseMs * factor ** attempt);
  const jitterRatio = clamp01(options.jitterRatio ?? 0);
  const jitter = jitterRatio === 0 ? 0 : (options.random ?? Math.random)() * base * jitterRatio;
  return Math.ceil(base + jitter);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
