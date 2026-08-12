/**
 * cognition 包测试装备。
 * 组合真实现：createInMemoryPlayerStores / createLongTermMemory+createWorkingMemory /
 * createKnowledgeBase（喂手写 IGameData 桩数据）/ createSkillRegistry+registerBuiltinSkills /
 * createFakeProvider 注入 createModelGateway（extraProviders）/ 真 EventBus + ManualClock。
 * 感知与技能引擎用桩：
 *  - cognition 架构铁律禁止 import mc-adapter（dependency-cruiser 规则含测试目录），
 *    故不能用 createFakeAdapter+createPerception，改用 IPerceptionQuery/ISnapshotProjector 桩；
 *  - 引擎用记录型 stub（任务规格明示允许），可控制 invoke 结果并记录调用。
 */
import { fileURLToPath } from "node:url";
import {
  ManualClock,
  collectingLogger,
  createEventBus,
  immediateSleeper,
  noopLogger,
  seededRng,
  type EntityObs,
  type IEventBus,
  type ILogger,
  type ItemReq,
  type ItemStack,
  type InventoryState,
  type LogContext,
  type LogLevel,
  type Result,
  type SelfState,
  type VoxEvent,
} from "@voxmind/core";
import { loadConfig, type IConfigStore, type RouteEntry } from "@voxmind/config";
import { createKnowledgeBase, type IKnowledgeBase } from "@voxmind/knowledge";
import { createLongTermMemory, createWorkingMemory, type ILongTermMemory, type IWorkingMemory } from "@voxmind/memory";
import {
  createFakeProvider,
  createModelGateway,
  type FakeProviderHandle,
  type FakeProviderScript,
  type ModelGatewayHandle,
} from "@voxmind/model-gateway";
import type { IPerceptionQuery, ISnapshotProjector, Snapshot } from "@voxmind/perception";
import { createInMemoryPlayerStores, type PlayerStores } from "@voxmind/persistence";
import {
  createSkillRegistry,
  registerBuiltinSkills,
  type ISkillEngine,
  type ISkillRegistry,
  type InvokeOpts,
  type SkillResult,
} from "@voxmind/skills";
import {
  createCognition,
  type CognitionHandle,
  type DecisionOutput,
  type DecisionTrace,
} from "@voxmind/cognition";

export const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts", import.meta.url));

export function unwrapOk<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

/** 排空微任务链（决策循环全部是立即落定的 Promise，一个宏任务轮即可传递闭环）。 */
export async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ── IGameData 桩（真 createKnowledgeBase 的数据底座；结构化真值最小集）──────

interface StubRecipe {
  result: ItemReq;
  ingredients: ItemReq[];
  requiresTable: boolean;
}

const STUB_ITEMS: readonly string[] = [
  "oak_log",
  "oak_planks",
  "stick",
  "crafting_table",
  "wooden_pickaxe",
  "cobblestone",
  "stone",
  "stone_pickaxe",
  "furnace",
  "coal",
  "torch",
  "raw_iron",
  "iron_ore",
  "iron_ingot",
  "iron_pickaxe",
  "bread",
  "diamond",
];

const STUB_RECIPES: Record<string, StubRecipe[]> = {
  oak_planks: [{ result: { name: "oak_planks", count: 4 }, ingredients: [{ name: "oak_log", count: 1 }], requiresTable: false }],
  stick: [{ result: { name: "stick", count: 4 }, ingredients: [{ name: "oak_planks", count: 2 }], requiresTable: false }],
  crafting_table: [{ result: { name: "crafting_table", count: 1 }, ingredients: [{ name: "oak_planks", count: 4 }], requiresTable: false }],
  torch: [{ result: { name: "torch", count: 4 }, ingredients: [{ name: "coal", count: 1 }, { name: "stick", count: 1 }], requiresTable: false }],
  iron_pickaxe: [
    {
      result: { name: "iron_pickaxe", count: 1 },
      ingredients: [
        { name: "iron_ingot", count: 3 },
        { name: "stick", count: 2 },
      ],
      requiresTable: true,
    },
  ],
};

const STUB_ENTITIES: Record<string, { kind: "hostile" | "passive" | "neutral" | "player" | "other"; hp: number }> = {
  zombie: { kind: "hostile", hp: 20 },
  skeleton: { kind: "hostile", hp: 20 },
  cow: { kind: "passive", hp: 10 },
};

/** 手写 IGameData 桩（结构满足 @voxmind/game-data 契约；经 knowledge 的参数类型约束校验）。 */
export function createGameDataStub(): Parameters<typeof createKnowledgeBase>[0]["gameData"] {
  const items = new Set(STUB_ITEMS);
  return {
    mcVersion: () => "1.21.1",
    canonicalize(nameOrAlias: string) {
      const n = nameOrAlias.trim().toLowerCase().replace(/\s+/g, "_");
      if (items.has(n)) return { kind: "item", name: n };
      if (n in STUB_ENTITIES) return { kind: "entity", name: n };
      return null;
    },
    exists(name: string) {
      return items.has(name) || name in STUB_ENTITIES;
    },
    item(name: string) {
      return items.has(name) ? { id: 1, name, displayName: name, stackSize: 64 } : null;
    },
    block(name: string) {
      return items.has(name)
        ? {
            id: 1,
            name,
            displayName: name,
            harvestTools:
              name === "iron_ore" ? ["stone_pickaxe", "iron_pickaxe"] : [],
            drops: [name],
            diggable: true,
          }
        : null;
    },
    entity(name: string) {
      const e = STUB_ENTITIES[name];
      return e === undefined ? null : { id: 1, name, displayName: name, kind: e.kind, hp: e.hp };
    },
    recipesFor(item: string) {
      return (STUB_RECIPES[item] ?? []).map((r) => ({
        result: { ...r.result },
        ingredients: r.ingredients.map((i) => ({ ...i })),
        requiresTable: r.requiresTable,
      }));
    },
    smeltingFor(item: string) {
      return item === "raw_iron" || item === "iron_ore" ? { input: item, output: "iron_ingot" } : null;
    },
    fuels: () => [{ name: "coal", burnTicks: 1600 }],
    food(name: string) {
      return name === "bread" ? { name, foodPoints: 5, saturation: 6 } : null;
    },
    biome(name: string) {
      return name === "plains"
        ? {
            id: 1,
            name,
            displayName: "Plains",
            category: "plains",
            dimension: "overworld",
            temperature: 0.8,
            hasPrecipitation: true,
          }
        : null;
    },
    zhName(name: string) {
      return name === "iron_pickaxe" ? "铁镐" : null;
    },
    allItemNames: () => [...STUB_ITEMS],
  };
}

let cachedKb: IKnowledgeBase | null = null;
export function testKnowledge(): IKnowledgeBase {
  cachedKb ??= createKnowledgeBase({ gameData: createGameDataStub() });
  return cachedKb;
}

// ── 感知桩 ────────────────────────────────────────────────────────────

export interface PerceptionStub {
  query: IPerceptionQuery;
  projector: ISnapshotProjector;
  setInventory(items: ItemStack[]): void;
  setHostiles(hs: EntityObs[]): void;
  setSelf(patch: Partial<SelfState>): void;
}

export function createPerceptionStub(init?: {
  inventory?: ItemStack[];
  hostiles?: EntityObs[];
  self?: Partial<SelfState>;
  armor?: InventoryState["armor"];
  heldItem?: ItemStack;
}): PerceptionStub {
  let items: ItemStack[] = init?.inventory ?? [];
  let hostiles: EntityObs[] = init?.hostiles ?? [];
  let self: SelfState = {
    position: { x: 0, y: 64, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    health: 20,
    food: 18,
    saturation: 5,
    air: 300,
    xpLevel: 0,
    onGround: true,
    inWater: false,
    inLava: false,
    effects: [],
    gameMode: "survival",
    isSleeping: false,
    dimension: "overworld",
    ...init?.self,
  };
  const armor = init?.armor ?? {};
  const heldItem = init?.heldItem;

  const snap = (profile: Snapshot["profile"]): Snapshot => ({
    profile,
    text: `血量 20/20，饥饿 18/20，白天，位于 [0, 64, 0]；背包：${items.map((i) => `${i.name}×${i.count}`).join("、") || "空"}`,
    data: {},
    generatedAt: 0,
    worldVersion: 1,
  });

  const query: IPerceptionQuery = {
    self: () => ({ ...self, effects: self.effects.map((effect) => ({ ...effect })) }),
    env: () => ({
      timeOfDay: 6_000,
      phase: "day",
      weather: "clear",
      dimension: "overworld",
      biome: "plains",
      lightLevel: 15,
    }),
    blockAt: () => null,
    nearestBlock: () => null,
    blocksInRadius: () => [],
    nearestEntity: () => null,
    hostilesNear: (r) => hostiles.filter((h) => h.distance <= r),
    inventory: () => ({
      items,
      freeSlots: 36 - items.length,
      armor,
      ...(heldItem !== undefined ? { heldItem } : {}),
    }),
    hasItems: (req) => {
      const counts = new Map<string, number>();
      for (const it of items) counts.set(it.name, (counts.get(it.name) ?? 0) + it.count);
      const missing: ItemReq[] = [];
      for (const r of req) {
        const have = counts.get(r.name) ?? 0;
        if (have < r.count) missing.push({ name: r.name, count: r.count - have });
      }
      return { ok: missing.length === 0, missing };
    },
    landmark: () => null,
    pathProbe: async () => "unknown",
    spatialContext: () => null,
    inspectTarget: () => null,
    snapshot: (profile) => snap(profile),
  };

  return {
    query,
    projector: { snapshot: (profile) => snap(profile) },
    setInventory: (v) => {
      items = v;
    },
    setHostiles: (v) => {
      hostiles = v;
    },
    setSelf: (patch) => {
      self = { ...self, ...patch };
    },
  };
}

// ── 记录型技能引擎桩（任务规格明示允许 stub engine 记录）────────────────

export interface EngineStub extends ISkillEngine {
  invocations: Array<{ name: string; args: unknown; opts: InvokeOpts | undefined }>;
  aborts: Array<"preempted" | "cancelled">;
  /** invoke 的固定返回（默认 success）。 */
  nextResult: SkillResult<unknown>;
  runningName: string | null;
  runningPriority: "main" | "reflex";
}

export function createEngineStub(): EngineStub {
  const stub: EngineStub = {
    invocations: [],
    aborts: [],
    nextResult: { status: "success", value: null },
    runningName: null,
    runningPriority: "main",
    async invoke(name, args, opts) {
      stub.invocations.push({ name, args, opts });
      return stub.nextResult;
    },
    current: () =>
      stub.runningName === null
        ? null
        : { name: stub.runningName, invocationId: "inv-1", startedAt: 0, priority: stub.runningPriority },
    async abortCurrent(reason) {
      stub.aborts.push(reason);
      stub.runningName = null;
    },
  };
  return stub;
}

// ── 决策输出工厂 ──────────────────────────────────────────────────────

export function decision(partial?: Partial<DecisionOutput>): DecisionOutput {
  return {
    reasoningDigest: "测试决策",
    goalOps: [],
    nextAction: { kind: "wait", wait: { reason: "观望", timeoutSec: 600 } },
    sayToPlayer: null,
    ...partial,
  };
}

// ── 全量认知 rig ──────────────────────────────────────────────────────

export type Steps = FakeProviderScript["steps"];

export interface RigOpts {
  main?: Steps;
  gate?: Steps;
  persona?: Steps;
  research?: Steps;
  reflex?: Steps;
  gatekeeperCfg?: Record<string, unknown>;
  cognitionCfg?: Record<string, unknown>;
  owners?: string[];
  inventory?: ItemStack[];
  hostiles?: EntityObs[];
  self?: Partial<SelfState>;
  armor?: InventoryState["armor"];
  heldItem?: ItemStack;
  serverCommandError?: string;
}

export type LogSink = Array<{ level: LogLevel; event: string; ctx?: LogContext }>;

export interface CogRig {
  cognition: CognitionHandle;
  bus: IEventBus;
  clock: ManualClock;
  store: IConfigStore;
  gw: ModelGatewayHandle;
  stores: PlayerStores;
  knowledge: IKnowledgeBase;
  memory: ILongTermMemory;
  workingMemory: IWorkingMemory;
  skillRegistry: ISkillRegistry;
  engine: EngineStub;
  perception: PerceptionStub;
  fpMain: FakeProviderHandle;
  fpGate: FakeProviderHandle;
  fpPersona: FakeProviderHandle;
  fpResearch: FakeProviderHandle;
  fpReflex: FakeProviderHandle;
  traces: DecisionTrace[];
  says: string[];
  serverCommands: string[];
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  healthStuck: Array<{ signal: string; detail: string; class: string }>;
  logs: LogSink;
  logger: ILogger;
}

function route(endpointId: string): RouteEntry {
  return { adapter: "openai-chat-completions", endpointId, model: "m-test", retries: 0 };
}

export function createRig(opts?: RigOpts): CogRig {
  const clock = new ManualClock(1_000_000);
  let idSeq = 0;
  const idGen = (): string => `id-${++idSeq}`;
  const logs: LogSink = [];
  const logger = collectingLogger(logs);
  const bus = createEventBus({ clock, idGen });

  const stores = createInMemoryPlayerStores();
  const knowledge = testKnowledge();
  const perception = createPerceptionStub({
    inventory: opts?.inventory ?? [],
    hostiles: opts?.hostiles ?? [],
    ...(opts?.self !== undefined ? { self: opts.self } : {}),
    ...(opts?.armor !== undefined ? { armor: opts.armor } : {}),
    ...(opts?.heldItem !== undefined ? { heldItem: opts.heldItem } : {}),
  });

  const skillRegistry = createSkillRegistry();
  registerBuiltinSkills(skillRegistry);
  const engine = createEngineStub();

  const memory = createLongTermMemory({
    repo: stores.memories,
    clock,
    idGen,
    logger: noopLogger,
    playerId: "p1",
  });
  const workingMemory = createWorkingMemory({ clock, memory });

  const fpMain = createFakeProvider("fp-main", { steps: opts?.main ?? [{ kind: "structured", value: decision() }] });
  const fpGate = createFakeProvider("fp-gate", {
    steps: opts?.gate ?? [
      { kind: "structured", value: { disposition: "BUFFER", priority: "low", importance: 0.3, reason: "默认缓冲" } },
    ],
  });
  const fpPersona = createFakeProvider("fp-persona", { steps: opts?.persona ?? [{ kind: "text", text: "（润色后的话）" }] });
  const fpResearch = createFakeProvider("fp-research", {
    steps: opts?.research ?? [{ kind: "structured", value: { summary: "无", confidence: 0.1, sources: [] } }],
  });
  const fpReflex = createFakeProvider("fp-reflex", {
    steps: opts?.reflex ?? [
      {
        kind: "structured",
        value: {
          combat: {
            stance: "avoid",
            minHealth: 16,
            maxHostiles: 1,
            engageKinds: [],
            avoidKinds: [],
          },
          underwater: { honorWaterBreathing: true, minRemainingTicks: 200 },
          rationale: "测试基座默认采用保守策略",
        },
      },
    ],
  });

  const store = unwrapOk(
    loadConfig({
      env: {},
      overrides: [
        {
          player: {
            owners: opts?.owners ?? ["OwnerA"],
            persona: { name: "小黑", style: "冷静寡言" },
          },
          model: {
            routes: {
              "main-brain": route("fp-main"),
              gatekeeper: route("fp-gate"),
              "chat-persona": route("fp-persona"),
              research: route("fp-research"),
              "reflex-policy": route("fp-reflex"),
            },
          },
          ...(opts?.gatekeeperCfg !== undefined ? { gatekeeper: opts.gatekeeperCfg } : {}),
          cognition: {
            reflexPolicyEnabled: opts?.reflex !== undefined,
            ...(opts?.cognitionCfg ?? {}),
          },
        },
      ],
    }),
  );

  const gw = createModelGateway({
    config: store,
    clock,
    rng: seededRng(7),
    logger: noopLogger,
    sleeper: immediateSleeper,
    extraProviders: {
      "fp-main": fpMain,
      "fp-gate": fpGate,
      "fp-persona": fpPersona,
      "fp-research": fpResearch,
      "fp-reflex": fpReflex,
    },
  });

  const traces: DecisionTrace[] = [];
  const says: string[] = [];
  const serverCommands: string[] = [];
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const healthStuck: Array<{ signal: string; detail: string; class: string }> = [];
  bus.subscribe("health.stuck", (e) => {
    healthStuck.push(e.payload);
  });

  const cognition = createCognition({
    bus,
    perceptionQuery: perception.query,
    projector: perception.projector,
    skillEngine: engine,
    skillRegistry,
    memory,
    workingMemory,
    knowledge,
    router: gw.router,
    goalRepo: stores.goals,
    config: () => store.current(),
    clock,
    rng: seededRng(11),
    idGen,
    logger,
    traceSink: (t) => traces.push(t),
    playerId: "p1",
    say: async (text) => {
      says.push(text);
    },
    serverCommand: async (text) => {
      serverCommands.push(text);
      if (opts?.serverCommandError !== undefined) throw new Error(opts.serverCommandError);
      return "ok: 已执行";
    },
    audit: (action, detail) => {
      audits.push({ action, detail });
    },
    promptsDir: PROMPTS_DIR,
  });

  return {
    cognition,
    bus,
    clock,
    store,
    gw,
    stores,
    knowledge,
    memory,
    workingMemory,
    skillRegistry,
    engine,
    perception,
    fpMain,
    fpGate,
    fpPersona,
    fpResearch,
    fpReflex,
    traces,
    says,
    serverCommands,
    audits,
    healthStuck,
    logs,
    logger,
  };
}

/** 手工构造 VoxEvent（gatekeeper.judge 直测用）。 */
export function evt(type: string, payload: unknown = {}, ts = 1_000_000): VoxEvent {
  return { id: `evt-${type}-${ts}`, type, ts, payload, source: "test" };
}

/** 取 FakeProvider 第 n 次调用的 user 消息合并文本（断言上下文内容用）。 */
export function userTextOf(fp: FakeProviderHandle, n: number): string {
  const call = fp.calls[n];
  if (call === undefined) throw new Error(`fake provider 无第 ${n} 次调用（共 ${fp.calls.length} 次）`);
  return call.req.messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n");
}
