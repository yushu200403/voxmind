/**
 * 占位实现文件：Wave C 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - 消费 IWorldSource.onState/onEvent，单写者更新世界模型并递增 version；
 *  - 聚合规则（4.3 [必须]）：去抖/阈值/状态沿/进出半径/背压合并（perception.summary）；
 *  - 语义事件经注入的 IEventBus 发布（类型见 core 事件目录 perception.*）；
 *  - 快照投影：确定性（同状态同配置同快照）、预算裁剪优先级 威胁>自身>目标资源>环境>远处细节，
 *    过期信念标注"(可能已过期)"；
 *  - 死亡/重生/换维度重置空间信念；掉线冻结并标 stale。
 */
import type { Clock, IEventBus, ILogger } from "@voxmind/core";
import type { IWorldSource } from "@voxmind/mc-adapter";
import type { PerceptionHandle, PerceptionTuning } from "./contracts";

export function createPerception(_deps: {
  source: IWorldSource;
  bus: IEventBus;
  clock: Clock;
  logger: ILogger;
  owners: string[];
  tuning?: PerceptionTuning;
}): PerceptionHandle {
  throw new Error("not implemented: Wave C perception");
}
