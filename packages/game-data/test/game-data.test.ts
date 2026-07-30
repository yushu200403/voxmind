/**
 * @voxmind/game-data 验收测试。
 * 断言值全部来自对 minecraft-data 3.111.0 @ 1.21.1 的 node 实测（非记忆），
 * 见 src/mcd.ts 头部实测记录。策展表（熔炼/燃料/译名/别名）另做真值对照校验，
 * 防止手写 canonical 名拼写幻觉（docs/07.3 A 层真值要求）。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createGameData, type IGameData } from "@voxmind/game-data";
import { loadMcd } from "../src/mcd";
import { SMELTING } from "../src/data/smelting";
import { FUELS } from "../src/data/fuels";
import { ZH_NAMES } from "../src/data/zh-names";
import { ZH_ALIASES, EXTRA_ZH_ALIASES } from "../src/data/zh-aliases";

let g: IGameData;
beforeAll(() => {
  g = createGameData();
});

describe("构造与版本", () => {
  it("createGameData() 可构造且 mcVersion() 为锁定的 1.21.1", () => {
    expect(g.mcVersion()).toBe("1.21.1");
  });

  it("allItemNames() 覆盖 1.21.1 物品全集（>1000）且无重复", () => {
    const names = g.allItemNames();
    expect(names.length).toBeGreaterThan(1000);
    expect(names).toContain("iron_pickaxe");
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("exists / canonicalize（反幻觉闸数据底座）", () => {
  it("exists：不存在的词返回 false，存在的返回 true", () => {
    expect(g.exists("generator")).toBe(false);
    expect(g.exists("iron_pickaxe")).toBe(true);
    expect(g.exists("")).toBe(false);
  });

  it("中文标准译名解析：铁镐 → item iron_pickaxe", () => {
    expect(g.canonicalize("铁镐")).toEqual({ kind: "item", name: "iron_pickaxe" });
  });

  it("displayName 忽略大小写解析：Iron Pickaxe / IRON_PICKAXE", () => {
    expect(g.canonicalize("Iron Pickaxe")).toEqual({ kind: "item", name: "iron_pickaxe" });
    expect(g.canonicalize("IRON_PICKAXE")).toEqual({ kind: "item", name: "iron_pickaxe" });
  });

  it("完全未知词返回 null，不做模糊猜测", () => {
    expect(g.canonicalize("发电机")).toBeNull();
    expect(g.canonicalize("xyzzy_frobnicate")).toBeNull();
    expect(g.canonicalize("   ")).toBeNull();
  });

  it("别名可携带 kind 覆盖：「鸡」是实体而非物品生鸡肉", () => {
    expect(g.canonicalize("鸡")).toEqual({ kind: "entity", name: "chicken" });
    expect(g.canonicalize("工作台")).toEqual({ kind: "item", name: "crafting_table" });
  });
});

describe("recipesFor（对照 minecraft-data 实测原始结构）", () => {
  it("iron_pickaxe：iron_ingot×3 + stick×2，需要工作台", () => {
    const recipes = g.recipesFor("iron_pickaxe");
    expect(recipes).toHaveLength(1);
    const r = recipes[0];
    expect(r?.result).toEqual({ name: "iron_pickaxe", count: 1 });
    expect(r?.requiresTable).toBe(true);
    const sorted = [...(r?.ingredients ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    expect(sorted).toEqual([
      { name: "iron_ingot", count: 3 },
      { name: "stick", count: 2 },
    ]);
  });

  it("torch：coal/charcoal 两条配方，各 +stick×1，产 4 个，免工作台", () => {
    const recipes = g.recipesFor("torch");
    expect(recipes).toHaveLength(2);
    const coals = recipes.map((r) => r.ingredients.find((i) => i.name !== "stick")?.name).sort();
    expect(coals).toEqual(["charcoal", "coal"]);
    for (const r of recipes) {
      expect(r.result).toEqual({ name: "torch", count: 4 });
      expect(r.requiresTable).toBe(false);
      expect(r.ingredients.find((i) => i.name === "stick")).toEqual({ name: "stick", count: 1 });
    }
  });

  it("crafting_table：每种木板×4，2x2 随身可合成（免工作台）", () => {
    const recipes = g.recipesFor("crafting_table");
    expect(recipes.length).toBeGreaterThanOrEqual(11); // 1.21.1 实测 11 种木板变体
    for (const r of recipes) {
      expect(r.result).toEqual({ name: "crafting_table", count: 1 });
      expect(r.requiresTable).toBe(false);
      expect(r.ingredients).toHaveLength(1);
      expect(r.ingredients[0]?.count).toBe(4);
      expect(r.ingredients[0]?.name).toMatch(/_planks$/);
    }
  });

  it("furnace：cobblestone×8 变体存在，需要工作台", () => {
    const recipes = g.recipesFor("furnace");
    expect(recipes.length).toBeGreaterThanOrEqual(3); // 实测 cobblestone/blackstone/cobbled_deepslate
    const cobble = recipes.find((r) => r.ingredients[0]?.name === "cobblestone");
    expect(cobble).toBeDefined();
    expect(cobble?.ingredients).toEqual([{ name: "cobblestone", count: 8 }]);
    expect(cobble?.requiresTable).toBe(true);
    expect(cobble?.result).toEqual({ name: "furnace", count: 1 });
  });

  it("未知物品返回空数组", () => {
    expect(g.recipesFor("发电机")).toEqual([]);
  });
});

describe("smeltingFor（契约语义：入参是产物，按 output 优先匹配）", () => {
  it("iron_ingot（产物）→ 粗铁冶炼配方", () => {
    expect(g.smeltingFor("iron_ingot")).toEqual({ input: "raw_iron", output: "iron_ingot" });
  });

  it("raw_iron（原料回退）→ iron_ingot 链路可查", () => {
    expect(g.smeltingFor("raw_iron")).toEqual({ input: "raw_iron", output: "iron_ingot" });
  });

  it("stone 既是产物又是原料时，产物匹配优先（契约语义）", () => {
    expect(g.smeltingFor("stone")).toEqual({ input: "cobblestone", output: "stone" });
    expect(g.smeltingFor("cobblestone")).toEqual({ input: "cobblestone", output: "stone" });
  });

  it("charcoal → 原木冶炼；不可熔炼物返回 null", () => {
    expect(g.smeltingFor("charcoal")).toEqual({ input: "oak_log", output: "charcoal" });
    expect(g.smeltingFor("diamond")).toBeNull();
    expect(g.smeltingFor("发电机")).toBeNull();
  });
});

describe("fuels / food", () => {
  it("fuels() 非空且关键燃料数值正确（Wiki 1.21 通识）", () => {
    const fuels = g.fuels();
    expect(fuels.length).toBeGreaterThan(0);
    const byName = new Map(fuels.map((f) => [f.name, f.burnTicks]));
    expect(byName.get("coal")).toBe(1600);
    expect(byName.get("lava_bucket")).toBe(20000);
    expect(byName.get("stick")).toBe(100);
    for (const f of fuels) expect(f.burnTicks).toBeGreaterThan(0);
  });

  it("food('cooked_beef') 有数值；中文别名可查；非食物返回 null", () => {
    const beef = g.food("cooked_beef");
    expect(beef?.foodPoints).toBe(8);
    expect(beef?.saturation).toBeCloseTo(12.8);
    expect(g.food("牛排")).toEqual(beef);
    expect(g.food("iron_pickaxe")).toBeNull();
  });
});

describe("biome", () => {
  it("biome('plains') 返回 1.21.1 生态域事实；显示名可查；未知返回 null", () => {
    const plains = g.biome("plains");
    expect(plains).toMatchObject({
      name: "plains",
      displayName: "Plains",
      category: "plains",
      dimension: "overworld",
      hasPrecipitation: true,
    });
    expect(g.biome("Plains")).toEqual(plains);
    expect(g.biome("minecraft:plains")).toEqual(plains);
    expect(g.biome("不存在的生态域")).toBeNull();
  });
});

describe("block / entity / item", () => {
  it("block('iron_ore')：需石镐及以上采集，掉落 raw_iron", () => {
    const b = g.block("iron_ore");
    expect(b).not.toBeNull();
    expect(b?.diggable).toBe(true);
    expect(b?.harvestTools?.length).toBeGreaterThan(0);
    expect(b?.harvestTools).toContain("stone_pickaxe");
    expect(b?.harvestTools).not.toContain("wooden_pickaxe");
    expect(b?.drops).toContain("raw_iron");
  });

  it("item('铁镐') 中文入参可查，含耐久", () => {
    const i = g.item("铁镐");
    expect(i?.name).toBe("iron_pickaxe");
    expect(i?.stackSize).toBe(1);
    expect(i?.maxDurability).toBe(250);
  });

  it("entity 分类：zombie/creeper 敌对、enderman 中立、villager 友好、末影龙敌对", () => {
    const zombie = g.entity("zombie");
    expect(zombie?.kind).toBe("hostile");
    expect(zombie?.hp).toBe(20);
    expect(g.entity("creeper")?.kind).toBe("hostile");
    expect(g.entity("enderman")?.kind).toBe("neutral");
    expect(g.entity("villager")?.kind).toBe("passive");
    expect(g.entity("ender_dragon")?.kind).toBe("hostile");
    expect(g.entity("僵尸")?.name).toBe("zombie"); // 中文入参
  });
});

describe("zhName 与策展表规模", () => {
  it("zhName('iron_pickaxe') 回中文；中文入参可回环；未知返回 null 不编造", () => {
    expect(g.zhName("iron_pickaxe")).toBe("铁镐");
    expect(g.zhName("火把")).toBe("火把");
    expect(g.zhName("generator")).toBeNull();
  });

  it("译名表 ≥120 条且值全表唯一（保证回译无歧义）", () => {
    const entries = Object.entries(ZH_NAMES);
    expect(entries.length).toBeGreaterThanOrEqual(120);
    const values = entries.map(([, v]) => v);
    expect(new Set(values).size).toBe(values.length);
  });

  it("别名表 ≥120 条且每条都能被 canonicalize 解析", () => {
    expect(ZH_ALIASES.size).toBeGreaterThanOrEqual(120);
    for (const alias of ZH_ALIASES.keys()) {
      expect(g.canonicalize(alias), `alias 未解析: ${alias}`).not.toBeNull();
    }
  });
});

describe("策展数据真值对照（防拼写幻觉，docs/07.3）", () => {
  it("熔炼表/燃料表所有名称均为 1.21.1 canonical item 名", () => {
    const mcd = loadMcd();
    for (const s of SMELTING) {
      expect(mcd.itemsByName[s.input], `smelt input: ${s.input}`).toBeDefined();
      expect(mcd.itemsByName[s.output], `smelt output: ${s.output}`).toBeDefined();
    }
    for (const f of FUELS) {
      expect(mcd.itemsByName[f.name], `fuel: ${f.name}`).toBeDefined();
    }
  });

  it("译名表键与显式别名目标均存在于 item/block/entity 真值", () => {
    const mcd = loadMcd();
    const known = (n: string): boolean =>
      mcd.itemsByName[n] !== undefined ||
      mcd.blocksByName[n] !== undefined ||
      mcd.entitiesByName[n] !== undefined;
    for (const key of Object.keys(ZH_NAMES)) {
      expect(known(key), `zh-name key: ${key}`).toBe(true);
    }
    for (const [alias, target] of Object.entries(EXTRA_ZH_ALIASES)) {
      const name = typeof target === "string" ? target : target.name;
      expect(known(name), `alias ${alias} -> ${name}`).toBe(true);
    }
  });
});
