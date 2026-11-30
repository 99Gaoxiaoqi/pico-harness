import type { ScheduledDeadline } from "@pico/core/async";

/**
 * Node 专属：调度不会阻止宿主进程退出的可取消 deadline。
 *
 * 跨平台原语（`waitForDelay`/`scheduleDeadline`/`raceWithDeadline*`）在
 * `@pico/core/async`；`unref` 依赖 Node timer 句柄，故保留在 runtime-host，
 * 不进入 core。
 */
export function scheduleUnrefDeadline(
  callback: () => void,
  delayMs: number,
): ScheduledDeadline {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return {
    cancel: () => clearTimeout(timer),
  };
}

export type { ScheduledDeadline } from "@pico/core/async";
