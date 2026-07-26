/**
 * F-08 版本数据（离线可跑，不需要服务器）：createGameData() 加载 minecraft-data
 * 1.21.1，核验 20 个核心物品/方块 + 关键配方（iron_pickaxe/furnace/white_bed/
 * ender_eye…）+ 策展熔炼/燃料/食物表。全部名单经本机实测（见包 README 记录）。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { createGameData } from "@voxmind/game-data";
import type { ProbeDef } from "../probe";

/** 20 个核心物品/方块（通关主干沿线：木→石→铁→钻→下界→末地）。 */
const CORE_NAMES = [
  "crafting_table",
  "furnace",
  "chest",
  "torch",
  "stick",
  "oak_planks",
  "oak_log",
  "cobblestone",
  "iron_ingot",
  "iron_pickaxe",
  "diamond",
  "diamond_sword",
  "ender_pearl",
  "ender_eye",
  "blaze_rod",
  "obsidian",
  "flint_and_steel",
  "white_bed",
  "water_bucket",
  "bread",
] as const;

/** 必须有可解析配方的关键物品（含床与末影之眼）。 */
const RECIPE_NAMES = ["iron_pickaxe", "furnace", "white_bed", "ender_eye", "crafting_table", "torch"] as const;

export const probeF08: ProbeDef = {
  id: "F-08",
  title: "minecraft-data 1.21.1 版本数据核验（离线）",
  requiresServer: false,
  run() {
    const gd = createGameData(); // 加载失败会 throw → 运行器归一化为 FAIL
    const missing: string[] = [];
    for (const name of CORE_NAMES) {
      if (!gd.exists(name) || (gd.item(name) === null && gd.block(name) === null)) {
        missing.push(name);
      }
    }
    const recipesMissing: string[] = [];
    const recipeCounts: Record<string, number> = {};
    for (const name of RECIPE_NAMES) {
      const n = gd.recipesFor(name).length;
      recipeCounts[name] = n;
      if (n === 0) recipesMissing.push(name);
    }
    const smeltIron = gd.smeltingFor("iron_ingot");
    const fuels = gd.fuels().length;
    const bread = gd.food("bread");
    const versionOk = gd.mcVersion() === "1.21.1";

    const pass =
      versionOk &&
      missing.length === 0 &&
      recipesMissing.length === 0 &&
      smeltIron !== null &&
      fuels > 0 &&
      bread !== null;

    return Promise.resolve({
      status: pass ? ("PASS" as const) : ("FAIL" as const),
      evidence: {
        mcVersion: gd.mcVersion(),
        coreNamesChecked: CORE_NAMES.length,
        missing,
        recipeCounts,
        recipesMissing,
        smeltingIronIngot: smeltIron,
        fuelCount: fuels,
        foodBread: bread,
        note: "与目标服的行为一致性（掉落/配方差异）仍需连服后对照核验（0.4 F-08 完整标准）",
      },
    });
  },
};
