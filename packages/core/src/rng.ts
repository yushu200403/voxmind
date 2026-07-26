/**
 * 随机源注入：领域逻辑禁止直接 Math.random()。
 * @doc docs/16-coding-standards.md#166-确定性与可测试性-必须
 */
import { randomInt } from "node:crypto";

export interface Rng {
  /** [0, 1) */
  next(): number;
  /** [0, maxExclusive) 整数 */
  int(maxExclusive: number): number;
  pick<T>(arr: readonly T[]): T | undefined;
}

/** 可复现种子随机（mulberry32）。 */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (maxExclusive) => (maxExclusive <= 0 ? 0 : Math.floor(next() * maxExclusive)),
    pick: (arr) => (arr.length === 0 ? undefined : arr[Math.floor(next() * arr.length)]),
  };
}

/** 平台边界随机源（crypto 支撑）。 */
export function systemRng(): Rng {
  // randomInt 要求 max-min <= 2^48-1（真机 F-09 曾暴露 2**48 越界崩溃）
  const RAND_MAX = 2 ** 48 - 1;
  const next = (): number => randomInt(0, RAND_MAX) / RAND_MAX;
  return {
    next,
    int: (maxExclusive) => (maxExclusive <= 0 ? 0 : randomInt(0, maxExclusive)),
    pick: (arr) => (arr.length === 0 ? undefined : arr[randomInt(0, arr.length)]),
  };
}
