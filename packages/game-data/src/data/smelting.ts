/**
 * 策展熔炼表（minecraft-data 3.111.0 @ 1.21.1 实测不含 smelting 数据，见 docs/07.3 缺口）。
 * 依据：Minecraft Wiki「熔炼」页 1.21 原版配方通识；名称全部为 minecraft-data 1.21.1
 * 的 canonical item 名（测试对照 itemsByName 校验，防止拼写幻觉）。
 * 顺序即优先级：smeltingFor 按 output 查询时返回第一条命中（如 iron_ingot 优先 raw_iron）。
 */
export interface CuratedSmelt {
  input: string;
  output: string;
  /** 依据/备注（Wiki 通识来源），不进入对外契约。 */
  note?: string;
}

export const SMELTING: readonly CuratedSmelt[] = [
  // —— 矿物 → 锭/宝石（首选粗矿：挖矿产物即粗矿，矿石方块需精准采集才入包）——
  { input: "raw_iron", output: "iron_ingot", note: "Wiki 熔炼：粗铁→铁锭（1.17+ 主路径）" },
  { input: "raw_gold", output: "gold_ingot", note: "Wiki 熔炼：粗金→金锭" },
  { input: "raw_copper", output: "copper_ingot", note: "Wiki 熔炼：粗铜→铜锭" },
  { input: "iron_ore", output: "iron_ingot", note: "Wiki 熔炼：铁矿石→铁锭（精准采集矿石时）" },
  { input: "deepslate_iron_ore", output: "iron_ingot", note: "Wiki 熔炼：深层铁矿石→铁锭" },
  { input: "gold_ore", output: "gold_ingot", note: "Wiki 熔炼：金矿石→金锭" },
  { input: "deepslate_gold_ore", output: "gold_ingot", note: "Wiki 熔炼：深层金矿石→金锭" },
  { input: "copper_ore", output: "copper_ingot", note: "Wiki 熔炼：铜矿石→铜锭" },
  { input: "deepslate_copper_ore", output: "copper_ingot", note: "Wiki 熔炼：深层铜矿石→铜锭" },
  { input: "nether_gold_ore", output: "gold_ingot", note: "Wiki 熔炼：下界金矿石→金锭" },
  { input: "nether_quartz_ore", output: "quartz", note: "Wiki 熔炼：下界石英矿石→下界石英" },
  { input: "ancient_debris", output: "netherite_scrap", note: "Wiki 熔炼：远古残骸→下界合金碎片" },

  // —— 建材/杂项 ——
  { input: "sand", output: "glass", note: "Wiki 熔炼：沙子→玻璃" },
  { input: "red_sand", output: "glass", note: "Wiki 熔炼：红沙→玻璃" },
  { input: "cobblestone", output: "stone", note: "Wiki 熔炼：圆石→石头" },
  { input: "stone", output: "smooth_stone", note: "Wiki 熔炼：石头→平滑石头" },
  { input: "cobbled_deepslate", output: "deepslate", note: "Wiki 熔炼：深板岩圆石→深板岩" },
  { input: "stone_bricks", output: "cracked_stone_bricks", note: "Wiki 熔炼：石砖→裂纹石砖" },
  { input: "clay_ball", output: "brick", note: "Wiki 熔炼：黏土球→红砖" },
  { input: "clay", output: "terracotta", note: "Wiki 熔炼：黏土块→陶瓦" },
  { input: "netherrack", output: "nether_brick", note: "Wiki 熔炼：下界岩→下界砖（单个物品）" },
  { input: "cactus", output: "green_dye", note: "Wiki 熔炼：仙人掌→绿色染料" },
  { input: "wet_sponge", output: "sponge", note: "Wiki 熔炼：湿海绵→海绵" },
  { input: "chorus_fruit", output: "popped_chorus_fruit", note: "Wiki 熔炼：紫颂果→爆裂紫颂果" },

  // —— 生食 → 熟食（营火/烟熏炉亦可，此处按熔炉通用配方收录）——
  { input: "beef", output: "cooked_beef", note: "Wiki 熔炼：生牛肉→牛排" },
  { input: "porkchop", output: "cooked_porkchop", note: "Wiki 熔炼：生猪排→熟猪排" },
  { input: "chicken", output: "cooked_chicken", note: "Wiki 熔炼：生鸡肉→熟鸡肉" },
  { input: "mutton", output: "cooked_mutton", note: "Wiki 熔炼：生羊肉→熟羊肉" },
  { input: "rabbit", output: "cooked_rabbit", note: "Wiki 熔炼：生兔肉→熟兔肉" },
  { input: "cod", output: "cooked_cod", note: "Wiki 熔炼：鳕鱼→熟鳕鱼" },
  { input: "salmon", output: "cooked_salmon", note: "Wiki 熔炼：鲑鱼→熟鲑鱼" },
  { input: "potato", output: "baked_potato", note: "Wiki 熔炼：马铃薯→烤马铃薯" },
  { input: "kelp", output: "dried_kelp", note: "Wiki 熔炼：海带→干海带" },

  // —— 原木 → 木炭（oak 放最前：按 output 查 charcoal 时作为代表配方返回）——
  { input: "oak_log", output: "charcoal", note: "Wiki 熔炼：橡木原木→木炭" },
  { input: "spruce_log", output: "charcoal", note: "Wiki 熔炼：云杉原木→木炭" },
  { input: "birch_log", output: "charcoal", note: "Wiki 熔炼：白桦原木→木炭" },
  { input: "jungle_log", output: "charcoal", note: "Wiki 熔炼：丛林原木→木炭" },
  { input: "acacia_log", output: "charcoal", note: "Wiki 熔炼：金合欢原木→木炭" },
  { input: "dark_oak_log", output: "charcoal", note: "Wiki 熔炼：深色橡木原木→木炭" },
  { input: "mangrove_log", output: "charcoal", note: "Wiki 熔炼：红树原木→木炭" },
  { input: "cherry_log", output: "charcoal", note: "Wiki 熔炼：樱花原木→木炭" },
] as const;
