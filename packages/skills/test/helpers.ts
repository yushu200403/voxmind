/**
 * skills 包测试装备：
 *  - FakeAdapter（@voxmind/mc-adapter）驱动世界；
 *  - 自建 IPerceptionQuery stub 包一层 FakeAdapter view（不依赖 perception 包实现，避免并行开发耦合）；
 *  - SkillKbView stub 包一层真 createGameData（真实配方接地）；
 *  - 事件总线 + journal 记录器 + ManualClock，全部离线确定性。
 */
import {
  createEventBus,
  ManualClock,
  noopLogger,
  type IEventBus,
  type ItemReq,
  type VoxEvent,
} from "@voxmind/core";
import { createFakeAdapter, type FakeAdapterHandleEx, type FakeAdapterOpts } from "@voxmind/mc-adapter";
import type { FakeWorldSetup, IActuator } from "@voxmind/mc-adapter";
import { createGameData, type IGameData } from "@voxmind/game-data";
import type { IPerceptionQuery, LandmarkKind, LandmarkRef } from "@voxmind/perception";
import {
  createSkillEngine,
  createSkillRegistry,
  registerBuiltinSkills,
  type ISkillEngine,
  type ISkillRegistry,
  type SkillEngineDeps,
  type SkillKbView,
} from "@voxmind/skills";

// ── IPerceptionQuery stub（FakeAdapter view 包装 + 内存地标表）──────────
export interface TestPerception {
  query: IPerceptionQuery;
  setLandmark(lm: LandmarkRef): void;
  landmarks: Map<LandmarkKind, LandmarkRef>;
}

export function createTestPerception(handle: FakeAdapterHandleEx): TestPerception {
  const view = handle.adapter.world.view();
  const landmarks = new Map<LandmarkKind, LandmarkRef>();

  const query: IPerceptionQuery = {
    self: () => view.self(),
    env: () => view.env(),
    blockAt: (pos) => view.blockAt(pos),
    nearestBlock: (filter, maxDist = 64) => view.findBlocks(filter.names, { maxDist, count: 1 })[0] ?? null,
    blocksInRadius: (filter, r, limit = 32) => view.findBlocks(filter.names, { maxDist: r, count: limit }),
    nearestEntity: (filter) => {
      const list = view
        .entities()
        .filter((e) => (filter.ids === undefined ? true : filter.ids.includes(e.id)))
        .filter((e) => (filter.kinds === undefined ? true : filter.kinds.includes(e.kind)))
        .filter((e) => (filter.category === undefined ? true : e.category === filter.category))
        .filter((e) => (filter.maxDist === undefined ? true : e.distance <= filter.maxDist))
        .sort((a, b) => a.distance - b.distance);
      return list[0] ?? null;
    },
    hostilesNear: (r) => view.entities().filter((e) => e.category === "hostile" && e.distance <= r),
    inventory: () => view.inventory(),
    hasItems: (req: ItemReq[]) => {
      const inv = view.inventory();
      const counts = new Map<string, number>();
      for (const it of inv?.items ?? []) counts.set(it.name, (counts.get(it.name) ?? 0) + it.count);
      const missing: ItemReq[] = [];
      for (const r of req) {
        const have = counts.get(r.name) ?? 0;
        if (have < r.count) missing.push({ name: r.name, count: r.count - have });
      }
      return { ok: missing.length === 0, missing };
    },
    landmark: (kind) => landmarks.get(kind) ?? null,
    pathProbe: (to, budgetMs) => view.pathProbe(to, budgetMs),
    spatialContext: (radius) => view.spatialContext(radius),
    inspectTarget: (target) => {
      let position = target.position;
      if (target.kind === "entity" && target.entityId !== undefined) {
        position = view.entities().find((entity) => entity.id === target.entityId)?.position;
      }
      return position === undefined
        ? null
        : view.inspectTarget(position, target.kind, target.entityId);
    },
    snapshot: (profile) => ({
      profile,
      text: "fake snapshot",
      data: {},
      generatedAt: 0,
      worldVersion: 0,
    }),
  };

  return { query, setLandmark: (lm) => landmarks.set(lm.kind, lm), landmarks };
}

// ── SkillKbView stub（真 createGameData 包装）──────────────────────────
let cachedGameData: IGameData | null = null;

export function createTestKb(): SkillKbView {
  cachedGameData ??= createGameData(); // minecraft-data 加载较重，测试进程内复用
  const gd = cachedGameData;
  return {
    exists: (name) => gd.exists(name),
    getBlock: (name) => {
      const block = gd.block(name);
      return block === null
        ? null
        : { name: block.name, diggable: block.diggable, harvestTools: [...(block.harvestTools ?? [])] };
    },
    getRecipe: (item) => {
      const recipes = gd.recipesFor(item);
      return recipes.length > 0 ? recipes : null;
    },
    getSmelting: (item) => gd.smeltingFor(item),
    requirementsFor: (item, count = 1) => {
      const recipes = gd.recipesFor(item);
      const first = recipes[0];
      if (first === undefined) return null;
      const crafts = Math.ceil(count / Math.max(1, first.result.count));
      const needed = first.ingredients.map((i) => ({ name: i.name, count: i.count * crafts }));
      return { needed, missing: [] }; // stub：不带背包上下文，missing 恒空
    },
  };
}

// ── 引擎装配 ───────────────────────────────────────────────────────────
export interface JournalRecord {
  invocationId: string;
  skill: string;
  argsJson: string;
  status: "started" | "success" | "failed" | "aborted";
  reasonJson?: string;
  corrId?: string;
}

export interface TestRig {
  handle: FakeAdapterHandleEx;
  perception: TestPerception;
  kb: SkillKbView;
  registry: ISkillRegistry;
  engine: ISkillEngine;
  bus: IEventBus;
  clock: ManualClock;
  /** skill.* 事件按发布顺序记录。 */
  skillEvents: VoxEvent[];
  journal: JournalRecord[];
  registeredLandmarks: LandmarkRef[];
}

export interface RigOpts {
  world?: FakeWorldSetup;
  fake?: FakeAdapterOpts;
  defaultTimeoutMs?: number;
  /** 默认 true：注册全部内置技能。 */
  builtin?: boolean;
  /** 包装 FakeAdapter 的 act（如模拟"走到掉落物处自动拾取"）。 */
  actWrap?: (act: IActuator, handle: FakeAdapterHandleEx) => IActuator;
}

export function createRig(opts?: RigOpts): TestRig {
  const handle = createFakeAdapter(opts?.world, opts?.fake);
  const perception = createTestPerception(handle);
  const kb = createTestKb();
  const clock = new ManualClock();
  let idSeq = 0;
  const idGen = (): string => `id-${++idSeq}`;
  const bus = createEventBus({ clock, idGen });
  const skillEvents: VoxEvent[] = [];
  bus.subscribePrefix("skill.", (e) => {
    skillEvents.push(e);
  });
  const journal: JournalRecord[] = [];
  const registeredLandmarks: LandmarkRef[] = [];

  const registry = createSkillRegistry();
  if (opts?.builtin !== false) registerBuiltinSkills(registry);

  const deps: SkillEngineDeps = {
    registry,
    ctxBase: {
      world: perception.query,
      act: opts?.actWrap !== undefined ? opts.actWrap(handle.adapter.act, handle) : handle.adapter.act,
      caps: handle.adapter.caps,
      kb,
      log: noopLogger,
      registerLandmark: (lm) => {
        registeredLandmarks.push(lm);
        perception.setLandmark(lm);
      },
    },
    bus,
    clock,
    idGen,
    logger: noopLogger,
    ...(opts?.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: opts.defaultTimeoutMs } : {}),
    journal: (entry) => {
      journal.push({ ...entry });
    },
  };
  const engine = createSkillEngine(deps);

  return { handle, perception, kb, registry, engine, bus, clock, skillEvents, journal, registeredLandmarks };
}

/** skill.* 事件类型序列（断言顺序用）。 */
export function eventTypes(rig: TestRig): string[] {
  return rig.skillEvents.map((e) => e.type);
}

/** 微任务冲刷（FakeAdapter 动作是同步落定的 Promise）。 */
export async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}
