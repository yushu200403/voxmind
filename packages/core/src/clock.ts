/**
 * 时钟注入：领域逻辑禁止直接 Date.now()。
 * @doc docs/16-coding-standards.md#166-确定性与可测试性-必须
 */
export interface Clock {
  /** 墙钟毫秒（epoch）。 */
  now(): number;
  /** 单调毫秒（不受系统时间调整影响）。 */
  monotonic(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
};

/** 测试用手动时钟。 */
export class ManualClock implements Clock {
  private t: number;
  constructor(startMs = 1_000_000) {
    this.t = startMs;
  }
  now(): number {
    return this.t;
  }
  monotonic(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(ms: number): void {
    this.t = ms;
  }
}
