/**
 * 策展燃料表（minecraft-data 3.111.0 @ 1.21.1 实测不含 fuel 数据，见 docs/07.3 缺口）。
 * 依据：Minecraft Wiki「熔炼#燃料」1.21 数值通识（1 个物品烧 200 tick；煤 1600 = 8 个物品）。
 * 注意：绯红/诡异（crimson/warped）系木制品不可作燃料（下界菌类不燃烧），故不收录。
 * 名称为 minecraft-data 1.21.1 canonical item 名，测试对照 itemsByName 校验。
 */
import type { FuelFact } from "../contracts";

export const FUELS: readonly FuelFact[] = [
  // —— 高价值燃料 ——
  { name: "lava_bucket", burnTicks: 20000 }, // Wiki：熔岩桶 20000 tick（100 个物品）
  { name: "coal_block", burnTicks: 16000 }, // Wiki：煤炭块 16000 tick（80 个物品）
  { name: "dried_kelp_block", burnTicks: 4000 }, // Wiki：干海带块 4000 tick（20 个物品）
  { name: "blaze_rod", burnTicks: 2400 }, // Wiki：烈焰棒 2400 tick（12 个物品）
  { name: "coal", burnTicks: 1600 }, // Wiki：煤炭 1600 tick（8 个物品）
  { name: "charcoal", burnTicks: 1600 }, // Wiki：木炭 1600 tick（8 个物品）

  // —— 木板（均 300 tick = 1.5 个物品）——
  { name: "oak_planks", burnTicks: 300 },
  { name: "spruce_planks", burnTicks: 300 },
  { name: "birch_planks", burnTicks: 300 },
  { name: "jungle_planks", burnTicks: 300 },
  { name: "acacia_planks", burnTicks: 300 },
  { name: "dark_oak_planks", burnTicks: 300 },
  { name: "mangrove_planks", burnTicks: 300 },
  { name: "cherry_planks", burnTicks: 300 },
  { name: "bamboo_planks", burnTicks: 300 },

  // —— 原木（均 300 tick）——
  { name: "oak_log", burnTicks: 300 },
  { name: "spruce_log", burnTicks: 300 },
  { name: "birch_log", burnTicks: 300 },
  { name: "jungle_log", burnTicks: 300 },
  { name: "acacia_log", burnTicks: 300 },
  { name: "dark_oak_log", burnTicks: 300 },
  { name: "mangrove_log", burnTicks: 300 },
  { name: "cherry_log", burnTicks: 300 },

  // —— 木制方块/工作站（Wiki：木制实用方块多为 300 tick）——
  { name: "crafting_table", burnTicks: 300 },
  { name: "chest", burnTicks: 300 },
  { name: "barrel", burnTicks: 300 },
  { name: "bookshelf", burnTicks: 300 },
  { name: "ladder", burnTicks: 300 },

  // —— 木制工具（Wiki：均 200 tick）——
  { name: "wooden_pickaxe", burnTicks: 200 },
  { name: "wooden_axe", burnTicks: 200 },
  { name: "wooden_shovel", burnTicks: 200 },
  { name: "wooden_sword", burnTicks: 200 },
  { name: "wooden_hoe", burnTicks: 200 },

  // —— 小件 ——
  { name: "stick", burnTicks: 100 }, // Wiki：木棍 100 tick（0.5 个物品）
  { name: "bamboo", burnTicks: 50 }, // Wiki：竹子 50 tick（0.25 个物品）
] as const;
