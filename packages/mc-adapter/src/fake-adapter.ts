/**
 * 占位实现文件：Wave B 在此实现可编排 FakeAdapter（10.6.3）。契约见 ./contracts.ts。
 * 要点：
 *  - 简化世界：方块表（坐标→名称）、实体表、自身状态、背包（合成/熔炼按 game-data 真值可选注入，
 *    默认允许任意配方成功以便单测聚焦流程——但 craft 应在背包中增减物品）；
 *  - 动作默认立即成功并写 actionLog；failNext/delayNext 可注入失败与延迟；
 *  - tick(ms) 驱动 onState 批与队列中的延迟动作；
 *  - moveTo 直接把 self.position 设为目标（可用 delayNext 模拟耗时）；
 *  - 不依赖 mineflayer——纯内存实现，测试快速稳定。
 */
import type { FakeAdapterHandle, FakeWorldSetup } from "./contracts";

export function createFakeAdapter(_setup?: FakeWorldSetup): FakeAdapterHandle {
  throw new Error("not implemented: Wave B mc-adapter");
}
