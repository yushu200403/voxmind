/**
 * 体素悬浮岛：单个 InstancedMesh 拼装 ~24×24 顶面起伏小岛（1 个 draw call）。
 * 噪声高度 2–4 层，顶面草/侧面泥土/底部石头按主题着色（instanceColor）；
 * 岛缘整列方块与岛外悬浮碎石做轻微漂浮（仅动画子集每帧重写实例矩阵）。
 * 种子来自玩家 id——每个玩家的岛形状唯一且稳定。
 */
import {
  BoxGeometry,
  Color,
  DynamicDrawUsage,
  InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
} from "three";
import { clamp, mulberry32, noise2 } from "./math";
import type { SceneTheme } from "./theme";

const SIZE = 24;
const CENTER = (SIZE - 1) / 2;
const RADIUS = 10.8;
/** 回绕半径 ±8：保证方形核心区始终有地面。 */
const CORE_HALF = 8.6;

/** 0=顶面草 1=顶面草(暗) 2=顶面点缀 3=侧面泥土 4=底部石头 */
type BlockRole = 0 | 1 | 2 | 3 | 4;

interface AnimatedBlock {
  index: number;
  x: number;
  baseY: number;
  z: number;
  scale: number;
  amp: number;
  phase: number;
  speed: number;
}

interface Cell {
  x: number;
  y: number;
  z: number;
  role: BlockRole;
  scale: number;
  /** >0 参与漂浮动画。 */
  amp: number;
  phase: number;
  speed: number;
}

export class Island {
  readonly mesh: InstancedMesh;
  private readonly geometry: BoxGeometry;
  private readonly material: MeshLambertMaterial;
  private readonly roles: BlockRole[] = [];
  private readonly animated: AnimatedBlock[] = [];
  /** 每列顶面高度（-1 = 无方块）。 */
  private readonly tops = new Float32Array(SIZE * SIZE).fill(-1);
  private readonly scratchMatrix = new Matrix4();
  private readonly scratchColor = new Color();

  constructor(seed: number) {
    const rand = mulberry32(seed);
    const cells: Cell[] = [];

    for (let gx = 0; gx < SIZE; gx++) {
      for (let gz = 0; gz < SIZE; gz++) {
        const x = gx - CENTER;
        const z = gz - CENTER;
        const r = Math.hypot(x, z);
        const wobble = (noise2(gx * 0.33, gz * 0.33, seed ^ 0x9e3779) - 0.5) * 3;
        const inCore = Math.abs(x) <= CORE_HALF && Math.abs(z) <= CORE_HALF;
        if (r > RADIUS + wobble && !inCore) continue;

        const topH = clamp(2 + Math.round(noise2(gx * 0.17, gz * 0.17, seed) * 2.4), 2, 4);
        const depth = Math.max(
          1,
          Math.round((1 - r / (RADIUS + 1.5)) * 5 + noise2(gx * 0.5, gz * 0.5, seed ^ 77) * 2),
        );
        this.tops[gx * SIZE + gz] = topH;

        // 岛缘漂浮：整列同相位（列不撕裂），越靠边幅度越大
        const edge = Math.max(0, (r - (RADIUS - 3)) / 3);
        const colAmp = edge > 0.5 ? (edge - 0.5) * 0.22 : 0;
        const colPhase = noise2(gx * 0.9, gz * 0.9, seed ^ 1234) * Math.PI * 2;
        const colSpeed = 0.7 + noise2(gx * 0.6, gz * 0.6, seed ^ 555) * 0.8;

        for (let y = topH - 1; y >= -depth; y--) {
          let role: BlockRole;
          if (y === topH - 1) {
            const v = rand();
            role = v < 0.05 ? 2 : v < 0.5 ? 0 : 1;
          } else if (y >= topH - 3 && y >= 0) {
            role = 3;
          } else {
            role = 4;
          }
          cells.push({ x, y, z, role, scale: 1, amp: colAmp, phase: colPhase, speed: colSpeed });
        }
      }
    }

    // 岛外悬浮碎石（漂浮感点缀）
    for (let i = 0; i < 12; i++) {
      const ang = rand() * Math.PI * 2;
      const rr = RADIUS - 1 + rand() * 5;
      cells.push({
        x: Math.cos(ang) * rr,
        y: -2 - rand() * 5,
        z: Math.sin(ang) * rr,
        role: rand() < 0.3 ? 3 : 4,
        scale: 0.3 + rand() * 0.55,
        amp: 0.22 + rand() * 0.16,
        phase: rand() * Math.PI * 2,
        speed: 0.5 + rand() * 0.7,
      });
    }

    this.geometry = new BoxGeometry(1, 1, 1);
    this.material = new MeshLambertMaterial();
    this.mesh = new InstancedMesh(this.geometry, this.material, cells.length);
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage);

    const m = this.scratchMatrix;
    cells.forEach((cell, i) => {
      m.makeScale(cell.scale, cell.scale, cell.scale);
      m.setPosition(cell.x, cell.y + 0.5, cell.z);
      this.mesh.setMatrixAt(i, m);
      this.roles.push(cell.role);
      if (cell.amp > 0) {
        this.animated.push({
          index: i,
          x: cell.x,
          baseY: cell.y + 0.5,
          z: cell.z,
          scale: cell.scale,
          amp: cell.amp,
          phase: cell.phase,
          speed: cell.speed,
        });
      }
    });
  }

  /** 按主题给全部实例着色（顶面带轻微色差；主题过渡期间每帧调用）。 */
  applyThemeColors(theme: SceneTheme): void {
    const c = this.scratchColor;
    for (let i = 0; i < this.roles.length; i++) {
      const role = this.roles[i] ?? 4;
      switch (role) {
        case 0:
          c.copy(theme.blockTop);
          break;
        case 1:
          c.copy(theme.blockTopAlt);
          break;
        case 2:
          c.copy(theme.blockAccent);
          break;
        case 3:
          c.copy(theme.blockSide);
          break;
        default:
          c.copy(theme.blockBottom);
          break;
      }
      this.mesh.setColorAt(i, c);
    }
    if (this.mesh.instanceColor !== null) this.mesh.instanceColor.needsUpdate = true;
  }

  /** 岛面某点（岛内坐标）的地表高度；空列回退 3。 */
  heightAt(x: number, z: number): number {
    const gx = clamp(Math.round(x + CENTER), 0, SIZE - 1);
    const gz = clamp(Math.round(z + CENTER), 0, SIZE - 1);
    const t = this.tops[gx * SIZE + gz] ?? -1;
    return t > 0 ? t : 3;
  }

  /** 每帧：仅动画子集重写实例矩阵（岛缘漂动 + 碎石浮动）。 */
  update(time: number): void {
    const m = this.scratchMatrix;
    for (const a of this.animated) {
      const y = a.baseY + Math.sin(time * a.speed + a.phase) * a.amp;
      m.makeScale(a.scale, a.scale, a.scale);
      m.setPosition(a.x, y, a.z);
      this.mesh.setMatrixAt(a.index, m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
