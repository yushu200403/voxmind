/**
 * 占位实现文件：Wave B 在此实现真实 Mineflayer 适配。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - 唯一 import mineflayer / mineflayer-pathfinder 的文件（含子模块拆分亦限于本包内部）；
 *  - 状态批降频（如 4Hz 全量 self/entities/env/inventory 视图 + seq 递增），原始高频事件不外泄；
 *  - pathfinder：注入分帧预算（单 tick ≤ 40ms、单次规划 ≤ 2s，10.3.1）；moveTo 超时/可中断/停止语义可靠；
 *  - 错误一律归一化为 ActFailure/DomainError（server-rejected/unreachable/adapter-error...），不外抛上游异常；
 *  - 自动重连：指数退避 + 上限 + 抖动（10.8）；重连成功发 connected 事件（感知层据此重建）；
 *  - stopAll：清 pathfinder 目标、停挖掘、松开所有控制键。
 */
import type { McAdapter } from "./contracts";

export interface MineflayerAdapterOpts {
  /** 状态批发布间隔 ms（默认 250）。 */
  stateIntervalMs?: number;
}

export function createMineflayerAdapter(_opts?: MineflayerAdapterOpts): McAdapter {
  throw new Error("not implemented: Wave B mc-adapter");
}
