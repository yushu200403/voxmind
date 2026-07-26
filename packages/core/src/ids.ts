/**
 * 单调 id 生成器：时间前缀（可排序）+ 进程内单调序号 + 随机尾。
 * 事件/追踪/技能调用 id 统一由此产生（禁用裸随机拼接）。
 * @doc docs/02-architecture.md#27-事件总线event-bus
 */
import type { Clock } from "./clock";
import type { Rng } from "./rng";

export type IdGenerator = () => string;

export function createIdGenerator(clock: Clock, rng: Rng, prefix = ""): IdGenerator {
  let lastTs = 0;
  let seq = 0;
  return () => {
    const ts = clock.now();
    if (ts === lastTs) {
      seq += 1;
    } else {
      lastTs = ts;
      seq = 0;
    }
    const rand = rng.int(36 ** 4).toString(36).padStart(4, "0");
    return `${prefix}${ts.toString(36)}-${seq.toString(36).padStart(3, "0")}-${rand}`;
  };
}
