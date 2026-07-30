/**
 * A 层结构化真值测试（docs/07.11）。
 * 断言值来自 game-data @ minecraft-data 1.21.1 实测（见 game-data/src/mcd.ts 实测记录）。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createGameData } from "@voxmind/game-data";
import type { IKnowledgeBase, MaterialTreeNode } from "../src/index";
import { createKnowledgeBase } from "../src/index";

let kb: IKnowledgeBase;
beforeAll(() => {
  kb = createKnowledgeBase({ gameData: createGameData() });
});

describe("exists（canonicalize 先行）", () => {
  it("中文名解析：铁镐 → iron_pickaxe (item)", () => {
    expect(kb.facts.exists("铁镐")).toEqual({ exists: true, canonical: "iron_pickaxe", kind: "item" });
  });

  it("幻觉词返回 exists:false，不带 canonical", () => {
    expect(kb.facts.exists("generator")).toEqual({ exists: false });
    expect(kb.facts.exists("发电机")).toEqual({ exists: false });
  });
});

describe("getItem / getBlock / getRecipe / getSmelting / getFood / getMob / getBiome", () => {
  it("getItem('铁镐') 返回 canonical 名与 stackSize", () => {
    const item = kb.facts.getItem("铁镐");
    expect(item?.name).toBe("iron_pickaxe");
    expect(item?.stackSize).toBe(1);
    expect(item?.maxDurability).toBe(250);
  });

  it("getBlock('iron_ore') 返回正确采掘工具与掉落物", () => {
    const block = kb.facts.getBlock("iron_ore");
    expect(block?.harvestTools).toContain("stone_pickaxe");
    expect(block?.harvestTools).not.toContain("wooden_pickaxe");
    expect(block?.drops).toContain("raw_iron");
    expect(block?.diggable).toBe(true);
  });

  it("getRecipe('iron_pickaxe')：铁锭×3 + 木棍×2，需要工作台", () => {
    const recipes = kb.facts.getRecipe("iron_pickaxe");
    expect(recipes).toHaveLength(1);
    const r = recipes?.[0];
    expect(r?.requiresTable).toBe(true);
    const sorted = [...(r?.ingredients ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    expect(sorted).toEqual([
      { name: "iron_ingot", count: 3 },
      { name: "stick", count: 2 },
    ]);
  });

  it("getRecipe：无配方（ender_pearl）与幻觉词均返回 null", () => {
    expect(kb.facts.getRecipe("ender_pearl")).toBeNull();
    expect(kb.facts.getRecipe("发电机")).toBeNull();
  });

  it("getSmelting('iron_ingot') → raw_iron 熔炼（策展表）", () => {
    expect(kb.facts.getSmelting("iron_ingot")).toEqual({ input: "raw_iron", output: "iron_ingot" });
  });

  it("getFood('cooked_beef') → 8 点饥饿值", () => {
    const f = kb.facts.getFood("cooked_beef");
    expect(f?.foodPoints).toBe(8);
  });

  it("getMob('creeper') → hostile，含 hp", () => {
    const m = kb.facts.getMob("creeper");
    expect(m?.kind).toBe("hostile");
    expect(m?.hp).toBe(20);
  });

  it("getBiome('plains') 返回维度、类别与气候事实", () => {
    expect(kb.facts.getBiome("plains")).toMatchObject({
      name: "plains",
      displayName: "Plains",
      category: "plains",
      dimension: "overworld",
      hasPrecipitation: true,
    });
    expect(kb.facts.getBiome("不存在的生态域")).toBeNull();
  });
});

describe("whatCanCraftFrom（原料倒排缓存）", () => {
  it("[oak_planks, stick] 可做出 wooden_pickaxe / crafting_table，不含铁器", () => {
    const out = kb.facts.whatCanCraftFrom(["oak_planks", "stick"]);
    expect(out).toContain("wooden_pickaxe");
    expect(out).toContain("crafting_table");
    expect(out).toContain("wooden_sword");
    expect(out).not.toContain("iron_pickaxe");
  });

  it("空材料 / 全部无法解析 → []", () => {
    expect(kb.facts.whatCanCraftFrom([])).toEqual([]);
    expect(kb.facts.whatCanCraftFrom(["发电机"])).toEqual([]);
  });
});

describe("requirementsFor（递归展开 + 循环检测）", () => {
  it("iron_pickaxe 材料树含 stick 与 iron_ingot 子树（真实数量）", () => {
    const tree = kb.facts.requirementsFor("iron_pickaxe");
    expect(tree?.item).toBe("iron_pickaxe");
    expect(tree?.recipes).toHaveLength(1);
    const stick = tree?.children.find((c) => c.item === "stick");
    const ingot = tree?.children.find((c) => c.item === "iron_ingot");
    expect(stick?.count).toBe(2);
    expect(ingot?.count).toBe(3);
  });

  it("count 缩放：requirementsFor('iron_pickaxe', 2) → 铁锭×6、木棍×4", () => {
    const tree = kb.facts.requirementsFor("iron_pickaxe", 2);
    expect(tree?.children.find((c) => c.item === "iron_ingot")?.count).toBe(6);
    expect(tree?.children.find((c) => c.item === "stick")?.count).toBe(4);
  });

  it("循环检测：iron_ingot ↔ iron_nugget 不死循环，循环处标记 cyclic", () => {
    const tree = kb.facts.requirementsFor("iron_ingot"); // 能返回本身即证明未死循环
    expect(tree).not.toBeNull();
    const hasCyclic = (n: MaterialTreeNode): boolean =>
      n.cyclic === true || n.children.some(hasCyclic);
    expect(hasCyclic(tree as MaterialTreeNode)).toBe(true);
  });

  it("无法解析的根节点 → null", () => {
    expect(kb.facts.requirementsFor("发电机")).toBeNull();
  });
});
