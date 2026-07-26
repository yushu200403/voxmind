/**
 * 世界模型（黑板）内部存储：单写者（仅感知层调用写入方法），Agent 只读。
 * - 信念带新鲜度元数据（Belief；4.2.5 [必须]）；
 * - 实体每批全量替换；地标去重合并；兴趣点 LRU 缓存（每 8 版懒惰重查 + blockAt 复核）；
 * - 死亡/换维度重置实体与 POI（地标保留）；掉线标 stale。
 * @doc docs/04-perception-worldmodel.md#42-world-model黑板数据结构
 */
import type {
  BlockObs,
  Clock,
  EntityObs,
  EnvState,
  ILogger,
  InventoryState,
  SelfState,
  Unsub,
  Vec3,
  WorldStateBatch,
} from "@voxmind/core";
import { dist } from "@voxmind/core";
import type { WorldSourceView } from "@voxmind/mc-adapter";
import type { Belief, IWorldModel, LandmarkKind, LandmarkRef } from "./contracts";

// ── 常量（内置默认；如需外化可提契约变更）──────────────
export const STALE_DEFAULTS = { selfMs: 2_000, inventoryMs: 5_000, envMs: 10_000 } as const;

const POI_CAPACITY = 128;
const POI_REFRESH_EVERY_VERSIONS = 8;
const POI_MAX_DIST = 32;
const POI_QUERY_COUNT = 64;
/** 同 kind 且坐标相近（≤4 格）的地标视为同一处，登记时合并更新。 */
const LANDMARK_MERGE_DIST = 4;

const BED_COLORS = [
  "white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray",
  "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black",
];

/** 内置兴趣方块名单：矿石/原木/工作台/熔炉/箱子/床/岩浆/水。 */
export const INTEREST_BLOCKS: readonly string[] = [
  // 矿石
  "coal_ore", "deepslate_coal_ore",
  "iron_ore", "deepslate_iron_ore",
  "copper_ore", "deepslate_copper_ore",
  "gold_ore", "deepslate_gold_ore", "nether_gold_ore",
  "diamond_ore", "deepslate_diamond_ore",
  "emerald_ore", "deepslate_emerald_ore",
  "lapis_ore", "deepslate_lapis_ore",
  "redstone_ore", "deepslate_redstone_ore",
  "nether_quartz_ore", "ancient_debris",
  // 原木
  "oak_log", "birch_log", "spruce_log", "jungle_log",
  "acacia_log", "dark_oak_log", "mangrove_log", "cherry_log",
  // 交互方块
  "crafting_table", "furnace", "blast_furnace", "smoker", "chest", "barrel",
  ...BED_COLORS.map((c) => `${c}_bed`),
  // 危险/资源液体
  "lava", "water",
];

const posKey = (v: Vec3): string => `${v.x},${v.y},${v.z}`;

const copyEntity = (e: EntityObs): EntityObs => ({ ...e, position: { ...e.position } });
const copyBlock = (b: BlockObs): BlockObs => ({ name: b.name, position: { ...b.position } });
const copyLandmark = (lm: LandmarkRef): LandmarkRef => ({ ...lm, position: { ...lm.position } });

interface LandmarkEntry {
  lm: LandmarkRef;
  /** 单调登记序号：landmark(kind) 取该 kind 中最近登记（touch 最大）者。 */
  touch: number;
}

/** 内部可写世界模型（对外只暴露 IWorldModel 只读面）。 */
export interface WorldModelStore extends IWorldModel {
  /** 应用一个状态批（单写者路径）；env.dimension 变化时先清空间信念。 */
  applyBatch(batch: WorldStateBatch): { dimensionChanged: boolean };
  /** 死亡等跃迁：重置实体与 POI（地标/信念保留），递增版本。 */
  resetSpatial(): void;
  setConnectionStale(stale: boolean): void;
  registerLandmark(lm: LandmarkRef): void;
  onWorldChanged(cb: (version: number) => void): Unsub;
}

export function createWorldModel(deps: {
  view: WorldSourceView;
  clock: Clock;
  logger: ILogger;
}): WorldModelStore {
  const { view, clock, logger } = deps;

  let version = 0;
  let selfBelief: Belief<SelfState> | null = null;
  let invBelief: Belief<InventoryState> | null = null;
  let envBelief: Belief<EnvState> | null = null;
  let entities: EntityObs[] = [];
  const landmarkEntries: LandmarkEntry[] = [];
  let landmarkTouchSeq = 0;
  let stale = false;

  // POI：LRU（Map 插入序 = 最旧在前）；懒惰刷新。
  const poi = new Map<string, BlockObs>();
  let poiLastRefreshVersion = Number.NEGATIVE_INFINITY;

  const changedCbs = new Set<(version: number) => void>();

  const bump = (): void => {
    version += 1;
    for (const cb of [...changedCbs]) {
      try {
        cb(version);
      } catch (e) {
        logger.warn("perception.world_changed_cb_error", { error: String(e) });
      }
    }
  };

  const clearSpatial = (): void => {
    entities = [];
    poi.clear();
    poiLastRefreshVersion = Number.NEGATIVE_INFINITY;
  };

  const refreshPoiIfDue = (): void => {
    if (version - poiLastRefreshVersion < POI_REFRESH_EVERY_VERSIONS) return;
    poiLastRefreshVersion = version;
    const found = view.findBlocks([...INTEREST_BLOCKS], { maxDist: POI_MAX_DIST, count: POI_QUERY_COUNT });
    for (const b of found) {
      const key = posKey(b.position);
      poi.delete(key); // LRU touch：删后重插到末尾
      poi.set(key, copyBlock(b));
    }
    while (poi.size > POI_CAPACITY) {
      const oldest = poi.keys().next().value;
      if (oldest === undefined) break;
      poi.delete(oldest);
    }
  };

  /** 命中后用实时 blockAt 复核（仅已加载区块；docs/04 · 4.2.2）。 */
  const prunePoi = (): void => {
    for (const [key, b] of [...poi]) {
      if (!view.isChunkLoaded(b.position)) continue;
      const live = view.blockAt(b.position);
      if (live === null || live.name !== b.name) poi.delete(key);
    }
  };

  return {
    version: () => version,
    self: () => selfBelief,
    inventory: () => invBelief,
    env: () => envBelief,
    entities: () => entities.map(copyEntity),
    hostiles: (radius: number) =>
      entities
        .filter((e) => e.category === "hostile" && e.distance <= radius)
        .sort((a, b) => a.distance - b.distance || a.id - b.id)
        .map(copyEntity),
    landmarks: () =>
      [...landmarkEntries]
        .sort((a, b) => (a.lm.kind < b.lm.kind ? -1 : a.lm.kind > b.lm.kind ? 1 : a.touch - b.touch))
        .map((en) => copyLandmark(en.lm)),
    landmark: (kind: LandmarkKind) => {
      let best: LandmarkEntry | undefined;
      for (const en of landmarkEntries) {
        if (en.lm.kind === kind && (best === undefined || en.touch > best.touch)) best = en;
      }
      return best ? copyLandmark(best.lm) : null;
    },
    pointsOfInterest: (filterNames?: string[]) => {
      refreshPoiIfDue();
      prunePoi();
      const origin = selfBelief?.value.position ?? { x: 0, y: 0, z: 0 };
      let list = [...poi.values()];
      if (filterNames !== undefined) list = list.filter((b) => filterNames.includes(b.name));
      return list
        .sort((a, b) => {
          const d = dist(origin, a.position) - dist(origin, b.position);
          if (d !== 0) return d;
          const n = a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
          return n !== 0 ? n : posKey(a.position) < posKey(b.position) ? -1 : 1;
        })
        .map(copyBlock);
    },
    connectionStale: () => stale,

    applyBatch: (batch) => {
      const now = clock.now();
      let dimensionChanged = false;
      if (
        batch.env !== undefined &&
        envBelief !== null &&
        envBelief.value.dimension !== batch.env.dimension
      ) {
        dimensionChanged = true;
        clearSpatial();
        logger.debug("perception.dimension_changed", {
          from: envBelief.value.dimension,
          to: batch.env.dimension,
        });
      }
      if (batch.self !== undefined) {
        selfBelief = { value: batch.self, observedAt: now, source: "live", staleAfterMs: STALE_DEFAULTS.selfMs };
      }
      if (batch.inventory !== undefined) {
        invBelief = { value: batch.inventory, observedAt: now, source: "live", staleAfterMs: STALE_DEFAULTS.inventoryMs };
      }
      if (batch.env !== undefined) {
        envBelief = { value: batch.env, observedAt: now, source: "live", staleAfterMs: STALE_DEFAULTS.envMs };
      }
      if (batch.entities !== undefined) {
        entities = batch.entities.map(copyEntity);
      }
      bump();
      return { dimensionChanged };
    },

    resetSpatial: () => {
      clearSpatial();
      bump();
    },

    setConnectionStale: (v) => {
      if (stale === v) return;
      stale = v;
      bump();
    },

    registerLandmark: (lm) => {
      const near = landmarkEntries.find(
        (en) => en.lm.kind === lm.kind && dist(en.lm.position, lm.position) <= LANDMARK_MERGE_DIST,
      );
      landmarkTouchSeq += 1;
      if (near !== undefined) {
        near.lm = copyLandmark(lm);
        near.touch = landmarkTouchSeq;
      } else {
        landmarkEntries.push({ lm: copyLandmark(lm), touch: landmarkTouchSeq });
      }
    },

    onWorldChanged: (cb) => {
      changedCbs.add(cb);
      return () => changedCbs.delete(cb);
    },
  };
}
