/**
 * 规范化 Minecraft 观测/动作类型 —— Adapter(L1) 对上暴露、感知(L4)/技能(L2) 消费。
 * 由 core 拥有，不复用 mineflayer 类型（避免类型耦合）。
 * @doc docs/10-library-adaptation.md#102-稳定内部接口adapter-对上暴露的契约
 * @doc docs/05-skills-actions.md#56-失败原因模型failurereason
 */
import type { Result } from "./result";
import type { Dimension, GameMode, ItemStack, Vec3 } from "./types";

export interface StatusEffect {
  name: string;
  amplifier: number;
  durationTicks: number;
}

/** 自身状态（docs/04 · 4.2.1）。 */
export interface SelfState {
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  health: number;
  food: number;
  saturation: number;
  air: number;
  xpLevel: number;
  onGround: boolean;
  inWater: boolean;
  inLava: boolean;
  effects: StatusEffect[];
  gameMode: GameMode;
  isSleeping: boolean;
  dimension: Dimension;
}

export type EntityCategory = "player" | "hostile" | "passive" | "neutral" | "other" | "unknown";

export interface EntityObs {
  id: number;
  /** canonical 实体名，如 'zombie'。 */
  kind: string;
  category: EntityCategory;
  position: Vec3;
  distance: number;
  health?: number;
  username?: string;
  /** 是否瞄准自己：数据不足时为 'unknown'（不得伪装成 false）。 */
  aimingAtMe?: boolean | "unknown";
}

export interface BlockObs {
  name: string;
  position: Vec3;
}

/** 空间事实的三值结果：观测不足时必须返回 unknown，不得伪装成否。 */
export type ObservationCertainty = "yes" | "no" | "unknown";

export type SpatialDirection = "north" | "south" | "east" | "west";
export type SpatialStep = "level" | "up" | "down";
export type SpatialStance = "grounded" | "swimming" | "falling" | "lava" | "unknown";

export interface SpatialExit {
  direction: SpatialDirection;
  position: Vec3;
  step: SpatialStep;
  clearance: ObservationCertainty;
  support: ObservationCertainty;
  safe: ObservationCertainty;
  obstacle?: BlockObs;
  hazard?: BlockObs & { kind: string };
}

export interface SpatialHazard {
  kind: string;
  block: BlockObs;
  distance: number;
}

/** 玩家脚边的有界几何摘要，不是完整地形或路径规划结果。 */
export interface SpatialContext {
  origin: Vec3;
  radius: number;
  stance: SpatialStance;
  bodyClearance: ObservationCertainty;
  feetBlock: BlockObs | null;
  headBlock: BlockObs | null;
  supportBlock: BlockObs | null;
  exits: SpatialExit[];
  hazards: SpatialHazard[];
  /** false 表示采样范围或至少一个出口的净空/支撑仍不可确定。 */
  complete: boolean;
}

export type InspectionTargetKind = "block" | "entity" | "position";

/** 指定目标的即时可供性；路径可达性仍由 pathProbe 单独回答。 */
export interface TargetInspection {
  kind: InspectionTargetKind;
  target: Vec3;
  targetExists: ObservationCertainty;
  distance: number;
  maxReach: number;
  withinReach: ObservationCertainty;
  lineOfSight: "clear" | "blocked" | "unknown";
  interactableNow: ObservationCertainty;
  targetBlock?: BlockObs;
  blocker?: BlockObs;
}

export interface ArmorState {
  head?: ItemStack;
  chest?: ItemStack;
  legs?: ItemStack;
  feet?: ItemStack;
}

export interface InventoryState {
  items: ItemStack[];
  freeSlots: number;
  heldItem?: ItemStack;
  armor: ArmorState;
}

export type DayPhase = "day" | "dusk" | "night" | "dawn";

export interface EnvState {
  /** 0..23999 游戏刻。 */
  timeOfDay: number;
  phase: DayPhase;
  weather: "clear" | "rain" | "thunder";
  dimension: Dimension;
  biome?: string;
  /** 无法稳定取得时省略（不得用默认值伪装观测）。 */
  lightLevel?: number;
}

/** Adapter → 感知层的归一化状态批（present 字段即本批的全量刷新）。 */
export interface WorldStateBatch {
  seq: number;
  ts: number;
  self?: SelfState;
  /** 关注半径内实体全量视图。 */
  entities?: EntityObs[];
  inventory?: InventoryState;
  env?: EnvState;
}

/** Adapter → 感知层的归一化低频事件。 */
export type NormalizedMcEvent =
  | { kind: "chat"; username: string; text: string; ts: number }
  | { kind: "health"; health: number; food: number; ts: number }
  | { kind: "death"; ts: number; deathPosition?: Vec3; message?: string }
  | { kind: "respawn"; ts: number }
  | { kind: "kicked"; reason: string; ts: number }
  | { kind: "connected"; ts: number }
  | { kind: "disconnected"; reason?: string; ts: number }
  | { kind: "entityHurt"; entityId: number; ts: number }
  | { kind: "itemPickup"; item: ItemStack; ts: number }
  | { kind: "serverMessage"; text: string; ts: number };

/** 结构化失败原因（docs/05 · 5.6；供技能/决策/恢复机械消费）。 */
export type FailureReason =
  | { kind: "precondition"; missing: string }
  | { kind: "unreachable"; target?: Vec3 }
  | { kind: "out-of-range"; distance: number; maxDistance: number; target?: Vec3 }
  | { kind: "target-missing"; target: string }
  | { kind: "interrupted-by-threat"; threat: string }
  | { kind: "resource-depleted" }
  | { kind: "timeout" }
  | { kind: "blocked"; detail: string }
  | { kind: "inventory-full" }
  | { kind: "tool-broke" }
  | { kind: "server-rejected"; detail: string }
  | { kind: "adapter-error"; detail: string }
  | { kind: "unsupported"; detail: string }
  | { kind: "unknown"; detail: string };

export interface ActFailure {
  reason: FailureReason;
  recoverable: boolean;
  /** 自然语言线索，供 LLM 决策参考。 */
  observations?: string;
}

export interface ActOk {
  observations?: string;
}

/** 动作原语结果（Adapter IActuator 返回）。 */
export type ActResult = Result<ActOk, ActFailure>;
