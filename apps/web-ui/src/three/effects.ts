/**
 * 事件粒子特效：死亡红色爆散、成就金色喷泉。
 * 每个特效一个 Points（1 draw call），粒子缓冲区构造时预分配、触发时重置——
 * 对象池复用，逐帧零分配；空闲时 visible=false 不参与渲染。
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DynamicDrawUsage,
  Points,
  PointsMaterial,
  Vector3,
} from "three";
import { mulberry32 } from "./math";

/** 柔光圆点纹理（径向渐变，供 Points 使用；场景内共享一份）。 */
export function createGlowTexture(): CanvasTexture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx !== null) {
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.35, "rgba(255,255,255,0.6)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  return new CanvasTexture(canvas);
}

export interface BurstOptions {
  count: number;
  colorA: number;
  colorB: number;
  size: number;
  /** 单粒子寿命（秒）。 */
  life: number;
  /** 发射窗口（秒，0=瞬发爆散，>0=持续喷发）。 */
  emitOver: number;
  gravity: number;
  /** 水平初速上限。 */
  radial: number;
  upMin: number;
  upMax: number;
}

export class ParticleBurst {
  readonly points: Points;
  private readonly geometry: BufferGeometry;
  private readonly material: PointsMaterial;
  private readonly posAttr: BufferAttribute;
  private readonly colAttr: BufferAttribute;
  private readonly vel: Float32Array;
  private readonly delay: Float32Array;
  private readonly baseCol: Float32Array;
  private readonly origin = new Vector3();
  private readonly rand: () => number;
  private readonly opts: BurstOptions;
  private readonly scratchA = new Color();
  private readonly scratchB = new Color();
  private active = false;
  private startTime = 0;

  constructor(opts: BurstOptions, texture: CanvasTexture, seed: number) {
    this.opts = opts;
    this.rand = mulberry32(seed);
    const n = opts.count;
    this.vel = new Float32Array(n * 3);
    this.delay = new Float32Array(n);
    this.baseCol = new Float32Array(n * 3);
    this.geometry = new BufferGeometry();
    this.posAttr = new BufferAttribute(new Float32Array(n * 3), 3);
    this.colAttr = new BufferAttribute(new Float32Array(n * 3), 3);
    this.posAttr.setUsage(DynamicDrawUsage);
    this.colAttr.setUsage(DynamicDrawUsage);
    this.geometry.setAttribute("position", this.posAttr);
    this.geometry.setAttribute("color", this.colAttr);
    this.material = new PointsMaterial({
      size: opts.size,
      map: texture,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      sizeAttenuation: true,
    });
    this.points = new Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.visible = false;
  }

  /** 触发一轮特效（复用既有缓冲区，不新建对象）。 */
  trigger(origin: Vector3, time: number): void {
    const { count, emitOver, colorA, colorB, radial, upMin, upMax } = this.opts;
    this.origin.copy(origin);
    this.startTime = time;
    this.active = true;
    this.points.visible = true;
    this.scratchA.set(colorA);
    this.scratchB.set(colorB);
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      this.delay[i] = emitOver > 0 ? this.rand() * emitOver : 0;
      const ang = this.rand() * Math.PI * 2;
      const sp = radial * (0.25 + 0.75 * this.rand());
      this.vel[i3] = Math.cos(ang) * sp;
      this.vel[i3 + 1] = upMin + this.rand() * (upMax - upMin);
      this.vel[i3 + 2] = Math.sin(ang) * sp;
      const mix = this.rand();
      this.baseCol[i3] = this.scratchA.r + (this.scratchB.r - this.scratchA.r) * mix;
      this.baseCol[i3 + 1] = this.scratchA.g + (this.scratchB.g - this.scratchA.g) * mix;
      this.baseCol[i3 + 2] = this.scratchA.b + (this.scratchB.b - this.scratchA.b) * mix;
    }
  }

  update(time: number): void {
    if (!this.active) return;
    const { count, life, emitOver, gravity } = this.opts;
    const elapsed = time - this.startTime;
    if (elapsed > emitOver + life) {
      this.active = false;
      this.points.visible = false;
      return;
    }
    const pos = this.posAttr.array as Float32Array;
    const col = this.colAttr.array as Float32Array;
    const ox = this.origin.x;
    const oy = this.origin.y;
    const oz = this.origin.z;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const t = elapsed - (this.delay[i] ?? 0);
      if (t <= 0 || t >= life) {
        // 未出生/已消亡：归位原点并涂黑（加法混合下不可见）
        pos[i3] = ox;
        pos[i3 + 1] = oy;
        pos[i3 + 2] = oz;
        col[i3] = 0;
        col[i3 + 1] = 0;
        col[i3 + 2] = 0;
        continue;
      }
      pos[i3] = ox + (this.vel[i3] ?? 0) * t;
      pos[i3 + 1] = oy + (this.vel[i3 + 1] ?? 0) * t + 0.5 * gravity * t * t;
      pos[i3 + 2] = oz + (this.vel[i3 + 2] ?? 0) * t;
      const fade = 1 - t / life;
      col[i3] = (this.baseCol[i3] ?? 0) * fade;
      col[i3 + 1] = (this.baseCol[i3 + 1] ?? 0) * fade;
      col[i3 + 2] = (this.baseCol[i3 + 2] ?? 0) * fade;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose(); // 共享纹理由场景统一 dispose
  }
}
