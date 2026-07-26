/**
 * 进程内看门狗：多来源喂狗 + 超时判卡（docs/09 §9.4）。
 * 时间全部来自注入 Clock（monotonic），测试用 ManualClock + 手动 tick()；
 * start() 只是用真 setInterval 周期性调 tick()，不参与判卡语义。
 * 去抖：同一 source 卡死只报一次，feed（或重新 arm）后恢复可再报。
 */
import type { Clock, ILogger } from "@voxmind/core";
import { noopLogger } from "@voxmind/core";
import type { IWatchdog, StuckSignal, WatchdogSourceSpec } from "./contracts";

interface SourceState {
  spec: WatchdogSourceSpec;
  lastFeed: number;
  /** 去抖标记：本轮卡死已上报，feed 后清除。 */
  reported: boolean;
}

export function createWatchdog(opts: {
  clock: Clock;
  checkIntervalMs?: number;
  logger?: ILogger;
}): IWatchdog & { tick(): void } {
  const { clock } = opts;
  const logger = opts.logger ?? noopLogger;
  const checkIntervalMs = opts.checkIntervalMs ?? 1000;

  const sources = new Map<string, SourceState>();
  const listeners = new Set<(s: StuckSignal) => void>();
  let timer: NodeJS.Timeout | undefined;

  const tick = (): void => {
    const now = clock.monotonic();
    for (const st of sources.values()) {
      if (st.reported) continue;
      const sinceFeedMs = now - st.lastFeed;
      if (sinceFeedMs <= st.spec.timeoutMs) continue;
      st.reported = true;
      const signal: StuckSignal = {
        kind: st.spec.kind,
        detail: `source '${st.spec.source}' not fed for ${sinceFeedMs}ms (timeout ${st.spec.timeoutMs}ms)`,
        class: st.spec.class ?? "generic",
      };
      logger.warn("watchdog.stuck", {
        source: st.spec.source,
        kind: signal.kind,
        class: signal.class,
        sinceFeedMs,
        timeoutMs: st.spec.timeoutMs,
      });
      for (const cb of listeners) {
        try {
          cb(signal);
        } catch (e) {
          // 回调异常不打断其他订阅者与后续检查；留痕不吞错。
          logger.error("watchdog.callback_failed", {
            source: st.spec.source,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }
  };

  return {
    arm(spec) {
      sources.set(spec.source, { spec, lastFeed: clock.monotonic(), reported: false });
      logger.debug("watchdog.armed", { source: spec.source, timeoutMs: spec.timeoutMs });
    },
    disarm(source) {
      sources.delete(source);
      logger.debug("watchdog.disarmed", { source });
    },
    feed(source) {
      const st = sources.get(source);
      if (st === undefined) return; // 未 arm 的来源喂狗视为 no-op
      st.lastFeed = clock.monotonic();
      st.reported = false;
    },
    onStuck(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    start() {
      if (timer !== undefined) return;
      timer = setInterval(tick, checkIntervalMs);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    tick,
  };
}
