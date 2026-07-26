/**
 * 占位实现文件：Wave C 在此实现执行引擎。契约见 ./contracts.ts；不得改动契约签名。
 * 要点（5.3 [必须]）：
 *  - 单主技能；reflex 可抢占（先 abortCurrent('preempted') 等 onAbort 清理，再跑反射技能）；
 *  - 生命周期事件 skill.started/progress/completed/failed/aborted 广播事件总线 + journal 钩子；
 *  - 超时→中断→failed(timeout)；preconditions 先行；idempotencyKey 去重仅防重复入队；
 *  - 技能长时间无 progress 由外部看门狗联动（引擎 feed 'skill-progress'——经 deps.bus 或回调）。
 */
import type { ISkillEngine, ISkillRegistry, SkillEngineDeps } from "./contracts";

export function createSkillRegistry(): ISkillRegistry {
  throw new Error("not implemented: Wave C skills");
}

export function createSkillEngine(_deps: SkillEngineDeps): ISkillEngine {
  throw new Error("not implemented: Wave C skills");
}
