import { describe, expect, it } from "vitest";
import type { BlockObs, EntityObs, EnvState, InventoryState, ItemReq, SelfState, Vec3 } from "@voxmind/core";
import type { IPerceptionQuery, LandmarkRef } from "../src/index";
import {
  assessAffordance,
  summarizeImmediateAffordances,
  type AffordanceKnowledge,
} from "../src/index";

const SELF: SelfState = {
  position: { x: 0, y: 64, z: 0 },
  velocity: { x: 0, y: 0, z: 0 },
  yaw: 0,
  pitch: 0,
  health: 20,
  food: 20,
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
};

const ENV: EnvState = {
  timeOfDay: 13_000,
  phase: "night",
  weather: "clear",
  dimension: "overworld",
  biome: "plains",
  lightLevel: 4,
};

const EMPTY_INV: InventoryState = { items: [], freeSlots: 36, armor: {} };

function worldStub(opts?: {
  self?: Partial<SelfState>;
  env?: EnvState | null;
  inventory?: InventoryState;
  blocks?: BlockObs[];
  entities?: EntityObs[];
  bed?: LandmarkRef;
  path?: "reachable" | "unreachable" | "unknown";
}): IPerceptionQuery {
  const self = { ...SELF, ...opts?.self };
  const env = opts?.env === null ? null : opts?.env ?? ENV;
  const inventory = opts?.inventory ?? EMPTY_INV;
  const blocks = opts?.blocks ?? [];
  const entities = opts?.entities ?? [];
  return {
    self: () => self,
    env: () => env,
    nearestBlock: (filter) => blocks.find((block) => filter.names.includes(block.name)) ?? null,
    blocksInRadius: (filter) => blocks.filter((block) => filter.names.includes(block.name)),
    nearestEntity: (filter) =>
      entities
        .filter((entity) => filter.kinds === undefined || filter.kinds.includes(entity.kind))
        .filter((entity) => filter.category === undefined || filter.category === entity.category)
        .filter((entity) => filter.maxDist === undefined || entity.distance <= filter.maxDist)
        .sort((a, b) => a.distance - b.distance)[0] ?? null,
    hostilesNear: (radius) => entities.filter((entity) => entity.category === "hostile" && entity.distance <= radius),
    inventory: () => inventory,
    hasItems: (req: ItemReq[]) => {
      const counts = new Map(inventory.items.map((item) => [item.name, item.count]));
      const missing = req
        .map((item) => ({ name: item.name, count: Math.max(0, item.count - (counts.get(item.name) ?? 0)) }))
        .filter((item) => item.count > 0);
      return { ok: missing.length === 0, missing };
    },
    landmark: (kind) => (kind === "bed" ? opts?.bed ?? null : null),
    pathProbe: async (_target: Vec3) => opts?.path ?? "reachable",
    snapshot: (profile) => ({ profile, text: "", data: {}, generatedAt: 0, worldVersion: 1 }),
  };
}

const knowledge: AffordanceKnowledge = {
  getBlock: (name) => {
    if (name === "iron_ore") {
      return { name, diggable: true, harvestTools: ["stone_pickaxe", "iron_pickaxe", "diamond_pickaxe"] };
    }
    if (name === "crafting_table") return { name, diggable: true, harvestTools: [] };
    return null;
  },
  getRecipe: (item) =>
    item === "iron_pickaxe"
      ? [
          {
            result: { name: "iron_pickaxe", count: 1 },
            ingredients: [
              { name: "iron_ingot", count: 3 },
              { name: "stick", count: 2 },
            ],
            requiresTable: true,
          },
        ]
      : null,
};

describe("动作可供性", () => {
  it("下界睡眠被确定性阻止并说明爆炸风险", async () => {
    const world = worldStub({ self: { dimension: "the_nether" } });
    const result = await assessAffordance(world, knowledge, { action: "sleep" });
    expect(result.status).toBe("blocked");
    expect(result.recommendation).toBe("avoid");
    expect(result.risks.join(" ")).toContain("爆炸");
  });

  it("显式睡眠坐标没有观测到床时要求重新观察", async () => {
    const result = await assessAffordance(worldStub(), knowledge, {
      action: "sleep",
      target: { x: 8, y: 64, z: 0 },
    });
    expect(result.status).toBe("unknown");
    expect(result.missing).toContain("bed-at-target");
  });

  it("铁矿要求正确工具：木镐阻止、石镐允许", async () => {
    const target = { x: 4, y: 62, z: 0 };
    const blocks = [{ name: "iron_ore", position: target }];
    const wooden = worldStub({
      blocks,
      inventory: { items: [{ name: "wooden_pickaxe", count: 1 }], freeSlots: 35, armor: {} },
    });
    const blocked = await assessAffordance(wooden, knowledge, { action: "mine", name: "iron_ore" });
    expect(blocked.status).toBe("blocked");
    expect(blocked.missing).toContain("stone_pickaxe");

    const stone = worldStub({
      blocks,
      inventory: { items: [{ name: "stone_pickaxe", count: 1 }], freeSlots: 35, armor: {} },
    });
    const allowed = await assessAffordance(stone, knowledge, { action: "mine", name: "iron_ore" });
    expect(allowed.status).toBe("allowed");
    expect(allowed.resolvedTarget).toEqual(target);
  });

  it("合成同时检查材料和工作台", async () => {
    const materials: InventoryState = {
      items: [
        { name: "iron_ingot", count: 3 },
        { name: "stick", count: 2 },
      ],
      freeSlots: 34,
      armor: {},
    };
    const noTable = await assessAffordance(worldStub({ inventory: materials }), knowledge, {
      action: "craft",
      name: "iron_pickaxe",
    });
    expect(noTable.status).toBe("blocked");
    expect(noTable.missing).toContain("crafting_table");

    const withTable = await assessAffordance(
      worldStub({ inventory: materials, blocks: [{ name: "crafting_table", position: { x: 2, y: 64, z: 0 } }] }),
      knowledge,
      { action: "craft", name: "iron_pickaxe" },
    );
    expect(withTable.status).toBe("allowed");
  });

  it("即时提示只报告确定的高价值动作", () => {
    const text = summarizeImmediateAffordances({
      self: { ...SELF, health: 6 },
      env: ENV,
      inventory: { ...EMPTY_INV, freeSlots: 0 },
      hostiles: [
        { id: 1, kind: "zombie", category: "hostile", position: { x: 5, y: 64, z: 0 }, distance: 5 },
      ],
      bed: null,
    });
    expect(text).toContain("优先撤退");
    expect(text).toContain("背包已满");
  });
});
