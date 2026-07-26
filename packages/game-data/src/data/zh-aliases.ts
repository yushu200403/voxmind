/**
 * 中文别名 → canonical 表。
 * 组成：标准译名反查（zh-names 单一事实来源，避免两表手工重复导致漂移）
 *       + 显式策展的俗称/简称/口语别名（EXTRA_ZH_ALIASES，可覆盖反查结果）。
 * 别名可携带 kind 覆盖（如「鸡」指实体而非物品「生鸡肉」）。
 * 只做精确匹配，禁止模糊猜测（docs/07.6 反幻觉：解析失败返回 null）。
 */
import type { CanonicalRef } from "../contracts";
import { ZH_NAMES } from "./zh-names";

export type AliasTarget = string | { name: string; kind: CanonicalRef["kind"] };

/** 俗称/简称/口语别名（显式策展；同名时覆盖标准译名反查）。 */
export const EXTRA_ZH_ALIASES: Readonly<Record<string, AliasTarget>> = {
  // —— 方块/材料俗称 ——
  鹅卵石: "cobblestone",
  煤: "coal",
  铁: "iron_ingot",
  金: "gold_ingot",
  铜: "copper_ingot",
  红石: "redstone",
  萤石: "glowstone", // 常见写法「萤」，官方译名为「荧石」
  地狱岩: "netherrack", // 旧译/俗称（官方：下界岩）
  地狱疣: "nether_wart", // 旧译/俗称（官方：下界疣）
  地狱砖: "nether_brick",
  古代残骸: "ancient_debris", // 俗称（官方：远古残骸）
  下界合金: "netherite_ingot",
  砾石: "gravel", // 俗称（官方：沙砾）
  棍子: "stick",
  橡木: "oak_log",
  橡木板: "oak_planks",
  木头: "oak_log", // 口语泛称，落到最常见的橡木原木
  石砖块: "stone_bricks",

  // —— 矿石简称 ——
  煤矿: "coal_ore",
  铁矿: "iron_ore",
  金矿: "gold_ore",
  铜矿: "copper_ore",
  钻石矿: "diamond_ore",
  红石矿: "redstone_ore",
  青金石矿: "lapis_ore",
  绿宝石矿: "emerald_ore",
  石英矿: "nether_quartz_ore",

  // —— 工具/装备简称 ——
  钻镐: "diamond_pickaxe",
  木铲: "wooden_shovel", // 「铲」为常见叫法（官方：锹）
  石铲: "stone_shovel",
  铁铲: "iron_shovel",
  钻石铲: "diamond_shovel",
  附魔桌: "enchanting_table",
  经验瓶: "experience_bottle",
  合成台: "crafting_table",
  炉子: "furnace",
  火炬: "torch",
  床: "white_bed", // 口语泛称，落到默认白色床
  灯塔: "beacon", // 俗称（官方：信标）
  织机: "loom",
  岩浆桶: "lava_bucket",

  // —— 生物俗称 ——
  小黑: "enderman",
  小白: "skeleton",
  爬行者: "creeper", // 台译/常见叫法
  丧尸: "zombie",
  僵尸猪人: "zombified_piglin", // 1.16 前旧称
  猪人: "zombified_piglin",
  凋零: "wither", // 常见写法（官方：凋灵）
  凋零骷髅: "wither_skeleton",
  黑龙: "ender_dragon",
  铁巨人: "iron_golem",
  末影龙蛋: "dragon_egg",
  羊: "sheep",
  鸡: { name: "chicken", kind: "entity" }, // 区别于物品「生鸡肉」
  兔子: { name: "rabbit", kind: "entity" }, // 区别于物品「生兔肉」
  狗: "wolf", // 口语

  // —— 食物/杂项俗称 ——
  神苹果: "enchanted_golden_apple",
  附魔苹果: "enchanted_golden_apple",
  土豆: "potato", // 口语（官方：马铃薯）
  烤土豆: "baked_potato",
  熟牛肉: "cooked_beef", // 口语（官方：牛排）
  末影眼: "ender_eye",
  珍珠: "ender_pearl",
  火焰棒: "blaze_rod", // 常见叫法（官方：烈焰棒）
  火焰粉: "blaze_powder",
};

function buildZhAliases(): ReadonlyMap<string, AliasTarget> {
  const merged = new Map<string, AliasTarget>();
  for (const [canonical, zh] of Object.entries(ZH_NAMES)) {
    merged.set(zh, canonical);
  }
  for (const [alias, target] of Object.entries(EXTRA_ZH_ALIASES)) {
    merged.set(alias, target);
  }
  return merged;
}

/** 完整中文别名表（标准译名 + 俗称，运行时只读）。 */
export const ZH_ALIASES: ReadonlyMap<string, AliasTarget> = buildZhAliases();
