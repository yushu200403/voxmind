/**
 * 重启计数与退避（docs/09 §9.5 L3/L4）：滑动窗口计数 + 指数退避。
 *  - record()：窗口（windowMs）内计入本次后超过 maxRestartsInWindow → 'storm'（应升 L4）；
 *  - nextBackoffMs = baseBackoffMs * 2^(窗口内已记录次数-1)，封顶 maxBackoffMs；
 *  - 时间来自注入 Clock（monotonic），窗口边界上的旧记录视为已滑出。
 */
import type { IRestartTracker, RestartTrackerOpts } from "./contracts";

export function createRestartTracker(opts: RestartTrackerOpts): IRestartTracker {
  const { clock, windowMs, maxRestartsInWindow, baseBackoffMs, maxBackoffMs } = opts;
  let restarts: number[] = [];

  return {
    record() {
      const now = clock.monotonic();
      restarts = restarts.filter((t) => now - t < windowMs);
      restarts.push(now);
      const count = restarts.length;
      const nextBackoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (count - 1));
      return { verdict: count > maxRestartsInWindow ? "storm" : "ok", nextBackoffMs };
    },
    reset() {
      restarts = [];
    },
  };
}
