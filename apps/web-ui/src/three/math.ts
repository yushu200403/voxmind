/**
 * 3D 场景数学工具：字符串种子哈希、确定性伪随机（mulberry32）、
 * 平滑值噪声（岛面起伏）、帧率无关阻尼插值与坐标回绕。
 * 随机全部经显式种子（不依赖 Math.random，见 ENGINEERING.md 注入约定）。
 */

/** FNV-1a 字符串哈希 → uint32（玩家 id → 岛屿种子）。 */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32 伪随机序列生成器（确定性，种子相同则序列相同）。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 整点格哈希 → [0,1)。 */
function gridHash(ix: number, iz: number, seed: number): number {
  let h = seed ^ Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** 平滑值噪声 [0,1)：双线性插值 + smoothstep。 */
export function noise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const a = gridHash(ix, iz, seed);
  const b = gridHash(ix + 1, iz, seed);
  const c = gridHash(ix, iz + 1, seed);
  const d = gridHash(ix + 1, iz + 1, seed);
  return a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz;
}

/** 帧率无关阻尼插值（指数逼近）。 */
export function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/** 角度阻尼（走最短弧，避免 359°→1° 转一整圈）。 */
export function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  let delta = (target - current) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return current + delta * (1 - Math.exp(-lambda * dt));
}

/** 世界坐标回绕到 [-half, half)（玩家实时位置映射到岛面）。 */
export function wrapCoord(v: number, half: number): number {
  const span = half * 2;
  return ((v % span) + span + half) % span - half;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** easeInOut（主题过渡用）。 */
export function easeInOut(t: number): number {
  return t * t * (3 - 2 * t);
}
