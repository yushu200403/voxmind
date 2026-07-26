/**
 * 天空：渐变穹顶（BackSide 球 + 双色 shader）、星野 Points（末地常亮/主世界夜间浮现）、
 * 太阳/月亮小球。共 3 个 draw call；颜色经场景主题过渡逐帧写入 uniform。
 */
import {
  AdditiveBlending,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  Mesh,
  MeshBasicMaterial,
  Points,
  PointsMaterial,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
} from "three";
import { mulberry32 } from "./math";

const DOME_VERT = /* glsl */ `
varying float vY;
void main() {
  vY = normalize(position).y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const DOME_FRAG = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uBottom;
varying float vY;
void main() {
  gl_FragColor = vec4(mix(uBottom, uTop, smoothstep(-0.08, 0.55, vY)), 1.0);
}
`;

const STAR_COUNT = 320;

export class Sky {
  readonly group = new Group();
  readonly uTop = { value: new Color(0x2b66c4) };
  readonly uBottom = { value: new Color(0x9fd0ee) };

  private readonly domeGeo: SphereGeometry;
  private readonly domeMat: ShaderMaterial;
  private readonly starGeo: BufferGeometry;
  private readonly starMat: PointsMaterial;
  private readonly sunGeo: SphereGeometry;
  private readonly sunMat: MeshBasicMaterial;
  private readonly sun: Mesh;

  constructor(seed: number) {
    this.domeGeo = new SphereGeometry(58, 24, 16);
    this.domeMat = new ShaderMaterial({
      vertexShader: DOME_VERT,
      fragmentShader: DOME_FRAG,
      uniforms: { uTop: this.uTop, uBottom: this.uBottom },
      side: BackSide,
      depthWrite: false,
    });
    const dome = new Mesh(this.domeGeo, this.domeMat);

    // 星野：穹顶内壁上的固定 Points，靠 material.opacity 整体显隐
    const rand = mulberry32(seed ^ 0x51a9);
    const positions = new Float32Array(STAR_COUNT * 3);
    const colors = new Float32Array(STAR_COUNT * 3);
    for (let i = 0; i < STAR_COUNT; i++) {
      const i3 = i * 3;
      const ang = rand() * Math.PI * 2;
      const y = rand() * 0.92 - 0.08;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      positions[i3] = Math.cos(ang) * r * 52;
      positions[i3 + 1] = y * 52;
      positions[i3 + 2] = Math.sin(ang) * r * 52;
      const warm = rand();
      const b = 0.55 + rand() * 0.45;
      colors[i3] = b * (0.85 + warm * 0.15);
      colors[i3 + 1] = b * 0.9;
      colors[i3 + 2] = b;
    }
    this.starGeo = new BufferGeometry();
    this.starGeo.setAttribute("position", new BufferAttribute(positions, 3));
    this.starGeo.setAttribute("color", new BufferAttribute(colors, 3));
    this.starMat = new PointsMaterial({
      size: 1.6,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: AdditiveBlending,
      fog: false,
    });
    const stars = new Points(this.starGeo, this.starMat);
    stars.frustumCulled = false;

    this.sunGeo = new SphereGeometry(2.2, 16, 12);
    this.sunMat = new MeshBasicMaterial({ color: 0xffd9a0, fog: false });
    this.sun = new Mesh(this.sunGeo, this.sunMat);

    this.group.add(dome, stars, this.sun);
  }

  setStarOpacity(opacity: number): void {
    this.starMat.opacity = opacity;
    this.starMat.visible = opacity > 0.01;
  }

  setSun(direction: Vector3, color: Color, visible: boolean): void {
    this.sun.visible = visible;
    if (visible) {
      this.sun.position.copy(direction).normalize().multiplyScalar(48);
      this.sunMat.color.copy(color);
    }
  }

  dispose(): void {
    this.domeGeo.dispose();
    this.domeMat.dispose();
    this.starGeo.dispose();
    this.starMat.dispose();
    this.sunGeo.dispose();
    this.sunMat.dispose();
  }
}
