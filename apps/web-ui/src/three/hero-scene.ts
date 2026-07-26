/**
 * 玩家列表页头部装饰横幅：低密度发光方块粒子星野（单个 Points，1 个 draw call）。
 * 缓慢漂移 + 逐粒子闪烁，纯氛围不交互；透明背景与卡片 CSS 渐变衔接。
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DynamicDrawUsage,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  WebGLRenderer,
} from "three";
import { clamp, mulberry32 } from "./math";
import type { ManagedScene } from "./use-three-scene";

const COUNT = 230;
const X_HALF = 36;
const PALETTE = [0x4d8dff, 0x7fb0ff, 0x36c96f, 0x9d7bff, 0xcfe2ff] as const;

/** 柔边方块粒子纹理（体素感）。 */
function createVoxelSprite(): CanvasTexture {
  const size = 32;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx !== null) {
    ctx.clearRect(0, 0, size, size);
    ctx.filter = "blur(3px)";
    ctx.fillStyle = "rgba(255,255,255,0.95)";
    ctx.fillRect(8, 8, 16, 16);
    ctx.filter = "none";
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.fillRect(11, 11, 10, 10);
  }
  return new CanvasTexture(canvas);
}

interface HeroParticle {
  baseY: number;
  z: number;
  x: number;
  vx: number;
  phase: number;
  twinkle: number;
  r: number;
  g: number;
  b: number;
}

export class HeroScene implements ManagedScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly geometry: BufferGeometry;
  private readonly material: PointsMaterial;
  private readonly texture: CanvasTexture;
  private readonly posAttr: BufferAttribute;
  private readonly colAttr: BufferAttribute;
  private readonly particles: HeroParticle[] = [];

  private raf = 0;
  private running = false;
  private disposed = false;
  private lastFrameTs = 0;
  private time = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = false;
    this.camera = new PerspectiveCamera(55, 1, 0.1, 80);
    this.camera.position.set(0, 0, 24);

    const rand = mulberry32(0x50f7c1a2);
    const color = new Color();
    for (let i = 0; i < COUNT; i++) {
      const hex = PALETTE[Math.floor(rand() * PALETTE.length)] ?? 0x4d8dff;
      color.set(hex);
      this.particles.push({
        x: (rand() * 2 - 1) * X_HALF,
        baseY: (rand() * 2 - 1) * 7,
        z: (rand() * 2 - 1) * 11 - 2,
        vx: 0.15 + rand() * 0.3,
        phase: rand() * Math.PI * 2,
        twinkle: 0.6 + rand() * 1.2,
        r: color.r,
        g: color.g,
        b: color.b,
      });
    }

    this.geometry = new BufferGeometry();
    this.posAttr = new BufferAttribute(new Float32Array(COUNT * 3), 3);
    this.colAttr = new BufferAttribute(new Float32Array(COUNT * 3), 3);
    this.posAttr.setUsage(DynamicDrawUsage);
    this.colAttr.setUsage(DynamicDrawUsage);
    this.geometry.setAttribute("position", this.posAttr);
    this.geometry.setAttribute("color", this.colAttr);
    this.texture = createVoxelSprite();
    this.material = new PointsMaterial({
      size: 0.55,
      map: this.texture,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      sizeAttenuation: true,
    });
    const points = new Points(this.geometry, this.material);
    points.frustumCulled = false;
    this.scene.add(points);
  }

  private readonly frame = (ts: number): void => {
    if (!this.running || this.disposed) {
      this.raf = 0;
      return;
    }
    this.raf = requestAnimationFrame(this.frame);
    const dt = clamp((ts - this.lastFrameTs) / 1000, 0, 0.066);
    this.lastFrameTs = ts;
    this.time += dt;

    const pos = this.posAttr.array as Float32Array;
    const col = this.colAttr.array as Float32Array;
    for (let i = 0; i < COUNT; i++) {
      const p = this.particles[i];
      if (p === undefined) continue;
      p.x += p.vx * dt;
      if (p.x > X_HALF) p.x = -X_HALF;
      const i3 = i * 3;
      pos[i3] = p.x;
      pos[i3 + 1] = p.baseY + Math.sin(this.time * 0.4 + p.phase) * 1.2;
      pos[i3 + 2] = p.z;
      const b = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(this.time * p.twinkle + p.phase));
      col[i3] = p.r * b;
      col[i3 + 1] = p.g * b;
      col[i3 + 2] = p.b * b;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;

    this.camera.position.x = Math.sin(this.time * 0.05) * 1.5;
    this.camera.lookAt(0, 0, 0);
    this.renderer.render(this.scene, this.camera);
  };

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.lastFrameTs = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    if (this.raf !== 0) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
