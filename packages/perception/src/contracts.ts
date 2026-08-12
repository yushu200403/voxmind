/**
 * 感知契约：世界模型（黑板）、查询、快照投影。
 * @doc docs/04-perception-worldmodel.md#42-world-model黑板数据结构
 * @doc docs/04-perception-worldmodel.md#45-感知查询接口perceptionquery
 */
import type {
  BlockObs,
  EntityObs,
  EnvState,
  InspectionTargetKind,
  InventoryState,
  ItemReq,
  SelfState,
  SpatialContext,
  TargetInspection,
  Unsub,
  Vec3,
} from "@voxmind/core";

// ── 信念元数据（4.2.5 [必须]）─────────────────────────
export type BeliefSource = "live" | "cached" | "inferred" | "memory";

export interface Belief<T> {
  value: T;
  observedAt: number;
  source: BeliefSource;
  staleAfterMs: number;
}

// ── 地标（4.2.4）──────────────────────────────────────
export type LandmarkKind =
  | "spawn"
  | "bed"
  | "home"
  | "chest"
  | "crafting_table"
  | "furnace"
  | "ore_vein"
  | "village"
  | "portal"
  | "custom";

export interface LandmarkRef {
  kind: LandmarkKind;
  position: Vec3;
  dimension: string;
  label?: string;
  observedAt: number;
}

// ── 世界模型（只读视图；写入仅感知层）──────────────────
export interface IWorldModel {
  version(): number;
  self(): Belief<SelfState> | null;
  inventory(): Belief<InventoryState> | null;
  env(): Belief<EnvState> | null;
  entities(): EntityObs[];
  hostiles(radius: number): EntityObs[];
  landmarks(): LandmarkRef[];
  landmark(kind: LandmarkKind): LandmarkRef | null;
  /** 兴趣点缓存（资源/危险/交互方块；LRU 有界）。 */
  pointsOfInterest(filterNames?: string[]): BlockObs[];
  connectionStale(): boolean;
}

// ── 感知查询（4.5；Agent Loop 的只读工具面）────────────
export interface BlockFilter {
  names: string[];
}

export interface EntityFilter {
  ids?: number[];
  kinds?: string[];
  category?: EntityObs["category"];
  maxDist?: number;
}

export type TargetQuery =
  | { kind: Exclude<InspectionTargetKind, "entity">; position: Vec3; entityId?: never }
  | { kind: "entity"; position: Vec3; entityId?: number }
  | { kind: "entity"; position?: Vec3; entityId: number };

export interface IPerceptionQuery {
  self(): SelfState | null;
  env(): EnvState | null;
  blockAt(pos: Vec3): BlockObs | null;
  nearestBlock(filter: BlockFilter, maxDist?: number): BlockObs | null;
  blocksInRadius(filter: BlockFilter, r: number, limit?: number): BlockObs[];
  nearestEntity(filter: EntityFilter): EntityObs | null;
  hostilesNear(r: number): EntityObs[];
  inventory(): InventoryState | null;
  hasItems(req: ItemReq[]): { ok: boolean; missing: ItemReq[] };
  landmark(kind: LandmarkKind): LandmarkRef | null;
  /** 允许返回 'unknown'；决策不得把预算耗尽误判为不可达。 */
  pathProbe(to: Vec3, budgetMs: number): Promise<"reachable" | "unreachable" | "unknown">;
  /** 玩家脚边的有界几何摘要；radius 会被 Adapter 限制在 1–4 格。 */
  spatialContext(radius?: number): SpatialContext | null;
  /** 检查指定方块/实体/位置的距离、视线和即时交互可供性。 */
  inspectTarget(target: TargetQuery): TargetInspection | null;
  snapshot(profile: ProjectionProfile, tokenBudget?: number): Snapshot;
}

// ── 快照投影（4.4）────────────────────────────────────
export type ProjectionProfile =
  | "survival-decision"
  | "combat"
  | "navigation"
  | "crafting"
  | "gatekeeper-brief"
  | "chat";

export interface Snapshot {
  profile: ProjectionProfile;
  /** LLM 友好的紧凑文本（中文结构化叙述 + canonical id）。 */
  text: string;
  /** 结构化数据（测试断言/UI 展示用）。 */
  data: Record<string, unknown>;
  generatedAt: number;
  worldVersion: number;
}

export interface ISnapshotProjector {
  snapshot(profile: ProjectionProfile, tokenBudget?: number): Snapshot;
}

// ── 装配 ──────────────────────────────────────────────
export interface PerceptionHandle {
  worldModel: IWorldModel;
  query: IPerceptionQuery;
  projector: ISnapshotProjector;
  /** 注册地标（技能/认知层沉淀营地等；写入经感知层保持单写者）。 */
  registerLandmark(lm: LandmarkRef): void;
  start(): void;
  stop(): void;
  /** 观测批订阅（记忆层沉淀素材用）。 */
  onWorldChanged(cb: (version: number) => void): Unsub;
}

export interface PerceptionTuning {
  hostileNearRadius?: number;
  hostileDangerRadius?: number;
  hostileUrgentRadius?: number;
  hostileLeaveRadius?: number;
  hostileDistanceHysteresis?: number;
  hostileDebounceMs?: number;
  healthDropThreshold?: number;
  criticalHealth?: number;
  lowFood?: number;
  /** 氧气低于该 air ticks 时触发一次本地上浮反射。 */
  drowningAirThreshold?: number;
  /** 位移停滞判定：移动技能中 N ms 无位移发 path.blocked。 */
  stuckMs?: number;
  /** 聚合器速率上限（超限合并为 perception.summary）。 */
  maxEventsPerSec?: number;
}
