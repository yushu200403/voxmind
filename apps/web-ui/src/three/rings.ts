/**
 * 状态光环：小人脚下两圈发光弧环（自定义 ShaderMaterial，共 2 个 draw call）。
 * 外圈生命：红→绿随 health/20 着色，弧长 = 比例；内圈饥饿：橙黄，弧长 = food/20。
 * 数值变化经阻尼平滑过渡，加法混合呈辉光。
 */
import { AdditiveBlending, Color, Group, Mesh, RingGeometry, ShaderMaterial } from "three";
import { clamp, damp } from "./math";

const VERT = /* glsl */ `
varying vec2 vXY;
void main() {
  vXY = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uFrac;
uniform float uGlow;
varying vec2 vXY;
void main() {
  float a01 = fract(atan(vXY.y, vXY.x) / 6.28318530718 + 0.25);
  float edge = 1.0 - smoothstep(uFrac - 0.02, uFrac + 0.005, a01);
  float v = edge * uGlow;
  if (v < 0.015) discard;
  gl_FragColor = vec4(uColor * v, 1.0);
}
`;

class ArcRing {
  readonly mesh: Mesh;
  private readonly geometry: RingGeometry;
  private readonly material: ShaderMaterial;
  private readonly uColor = { value: new Color(0x000000) };
  private readonly uFrac = { value: 0 };
  private readonly uGlow = { value: 0.8 };
  private currentFrac = 0;
  private readonly currentColor = new Color(0x000000);
  readonly targetColor = new Color(0x000000);
  targetFrac = 0;

  constructor(inner: number, outer: number) {
    this.geometry = new RingGeometry(inner, outer, 64);
    this.material = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uColor: this.uColor, uFrac: this.uFrac, uGlow: this.uGlow },
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    this.mesh = new Mesh(this.geometry, this.material);
    this.mesh.rotation.x = -Math.PI / 2;
  }

  update(dt: number, time: number, pulseOffset: number): void {
    const k = 1 - Math.exp(-6 * dt);
    this.currentFrac = damp(this.currentFrac, this.targetFrac, 6, dt);
    this.currentColor.lerp(this.targetColor, k);
    // ×1.03：满值时弧长略超一圈，避免闭合缝隙
    this.uFrac.value = this.currentFrac * 1.03;
    this.uColor.value.copy(this.currentColor);
    this.uGlow.value = 0.78 + Math.sin(time * 2.6 + pulseOffset) * 0.18;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

export class StatusRings {
  readonly group = new Group();
  private readonly health = new ArcRing(0.85, 1.18);
  private readonly food = new ArcRing(0.52, 0.78);
  private readonly healthLow = new Color(0xff3b30);
  private readonly healthHigh = new Color(0x37e06e);
  private readonly foodColor = new Color(0xffb020);

  constructor() {
    this.food.mesh.position.y = 0.015;
    this.group.add(this.health.mesh, this.food.mesh);
  }

  setHealth(value: number | null): void {
    const frac = value === null ? 0 : clamp(value / 20, 0, 1);
    this.health.targetFrac = frac;
    this.health.targetColor.copy(this.healthLow).lerp(this.healthHigh, frac);
  }

  setFood(value: number | null): void {
    const frac = value === null ? 0 : clamp(value / 20, 0, 1);
    this.food.targetFrac = frac;
    this.food.targetColor.copy(this.foodColor);
  }

  update(dt: number, time: number): void {
    this.health.update(dt, time, 0);
    this.food.update(dt, time, 1.3);
  }

  dispose(): void {
    this.health.dispose();
    this.food.dispose();
  }
}
