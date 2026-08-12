/**
 * createPerception：装配世界模型（单写者）+ 聚合器 + 查询 + 快照投影。
 * - 消费 source.onState 状态批：更新信念（observedAt=clock.now()、source:'live'）、
 *   实体全量替换、version++ 并触发 onWorldChanged；env.dimension 变化重置实体/POI；
 * - 消费 source.onEvent：死亡重置空间信念（地标保留）；disconnected/kicked → connectionStale，
 *   connected → 恢复；其余交聚合器映射为语义事件（经注入 bus 发布）；
 * - arrived/path.blocked 本层不产生（见 README）。
 * @doc docs/04-perception-worldmodel.md
 */
import type { Clock, IEventBus, ILogger, NormalizedMcEvent, Unsub, WorldStateBatch } from "@voxmind/core";
import type { IWorldSource } from "@voxmind/mc-adapter";
import type { PerceptionHandle, PerceptionTuning } from "./contracts";
import { createAggregator } from "./aggregator";
import { createProjector } from "./projector";
import { createQuery } from "./query";
import { createWorldModel } from "./world-model";

export function createPerception(deps: {
  source: IWorldSource;
  bus: IEventBus;
  clock: Clock;
  logger: ILogger;
  owners: string[];
  /** 本玩家用户名（成就广播归属判定；runtime 传 config.server.username）。可选扩展，不影响既有调用方。 */
  selfUsername?: string;
  tuning?: PerceptionTuning;
}): PerceptionHandle {
  const { source, bus, clock, owners } = deps;
  const logger = deps.logger.child({ module: "perception" });
  const view = source.view();

  const model = createWorldModel({ view, clock, logger });
  const aggregator = createAggregator({
    bus,
    clock,
    logger,
    owners,
    ...(deps.selfUsername !== undefined ? { selfUsername: deps.selfUsername } : {}),
    ...(deps.tuning !== undefined ? { tuning: deps.tuning } : {}),
  });
  const projector = createProjector({
    model,
    view,
    clock,
    ...(deps.tuning !== undefined ? { tuning: deps.tuning } : {}),
  });
  const query = createQuery({ model, view, projector });

  const handleBatch = (batch: WorldStateBatch): void => {
    const { dimensionChanged } = model.applyBatch(batch);
    if (dimensionChanged) aggregator.resetHostiles();
    aggregator.onBatch(batch);
  };

  const handleEvent = (e: NormalizedMcEvent): void => {
    switch (e.kind) {
      case "death":
        model.resetSpatial();
        aggregator.resetHostiles();
        logger.info("perception.spatial_reset", { cause: "death" });
        break;
      case "disconnected":
      case "kicked":
        model.setConnectionStale(true);
        break;
      case "connected":
        model.setConnectionStale(false);
        break;
      default:
        break;
    }
    aggregator.onEvent(e);
  };

  let subs: Unsub[] = [];
  let started = false;

  return {
    worldModel: model,
    query,
    projector,
    registerLandmark: (lm) => model.registerLandmark(lm),
    start: () => {
      if (started) return;
      started = true;
      subs = [source.onState(handleBatch), source.onEvent(handleEvent)];
      logger.info("perception.started");
    },
    stop: () => {
      if (!started) return;
      started = false;
      for (const u of subs) u();
      subs = [];
      aggregator.flush();
      logger.info("perception.stopped");
    },
    onWorldChanged: (cb) => model.onWorldChanged(cb),
  };
}
