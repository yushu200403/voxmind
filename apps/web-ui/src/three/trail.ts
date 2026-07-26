/**
 * 实时移动轨迹：最近 ~200 个位置点的发光轨迹线（单条 Line + 加法混合，1 个 draw call）。
 * 老点按年龄渐隐（加法混合下颜色→黑即不可见）；死亡/传送/坐标回绕经 gap 点断线
 * （在断口插入两枚永远全黑的复位点，线带保持单条但视觉上断开）。
 * 缓冲区预分配，逐帧零分配。
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Line,
  LineBasicMaterial,
} from "three";

const MAX_POINTS = 200;
const FADE_MS = 14_000;

interface TrailPoint {
  x: number;
  y: number;
  z: number;
  born: number;
  gap: boolean;
}

export class Trail {
  readonly line: Line;
  private readonly geometry: BufferGeometry;
  private readonly material: LineBasicMaterial;
  private readonly posAttr: BufferAttribute;
  private readonly colAttr: BufferAttribute;
  private readonly points: TrailPoint[] = [];
  private readonly color = new Color(0x6fd6ff);
  private pendingGap = false;

  constructor() {
    this.geometry = new BufferGeometry();
    this.posAttr = new BufferAttribute(new Float32Array(MAX_POINTS * 3), 3);
    this.colAttr = new BufferAttribute(new Float32Array(MAX_POINTS * 3), 3);
    this.posAttr.setUsage(DynamicDrawUsage);
    this.colAttr.setUsage(DynamicDrawUsage);
    this.geometry.setAttribute("position", this.posAttr);
    this.geometry.setAttribute("color", this.colAttr);
    this.geometry.setDrawRange(0, 0);
    this.material = new LineBasicMaterial({
      vertexColors: true,
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    this.line = new Line(this.geometry, this.material);
    this.line.frustumCulled = false;
    this.line.visible = false;
  }

  setColor(c: Color): void {
    this.color.copy(c);
  }

  addPoint(x: number, y: number, z: number, now: number): void {
    const last = this.points[this.points.length - 1];
    if (this.pendingGap && last !== undefined) {
      // 断口：旧位置与新位置各插一枚全黑 gap 点，跨越段不可见
      this.points.push({ x: last.x, y: last.y, z: last.z, born: 0, gap: true });
      this.points.push({ x, y, z, born: 0, gap: true });
    }
    this.pendingGap = false;
    if (last !== undefined && !last.gap) {
      const dx = x - last.x;
      const dy = y - last.y;
      const dz = z - last.z;
      if (dx * dx + dy * dy + dz * dz < 0.01) return; // 原地不重复采点
    }
    this.points.push({ x, y, z, born: now, gap: false });
    while (this.points.length > MAX_POINTS) this.points.shift();
  }

  /** 下一个点前断线（回绕跳变）。 */
  breakTrail(): void {
    this.pendingGap = true;
  }

  /** 清空重起（死亡/传送）。 */
  clear(): void {
    this.points.length = 0;
    this.pendingGap = false;
    this.geometry.setDrawRange(0, 0);
    this.line.visible = false;
  }

  update(now: number): void {
    const n = this.points.length;
    if (n < 2) {
      this.line.visible = false;
      return;
    }
    const pos = this.posAttr.array as Float32Array;
    const col = this.colAttr.array as Float32Array;
    for (let i = 0; i < n; i++) {
      const p = this.points[i];
      if (p === undefined) continue;
      const i3 = i * 3;
      pos[i3] = p.x;
      pos[i3 + 1] = p.y;
      pos[i3 + 2] = p.z;
      let a = 0;
      if (!p.gap) {
        a = Math.max(0, 1 - (now - p.born) / FADE_MS);
        a *= a; // 二次衰减：尾迹更柔
      }
      col[i3] = this.color.r * a;
      col[i3 + 1] = this.color.g * a;
      col[i3 + 2] = this.color.b * a;
    }
    this.geometry.setDrawRange(0, n);
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.line.visible = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
