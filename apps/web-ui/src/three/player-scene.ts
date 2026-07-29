/**
 * 玩家局部态势场景：只展示控制面实际提供的坐标、朝向、会话轨迹和附近实体。
 * 网格是距离参照，不代表真实方块或地形；所有实体位置均相对最新玩家坐标计算。
 */
import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
  type Material,
} from "three";
import type {
  EntityCategory,
  NearbyEntityView,
  Vec3,
  WorldViewSnapshot,
} from "../api";
import type { ResolvedTheme } from "../theme";
import type { ManagedScene } from "./use-three-scene";

export interface PlayerSceneInput {
  playerId: string;
  observationLive: boolean;
  position: Vec3 | null;
  dimension: string | null;
  worldView: WorldViewSnapshot | null;
}

const VIEW_RADIUS = 48;
const GRID_STEP = 4;
const MAX_TRAIL_POINTS = 64;
const TELEPORT_DISTANCE = 96;
export const WORLD_VIEW_STALE_MS = 15_000;

const ENTITY_CATEGORIES: readonly EntityCategory[] = [
  "hostile",
  "player",
  "neutral",
  "passive",
  "other",
  "unknown",
];

const ENTITY_COLORS: Record<ResolvedTheme, Record<EntityCategory, number>> = {
  light: {
    hostile: 0xa66d72,
    player: 0x6f879b,
    neutral: 0x8f7957,
    passive: 0x718b77,
    other: 0x80738f,
    unknown: 0x878787,
  },
  dark: {
    hostile: 0xc7868c,
    player: 0x86a0b6,
    neutral: 0xb09a70,
    passive: 0x88a58e,
    other: 0xa090b0,
    unknown: 0xa0a0a0,
  },
};

function makeGrid(): BufferGeometry {
  const values: number[] = [];
  for (let offset = -VIEW_RADIUS; offset <= VIEW_RADIUS; offset += GRID_STEP) {
    values.push(-VIEW_RADIUS, 0, offset, VIEW_RADIUS, 0, offset);
    values.push(offset, 0, -VIEW_RADIUS, offset, 0, VIEW_RADIUS);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(values, 3));
  return geometry;
}

function makeLine(points: readonly [number, number, number][]): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(points.flat(), 3));
  return geometry;
}

function makeRing(radius: number): BufferGeometry {
  const values: number[] = [];
  const segments = 96;
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    values.push(Math.cos(angle) * radius, 0.02, Math.sin(angle) * radius);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(values, 3));
  return geometry;
}

export class PlayerScene implements ManagedScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(42, 1, 0.1, 220);
  private readonly root = new Group();
  private readonly entityGroup = new Group();
  private readonly playerGroup = new Group();
  private readonly playerMarker = new Mesh(
    new ConeGeometry(0.9, 2.4, 4),
    new MeshBasicMaterial({ wireframe: true }),
  );
  private readonly directionLine = new Line(
    makeLine([
      [0, 0.1, 0],
      [0, 0.1, 4.5],
    ]),
    new LineBasicMaterial(),
  );
  private readonly gridMaterial = new LineBasicMaterial({ transparent: true, opacity: 0.18 });
  private readonly axisMaterial = new LineBasicMaterial({ transparent: true, opacity: 0.8 });
  private readonly ringMaterial = new LineBasicMaterial({ transparent: true, opacity: 0.42 });
  private readonly entityGeometry = new BoxGeometry(1.2, 2.1, 1.2);
  private readonly entityMaterials: Record<EntityCategory, MeshBasicMaterial> = {
    hostile: new MeshBasicMaterial({ wireframe: true }),
    player: new MeshBasicMaterial({ wireframe: true }),
    neutral: new MeshBasicMaterial({ wireframe: true }),
    passive: new MeshBasicMaterial({ wireframe: true }),
    other: new MeshBasicMaterial({ wireframe: true }),
    unknown: new MeshBasicMaterial({ wireframe: true }),
  };
  private readonly trailMaterial = new LineBasicMaterial();
  private readonly grid = new LineSegments(makeGrid(), this.gridMaterial);
  private readonly axes = new LineSegments(
    makeLine([
      [-VIEW_RADIUS, 0.04, 0],
      [VIEW_RADIUS, 0.04, 0],
      [0, 0.04, -VIEW_RADIUS],
      [0, 0.04, VIEW_RADIUS],
    ]),
    this.axisMaterial,
  );
  private readonly rings = [16, 32, 48].map(
    (radius) => new LineLoop(makeRing(radius), this.ringMaterial),
  );
  private readonly trailGeometry = new BufferGeometry();
  private readonly trailPositions = new Float32BufferAttribute(
    new Float32Array(MAX_TRAIL_POINTS * 3),
    3,
  ).setUsage(DynamicDrawUsage);
  private readonly trail = new Line(this.trailGeometry, this.trailMaterial);
  private readonly samples: Vec3[] = [];
  private active = false;
  private disposed = false;
  private lastPlayerId: string | null = null;
  private lastDimension: string | null = null;
  private lastObservedAt: number | null = null;
  private lastSampleKey = "";
  private breakBeforeNextSample = true;

  constructor(canvas: HTMLCanvasElement, theme: ResolvedTheme) {
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: "low-power",
    });
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.camera.position.set(52, 58, 52);
    this.camera.lookAt(0, 0, 0);
    this.trailGeometry.setAttribute("position", this.trailPositions);
    this.trailGeometry.setDrawRange(0, 0);

    this.playerMarker.position.y = 1.2;
    this.playerGroup.add(this.playerMarker, this.directionLine);
    this.root.add(
      this.grid,
      this.axes,
      ...this.rings,
      this.trail,
      this.entityGroup,
      this.playerGroup,
    );
    this.scene.add(this.root);
    this.setTheme(theme);
  }

  setTheme(theme: ResolvedTheme): void {
    const ink = theme === "dark" ? 0xffffff : 0x000000;
    const paper = theme === "dark" ? 0x000000 : 0xffffff;
    this.renderer.setClearColor(paper, 1);
    for (const material of [
      this.gridMaterial,
      this.axisMaterial,
      this.ringMaterial,
      this.trailMaterial,
      this.playerMarker.material,
      this.directionLine.material,
    ]) {
      this.setMaterialColor(material, ink);
    }
    for (const category of ENTITY_CATEGORIES) {
      this.setMaterialColor(this.entityMaterials[category], ENTITY_COLORS[theme][category]);
    }
    this.render();
  }

  update(input: PlayerSceneInput): void {
    if (this.disposed) return;
    const playerChanged = this.lastPlayerId !== null && input.playerId !== this.lastPlayerId;
    if (playerChanged) {
      this.samples.length = 0;
      this.trailGeometry.setDrawRange(0, 0);
      this.lastDimension = null;
      this.lastObservedAt = null;
      this.lastSampleKey = "";
    }
    this.lastPlayerId = input.playerId;
    if (!input.observationLive) this.breakBeforeNextSample = true;

    const position = input.position;
    if (position === null) {
      this.playerGroup.visible = false;
      this.directionLine.visible = false;
      this.trail.visible = false;
      this.clearEntities();
      this.render();
      return;
    }

    this.playerGroup.visible = true;
    this.trail.visible = true;
    const dimensionChanged =
      this.lastDimension !== null &&
      input.dimension !== null &&
      input.dimension !== this.lastDimension;
    if (input.dimension !== null) this.lastDimension = input.dimension;

    const snapshot = input.worldView;
    const sampleKey =
      snapshot === null
        ? `${String(position.x)}:${String(position.y)}:${String(position.z)}`
        : `${String(snapshot.worldVersion)}:${String(snapshot.observedAt)}`;
    if (input.observationLive && sampleKey !== this.lastSampleKey) {
      const observedAt = snapshot?.observedAt;
      const observationGap =
        observedAt !== undefined &&
        this.lastObservedAt !== null &&
        (observedAt <= this.lastObservedAt ||
          observedAt - this.lastObservedAt > WORLD_VIEW_STALE_MS);
      this.lastSampleKey = sampleKey;
      this.appendSample(
        position,
        playerChanged || dimensionChanged || this.breakBeforeNextSample || observationGap,
      );
      this.breakBeforeNextSample = false;
      if (observedAt !== undefined) this.lastObservedAt = observedAt;
    }

    const yaw = snapshot?.self?.yaw;
    this.directionLine.visible = yaw !== undefined;
    this.playerGroup.rotation.y = yaw === undefined ? 0 : -yaw;
    this.updateTrail(position);
    this.updateEntities(snapshot?.nearbyEntities ?? [], position);
    this.render();
  }

  start(): void {
    if (this.disposed) return;
    this.active = true;
    this.render();
  }

  stop(): void {
    this.active = false;
  }

  resize(width: number, height: number): void {
    if (this.disposed || width <= 0 || height <= 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.clearEntities();
    this.grid.geometry.dispose();
    this.axes.geometry.dispose();
    for (const ring of this.rings) ring.geometry.dispose();
    this.trailGeometry.dispose();
    this.playerMarker.geometry.dispose();
    this.directionLine.geometry.dispose();
    this.entityGeometry.dispose();
    for (const material of [
      this.gridMaterial,
      this.axisMaterial,
      this.ringMaterial,
      this.trailMaterial,
      this.playerMarker.material,
      this.directionLine.material,
    ]) {
      material.dispose();
    }
    for (const material of Object.values(this.entityMaterials)) material.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  private appendSample(position: Vec3, reset: boolean): void {
    const previous = this.samples.at(-1);
    const teleported =
      previous !== undefined &&
      Math.hypot(
        position.x - previous.x,
        position.y - previous.y,
        position.z - previous.z,
      ) > TELEPORT_DISTANCE;
    if (reset || teleported) this.samples.length = 0;
    const last = this.samples.at(-1);
    if (
      last === undefined ||
      Math.hypot(position.x - last.x, position.y - last.y, position.z - last.z) >= 0.1
    ) {
      this.samples.push({ ...position });
      if (this.samples.length > MAX_TRAIL_POINTS) this.samples.shift();
    }
  }

  private updateTrail(position: Vec3): void {
    const count = Math.min(this.samples.length, MAX_TRAIL_POINTS);
    for (let index = 0; index < count; index += 1) {
      const sample = this.samples[index];
      if (sample === undefined) continue;
      this.trailPositions.setXYZ(
        index,
        sample.x - position.x,
        sample.y - position.y + 0.18,
        sample.z - position.z,
      );
    }
    this.trailGeometry.setDrawRange(0, count);
    this.trailPositions.needsUpdate = true;
    if (count > 0) this.trailGeometry.computeBoundingSphere();
  }

  private updateEntities(entities: readonly NearbyEntityView[], position: Vec3): void {
    this.clearEntities();
    for (const entity of entities) {
      const dx = entity.position.x - position.x;
      const dz = entity.position.z - position.z;
      if (Math.hypot(dx, dz) > VIEW_RADIUS) continue;
      const marker = new Mesh(this.entityGeometry, this.entityMaterials[entity.category]);
      marker.position.set(
        dx,
        entity.position.y - position.y + 1.1,
        dz,
      );
      this.entityGroup.add(marker);
    }
  }

  private clearEntities(): void {
    this.entityGroup.clear();
  }

  private setMaterialColor(material: Material | Material[], color: number): void {
    const list = Array.isArray(material) ? material : [material];
    for (const item of list) {
      if (item instanceof LineBasicMaterial || item instanceof MeshBasicMaterial) {
        item.color.setHex(color);
        item.needsUpdate = true;
      }
    }
  }

  private render(): void {
    if (!this.active || this.disposed) return;
    this.renderer.render(this.scene, this.camera);
  }
}
