/**
 * 跨平台 async/deadline 原语（ADR-0012）。
 *
 * 只使用 ECMAScript 内建与宿主 `setTimeout`，不 import Node/DOM/第三方类型，
 * 因此 Node、Electron renderer/sandbox、移动端与 Relay 共用同一实现。
 * Node 专属能力（`unref` 定时器）不在本模块，见 `@pico/runtime-host/deadline`。
 */

/** 宿主定时器句柄。core 不暴露 Node `Timeout` / DOM `number` 的具体类型。 */
type TimerHandle = unknown;

// 模块内最小声明：core 的 tsconfig 不含 DOM/Node lib，不能用全局定时器类型，
// 也不能把宿主句柄类型泄漏进公开面。
declare function setTimeout(handler: () => void, timeoutMs?: number): TimerHandle;
declare function clearTimeout(handle: TimerHandle): void;

/** 结构化 AbortSignal 视图，避免 core 依赖 DOM/Node lib。 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface ScheduledDeadline {
  cancel(): void;
}

/** Schedules a bounded retry/poll delay through the shared timing primitive. */
export function waitForDelay(delayMs: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, delayMs);
  return promise;
}

/** Schedule a cancellable deadline without exposing host-specific timer handles. */
export function scheduleDeadline(callback: () => void, delayMs: number): ScheduledDeadline {
  const timer = setTimeout(callback, delayMs);
  return {
    cancel: () => clearTimeout(timer),
  };
}

/** Wait for a delay but reject immediately if the caller's lifecycle is aborted. */
export function waitForAbortableDelay(delayMs: number, signal: AbortSignalLike): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onAbort = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    reject(signal.reason ?? abortError());
  };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, delayMs);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/** Races a target with a deadline; timeout is a normal incomplete result. */
export async function raceWithDeadline(
  target: Promise<unknown> | readonly Promise<unknown>[],
  timeoutMs: number,
): Promise<boolean> {
  if (Array.isArray(target)) {
    if (target.length === 0) return true;
    const timeout = Promise.withResolvers<false>();
    const timer = setTimeout(() => timeout.resolve(false), timeoutMs);
    try {
      return await Promise.race([
        Promise.allSettled(target).then((): true => true),
        timeout.promise,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const timeout = Promise.withResolvers<false>();
  const timer = setTimeout(() => timeout.resolve(false), timeoutMs);
  try {
    return await Promise.race([Promise.resolve(target).then((): true => true), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Races a target with a deadline; timeout rejects with the caller's error. */
export async function raceWithDeadlineReject<T>(
  target: Promise<T>,
  timeoutMs: number,
  errorFactory: (timeoutMs: number) => Error,
): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(errorFactory(timeoutMs)), timeoutMs);
  try {
    return await Promise.race([target, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}
