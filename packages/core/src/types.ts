/** 共享领域基础类型。 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export function vec3(x: number, y: number, z: number): Vec3 {
  return { x, y, z };
}

export function dist(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function manhattan(a: Vec3, b: Vec3): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
}

export function vecEq(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

export function fmtVec(v: Vec3): string {
  return `[${Math.round(v.x)}, ${Math.round(v.y)}, ${Math.round(v.z)}]`;
}

export type Dimension = "overworld" | "the_nether" | "the_end";

export type GameMode = "survival" | "creative" | "adventure" | "spectator";

export interface ItemStack {
  /** canonical 英文 id，如 'iron_pickaxe'。 */
  name: string;
  count: number;
  slot?: number;
  /** 0..1，剩余耐久比例；无耐久概念的物品省略。 */
  durabilityLeft?: number;
}

export interface ItemReq {
  name: string;
  count: number;
}
