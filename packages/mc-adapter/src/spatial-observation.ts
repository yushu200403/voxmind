/**
 * 有界空间观测的纯计算部分：Adapter 只提供单格采样，本文件负责四向出口、危险和目标射线。
 * 不做寻路，不推断未加载区块，也不把一次局部观察扩张为完整地图。
 */
import type {
  BlockObs,
  InspectionTargetKind,
  ObservationCertainty,
  SelfState,
  SpatialContext,
  SpatialDirection,
  SpatialExit,
  SpatialHazard,
  SpatialStep,
  TargetInspection,
  Vec3,
} from "@voxmind/core";
import { dist } from "@voxmind/core";

export interface SpatialCell {
  loaded: boolean;
  block: BlockObs | null;
  passable: boolean;
  liquid?: "water" | "lava";
  /** 碰撞盒相对方块底面的最高点；用于排除栅栏等超过一格的“台阶”。 */
  collisionTop?: number;
}

export type SpatialCellSampler = (position: Vec3) => SpatialCell;

const DIRECTIONS: ReadonlyArray<{
  direction: SpatialDirection;
  dx: number;
  dz: number;
}> = [
  { direction: "north", dx: 0, dz: -1 },
  { direction: "south", dx: 0, dz: 1 },
  { direction: "east", dx: 1, dz: 0 },
  { direction: "west", dx: -1, dz: 0 },
];

const STEP_CANDIDATES: ReadonlyArray<{ dy: number; step: SpatialStep }> = [
  { dy: 0, step: "level" },
  { dy: 1, step: "up" },
  { dy: -1, step: "down" },
];

const floorVec = (position: Vec3): Vec3 => ({
  x: Math.floor(position.x),
  y: Math.floor(position.y),
  z: Math.floor(position.z),
});

const offset = (position: Vec3, x: number, y: number, z: number): Vec3 => ({
  x: position.x + x,
  y: position.y + y,
  z: position.z + z,
});

const certainty = (cell: SpatialCell, yes: boolean): ObservationCertainty =>
  cell.loaded ? (yes ? "yes" : "no") : "unknown";

export function hazardKind(name: string): string | null {
  if (name.includes("lava")) return "lava";
  if (name === "fire" || name === "soul_fire") return "fire";
  if (name === "cactus") return "cactus";
  if (name === "magma_block") return "magma";
  if (name === "campfire" || name === "soul_campfire") return "campfire";
  if (name === "sweet_berry_bush") return "berry_bush";
  if (name === "powder_snow") return "powder_snow";
  if (name === "wither_rose") return "wither_rose";
  return null;
}

function sampledHazard(...cells: SpatialCell[]): (BlockObs & { kind: string }) | undefined {
  for (const cell of cells) {
    const block = cell.block;
    if (block === null) continue;
    const kind = hazardKind(block.name);
    if (kind !== null) return { ...block, position: { ...block.position }, kind };
  }
  return undefined;
}

function inspectExit(
  origin: Vec3,
  direction: (typeof DIRECTIONS)[number],
  self: SelfState,
  sample: SpatialCellSampler,
): SpatialExit {
  let fallback: SpatialExit | null = null;
  for (const candidate of STEP_CANDIDATES) {
    const position = offset(origin, direction.dx, candidate.dy, direction.dz);
    const feet = sample(position);
    const head = sample(offset(position, 0, 1, 0));
    const support = sample(offset(position, 0, -1, 0));
    const clearance: ObservationCertainty =
      !feet.loaded || !head.loaded
        ? "unknown"
        : feet.passable && head.passable
          ? "yes"
          : "no";
    const supportState = certainty(support, !support.passable);
    const hazard = sampledHazard(feet, head, support);
    const supportTooHigh =
      support.collisionTop !== undefined && support.collisionTop > 1.01;
    const canSwim =
      self.inWater &&
      clearance === "yes" &&
      (feet.liquid === "water" || head.liquid === "water");
    const safe: ObservationCertainty =
      hazard !== undefined || supportTooHigh
        ? "no"
        : clearance === "unknown" || supportState === "unknown"
          ? "unknown"
          : clearance === "yes" && (supportState === "yes" || canSwim)
            ? "yes"
            : "no";
    const obstacle =
      clearance === "no"
        ? !feet.passable && feet.block !== null
          ? feet.block
          : !head.passable && head.block !== null
            ? head.block
            : undefined
        : undefined;
    const observed: SpatialExit = {
      direction: direction.direction,
      position,
      step: candidate.step,
      clearance,
      support: supportState,
      safe,
      ...(obstacle !== undefined ? { obstacle: { ...obstacle, position: { ...obstacle.position } } } : {}),
      ...(hazard !== undefined ? { hazard } : {}),
    };
    if (fallback === null || (fallback.safe === "no" && safe === "unknown")) fallback = observed;
    if (safe === "yes") return observed;
  }
  return fallback ?? {
    direction: direction.direction,
    position: offset(origin, direction.dx, 0, direction.dz),
    step: "level",
    clearance: "unknown",
    support: "unknown",
    safe: "unknown",
  };
}

export function observeSpatialContext(
  self: SelfState,
  sample: SpatialCellSampler,
  requestedRadius = 2,
): SpatialContext {
  const normalizedRadius = Number.isFinite(requestedRadius) ? Math.floor(requestedRadius) : 2;
  const radius = Math.max(1, Math.min(4, normalizedRadius));
  const origin = floorVec(self.position);
  const feet = sample(origin);
  const head = sample(offset(origin, 0, 1, 0));
  const support = sample(offset(origin, 0, -1, 0));
  const bodyClearance: ObservationCertainty =
    !feet.loaded || !head.loaded
      ? "unknown"
      : feet.passable && head.passable
        ? "yes"
        : "no";
  const stance = self.inLava
    ? "lava"
    : self.inWater
      ? "swimming"
      : self.onGround
        ? "grounded"
        : "falling";

  const exits = DIRECTIONS.map((direction) => inspectExit(origin, direction, self, sample));
  const hazards: SpatialHazard[] = [];
  let complete = feet.loaded && head.loaded && support.loaded;
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (Math.hypot(dx, dz) > radius + 0.25) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const cell = sample(offset(origin, dx, dy, dz));
        if (!cell.loaded) {
          complete = false;
          continue;
        }
        if (cell.block === null) continue;
        const kind = hazardKind(cell.block.name);
        if (kind === null) continue;
        hazards.push({
          kind,
          block: { ...cell.block, position: { ...cell.block.position } },
          distance: Math.round(dist(self.position, cell.block.position) * 10) / 10,
        });
      }
    }
  }
  hazards.sort((a, b) => a.distance - b.distance || a.kind.localeCompare(b.kind));
  complete =
    complete &&
    exits.every((exit) => exit.clearance !== "unknown" && exit.support !== "unknown");

  return {
    origin: { ...self.position },
    radius,
    stance,
    bodyClearance,
    feetBlock: feet.block === null ? null : { ...feet.block, position: { ...feet.block.position } },
    headBlock: head.block === null ? null : { ...head.block, position: { ...head.block.position } },
    supportBlock: support.block === null ? null : { ...support.block, position: { ...support.block.position } },
    exits,
    hazards: hazards.slice(0, 12),
    complete,
  };
}

function targetPoint(target: Vec3, kind: InspectionTargetKind): Vec3 {
  if (kind === "block") {
    const block = floorVec(target);
    return offset(block, 0.5, 0.5, 0.5);
  }
  if (kind === "entity") return offset(target, 0, 0.9, 0);
  return { ...target };
}

/** 保守体素射线；真实 Adapter 仅对方块目标用 Mineflayer 的可见性检查覆盖结果。 */
export function inspectTargetWithSampler(args: {
  self: SelfState;
  target: Vec3;
  kind: InspectionTargetKind;
  targetExists: ObservationCertainty;
  targetBlock?: BlockObs;
  sample: SpatialCellSampler;
  eyeHeight?: number;
}): TargetInspection {
  const eye = offset(args.self.position, 0, args.eyeHeight ?? 1.62, 0);
  const point = targetPoint(args.target, args.kind);
  const distance = dist(eye, point);
  const maxReach = args.kind === "entity" ? 3 : 4.5;
  const withinReach: ObservationCertainty = distance <= maxReach ? "yes" : "no";
  let lineOfSight: TargetInspection["lineOfSight"] = "clear";
  let blocker: BlockObs | undefined;

  if (distance > 64) {
    lineOfSight = "unknown";
  } else if (distance > 0.001) {
    const steps = Math.max(1, Math.ceil(Math.max(0, distance - 0.2) / 0.2));
    for (let i = 1; i <= steps; i += 1) {
      const ratio = (i * 0.2) / distance;
      if (ratio >= 1) break;
      const position = {
        x: eye.x + (point.x - eye.x) * ratio,
        y: eye.y + (point.y - eye.y) * ratio,
        z: eye.z + (point.z - eye.z) * ratio,
      };
      const cell = args.sample(floorVec(position));
      if (!cell.loaded) {
        lineOfSight = "unknown";
        break;
      }
      if (!cell.passable && cell.block !== null) {
        const targetBlockPosition = floorVec(args.target);
        if (
          args.kind === "block" &&
          cell.block.position.x === targetBlockPosition.x &&
          cell.block.position.y === targetBlockPosition.y &&
          cell.block.position.z === targetBlockPosition.z
        ) {
          break;
        }
        lineOfSight = "blocked";
        blocker = { ...cell.block, position: { ...cell.block.position } };
        break;
      }
    }
  }

  const interactableNow: ObservationCertainty =
    args.targetExists === "no" || withinReach === "no" || lineOfSight === "blocked"
      ? "no"
      : args.targetExists === "unknown" || lineOfSight === "unknown"
        ? "unknown"
        : "yes";
  return {
    kind: args.kind,
    target: { ...args.target },
    targetExists: args.targetExists,
    distance: Math.round(distance * 10) / 10,
    maxReach,
    withinReach,
    lineOfSight,
    interactableNow,
    ...(args.targetBlock !== undefined
      ? { targetBlock: { ...args.targetBlock, position: { ...args.targetBlock.position } } }
      : {}),
    ...(blocker !== undefined ? { blocker } : {}),
  };
}
