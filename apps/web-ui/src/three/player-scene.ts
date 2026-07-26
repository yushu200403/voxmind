/**
 * 玩家详情页 3D 实时场景编排：体素悬浮岛 + 体素小人 + 状态光环 + 发光轨迹
 * + 事件粒子 + 维度换肤 + 昼夜方向光 + 缓慢环绕相机。
 * 数据入口是 update(input)——React 把 WS state/stats 推进来，场景内部做差分：
 * 位置 Δx/Δz 回绕映射到岛面（±8 格）、Y 变化映射岛体升降视差、
 * 维度切换触发主题过渡、死亡/成就数增加触发粒子特效。
 * 性能：draw call ≤ 16、无阴影、pixelRatio ≤ 2、对象池复用、逐帧零分配。
 */
import {
  Color,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  PerspectiveCamera,
  PointLight,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { Avatar } from "./avatar";
import { createGlowTexture, ParticleBurst } from "./effects";
import { Island } from "./island";
import { clamp, easeInOut, hashString, wrapCoord, damp } from "./math";
import { StatusRings } from "./rings";
import { Sky } from "./sky";
import {
  cloneTheme,
  dimensionKind,
  lerpThemeInto,
  THEMES,
  type DimensionKind,
  type SceneTheme,
} from "./theme";
import { Trail } from "./trail";
import type { ManagedScene } from "./use-three-scene";

export interface PlayerSceneInput {
  position: { x: number; y: number; z: number } | null;
  yaw: number | null;
  health: number | null;
  food: number | null;
  dimension: string | null;
  deaths: number | null;
  advancements: number | null;
}

export interface PlayerSceneEvents {
  /** 死亡特效触发（React 侧做屏幕暗角）。 */
  onDeath?: () => void;
}

const WRAP_HALF = 8;
const TELEPORT_DIST = 100;
const THEME_FADE_S = 1.2;

export class PlayerScene implements ManagedScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly world = new Group();
  private readonly fog: Fog;

  private readonly island: Island;
  private readonly avatar = new Avatar();
  private readonly rings = new StatusRings();
  private readonly trail = new Trail();
  private readonly sky: Sky;
  private readonly glowTexture = createGlowTexture();
  private readonly deathFx: ParticleBurst;
  private readonly advFx: ParticleBurst;

  private readonly hemi = new HemisphereLight(0xbfd9ff, 0x51452f, 0.9);
  private readonly dir = new DirectionalLight(0xfff2d0, 1.5);
  private readonly glow = new PointLight(0xff5a1f, 0, 26, 1.6);

  private readonly events: PlayerSceneEvents;

  // 主题过渡
  private kind: DimensionKind = "overworld";
  private themeFrom: SceneTheme;
  private readonly themeTo: { current: SceneTheme };
  private readonly live: SceneTheme;
  private themeT = 1;

  // 实时映射状态
  private hasRef = false;
  private readonly lastWorldPos = new Vector3();
  private baseWorldY = 0;
  private islandYTarget = 0;
  private readonly avatarGround = new Vector3(0, 3, 0);
  private lastDeaths: number | null = null;
  private lastAdvancements: number | null = null;

  // 动画时钟
  private raf = 0;
  private running = false;
  private disposed = false;
  private lastFrameTs = 0;
  private time = 0;
  private camAngle = 0.6;
  private sunAngle = 0.9;

  private readonly scratchVec = new Vector3();
  private readonly scratchColor = new Color();

  constructor(canvas: HTMLCanvasElement, seedKey: string, events: PlayerSceneEvents = {}) {
    this.events = events;
    // WebGL 不可用时此处抛错，由 useThreeScene 捕获并降级
    this.renderer = new WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = false;

    this.camera = new PerspectiveCamera(42, 1, 0.1, 140);
    this.fog = new Fog(0x9fc4e4, 34, 95);
    this.scene.fog = this.fog;

    const seed = hashString(seedKey);
    this.island = new Island(seed);
    this.sky = new Sky(seed);
    this.deathFx = new ParticleBurst(
      {
        count: 140,
        colorA: 0xff5040,
        colorB: 0xffb36b,
        size: 0.32,
        life: 1.1,
        emitOver: 0,
        gravity: -5,
        radial: 3.4,
        upMin: 1.0,
        upMax: 4.2,
      },
      this.glowTexture,
      seed ^ 0xdead,
    );
    this.advFx = new ParticleBurst(
      {
        count: 180,
        colorA: 0xffd75e,
        colorB: 0xfff3bd,
        size: 0.26,
        life: 1.15,
        emitOver: 0.9,
        gravity: -3.2,
        radial: 0.8,
        upMin: 3.0,
        upMax: 4.6,
      },
      this.glowTexture,
      seed ^ 0x901d,
    );

    this.dir.position.set(14, 22, 8);
    this.glow.position.set(0, -3.5, 0);

    this.world.add(
      this.island.mesh,
      this.avatar.group,
      this.rings.group,
      this.trail.line,
      this.deathFx.points,
      this.advFx.points,
      this.glow,
    );
    this.scene.add(this.world, this.sky.group, this.hemi, this.dir);

    // 主题初始化（全量应用一次）
    this.themeFrom = cloneTheme(THEMES.overworld);
    this.themeTo = { current: THEMES.overworld };
    this.live = cloneTheme(THEMES.overworld);
    this.island.applyThemeColors(this.live);
    this.trail.setColor(this.live.trailColor);

    const y0 = this.island.heightAt(0, 0);
    this.avatar.snap(0, y0, 0);
    this.avatarGround.set(0, y0, 0);
    this.rings.group.position.set(0, y0 + 0.07, 0);
  }

  // ── 数据入口（React effect 推送）────────────────────

  update(input: PlayerSceneInput): void {
    if (this.disposed) return;

    const kind = dimensionKind(input.dimension);
    if (kind !== this.kind) {
      this.kind = kind;
      this.themeFrom = cloneTheme(this.live);
      this.themeTo.current = THEMES[kind];
      this.themeT = 0;
    }

    this.rings.setHealth(input.health);
    this.rings.setFood(input.food);

    if (input.position !== null) this.applyPosition(input.position, input.yaw);

    if (input.deaths !== null) {
      if (this.lastDeaths !== null && input.deaths > this.lastDeaths) {
        this.scratchVec.copy(this.avatarGround).setY(this.avatarGround.y + 0.9);
        this.deathFx.trigger(this.scratchVec, this.time);
        this.trail.clear();
        this.events.onDeath?.();
      }
      this.lastDeaths = input.deaths;
    }
    if (input.advancements !== null) {
      if (this.lastAdvancements !== null && input.advancements > this.lastAdvancements) {
        this.scratchVec.copy(this.avatarGround).setY(this.avatarGround.y + 0.3);
        this.advFx.trigger(this.scratchVec, this.time);
      }
      this.lastAdvancements = input.advancements;
    }
  }

  private applyPosition(p: { x: number; y: number; z: number }, yaw: number | null): void {
    const now = performance.now();
    const mx = wrapCoord(p.x, WRAP_HALF);
    const mz = wrapCoord(p.z, WRAP_HALF);
    const my = this.island.heightAt(mx, mz);

    if (!this.hasRef) {
      this.hasRef = true;
      this.lastWorldPos.set(p.x, p.y, p.z);
      this.baseWorldY = p.y;
      this.avatar.snap(mx, my, mz);
      this.avatarGround.set(mx, my, mz);
      this.trail.addPoint(mx, my + 0.2, mz, now);
      return;
    }

    const dx = p.x - this.lastWorldPos.x;
    const dy = p.y - this.lastWorldPos.y;
    const dz = p.z - this.lastWorldPos.z;
    this.lastWorldPos.set(p.x, p.y, p.z);
    const moved = Math.hypot(dx, dz) > 0.02;
    const teleport =
      Math.abs(dx) > TELEPORT_DIST || Math.abs(dy) > TELEPORT_DIST || Math.abs(dz) > TELEPORT_DIST;
    const wrapJump =
      Math.abs(mx - this.avatarGround.x) > WRAP_HALF || Math.abs(mz - this.avatarGround.z) > WRAP_HALF;

    if (teleport) {
      // 传送：轨迹断线重起，小人瞬移不滑行
      this.trail.clear();
      this.baseWorldY = p.y;
      this.avatar.snap(mx, my, mz);
    } else if (wrapJump) {
      // 回绕跳变：轨迹断口，小人瞬移
      this.trail.breakTrail();
      this.avatar.snap(mx, my, mz);
    } else {
      const heading = moved ? Math.atan2(dx, dz) : null;
      const targetYaw = yaw !== null ? -yaw : heading;
      this.avatar.setTarget(mx, my, mz, targetYaw, moved);
    }
    if (moved || teleport) this.trail.addPoint(mx, my + 0.2, mz, now);
    this.avatarGround.set(mx, my, mz);
    // 世界 Y 变化 → 岛体轻微升降视差
    this.islandYTarget = clamp((this.baseWorldY - p.y) * 0.03, -0.9, 0.9);
  }

  // ── 渲染循环 ───────────────────────────────────────

  private readonly frame = (ts: number): void => {
    if (!this.running || this.disposed) {
      this.raf = 0;
      return;
    }
    this.raf = requestAnimationFrame(this.frame);
    const dt = clamp((ts - this.lastFrameTs) / 1000, 0, 0.066);
    this.lastFrameTs = ts;
    this.time += dt;

    // 主题过渡
    if (this.themeT < 1) {
      this.themeT = Math.min(1, this.themeT + dt / THEME_FADE_S);
      lerpThemeInto(this.live, this.themeFrom, this.themeTo.current, easeInOut(this.themeT));
      this.island.applyThemeColors(this.live);
      this.trail.setColor(this.live.trailColor);
    }

    this.updateEnvironment(dt);

    this.island.update(this.time);
    this.world.position.y = damp(this.world.position.y, this.islandYTarget, 2.5, dt);

    this.avatar.update(dt, this.time);
    const ap = this.avatar.group.position;
    this.rings.group.position.set(ap.x, ap.y + 0.07, ap.z);
    this.rings.update(dt, this.time);
    this.trail.update(performance.now());
    this.deathFx.update(this.time);
    this.advFx.update(this.time);

    // 相机缓慢环绕 + 极轻微呼吸
    this.camAngle += dt * 0.04;
    const cr = 21;
    this.camera.position.set(
      Math.sin(this.camAngle) * cr,
      11.5 + Math.sin(this.time * 0.13) * 0.8,
      Math.cos(this.camAngle) * cr,
    );
    this.camera.lookAt(0, 2.6, 0);

    this.renderer.render(this.scene, this.camera);
  };

  /** 昼夜方向光 + 雾 + 天空 uniform + 岩浆点光（逐帧，零分配）。 */
  private updateEnvironment(dt: number): void {
    const live = this.live;
    this.sunAngle += dt * 0.045; // 一昼夜 ≈ 140s
    const elev = Math.sin(this.sunAngle);
    const sunAmt = live.sunAmount;

    if (sunAmt > 0.01) {
      const isDay = elev >= 0;
      const lightAngle = isDay ? this.sunAngle : this.sunAngle + Math.PI;
      const lightElev = Math.abs(elev);
      this.scratchVec.set(
        Math.cos(lightAngle) * 26,
        lightElev * 30 + 6,
        Math.sin(lightAngle) * 14 + 8,
      );
      this.dir.position.copy(this.scratchVec);
      const cycleIntensity = live.dirIntensity * (0.3 + 0.7 * lightElev) * (isDay ? 1 : 0.4);
      this.dir.intensity = cycleIntensity * sunAmt + live.dirIntensity * (1 - sunAmt);
      this.scratchColor.copy(isDay ? live.sunColor : live.moonColor).lerp(live.dirColor, 1 - sunAmt);
      this.dir.color.copy(this.scratchColor);
      this.sky.setSun(this.scratchVec, this.scratchColor, sunAmt > 0.5);
      // 主世界夜间星野浮现
      const night = clamp(-elev * 2.5, 0, 1);
      this.sky.setStarOpacity(Math.max(live.starOpacity, night * 0.7 * sunAmt));
      this.hemi.intensity = live.hemiIntensity * (0.55 + 0.45 * Math.max(0.15, elev));
    } else {
      this.dir.position.set(14, 22, 8);
      this.dir.intensity = live.dirIntensity;
      this.dir.color.copy(live.dirColor);
      this.sky.setSun(this.scratchVec, this.scratchColor, false);
      this.sky.setStarOpacity(live.starOpacity);
      this.hemi.intensity = live.hemiIntensity;
    }

    this.hemi.color.copy(live.hemiSky);
    this.hemi.groundColor.copy(live.hemiGround);

    // 下界岩浆点光闪烁
    const flicker =
      this.kind === "the_nether"
        ? 1 + Math.sin(this.time * 6.3) * 0.18 + Math.sin(this.time * 9.7) * 0.1
        : 1;
    this.glow.intensity = live.glowIntensity * flicker;
    this.glow.color.copy(live.glowColor);

    this.fog.color.copy(live.fogColor);
    this.fog.near = live.fogNear;
    this.fog.far = live.fogFar;
    this.sky.uTop.value.copy(live.skyTop);
    this.sky.uBottom.value.copy(live.skyBottom);
  }

  // ── 生命周期 ───────────────────────────────────────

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
    this.island.dispose();
    this.avatar.dispose();
    this.rings.dispose();
    this.trail.dispose();
    this.deathFx.dispose();
    this.advFx.dispose();
    this.sky.dispose();
    this.glowTexture.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
