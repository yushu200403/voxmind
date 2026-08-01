/**
 * 科技树 v1（docs/07.5）：人工维护、机器校验的版本化资产（1.21.1）。
 * - item 节点 id = minecraft-data canonical item 名（CI 测试对照 gameData.exists 校验，
 *   needsItems 名称与数量来自 game-data recipesFor/smeltingFor 实测，非记忆）；
 * - capability/milestone 节点（nether_access / stronghold_located / end_access /
 *   defeat_dragon）无对应物品 id，用 requires 串链，可机读成功判据属 M7 交付（07.5.3）；
 * - 注意：末影之眼的 canonical item 名是 ender_eye（eye_of_ender 在 1.21.1 是投掷物实体）；
 * - hint 是指向 B 层语料 docId 的可选弱引用，未覆盖主题（末地/龙战）允许为空（07.5.1）；
 * - 定义顺序 ≈ 一条常见推进顺序：nextAchievable 按此顺序输出（确定性），不代表唯一玩法。
 * @doc docs/07-knowledge-base.md#75-派生层c科技树--进程图
 */
import type { TechNode } from "../contracts";

export const TECH_NODES: readonly TechNode[] = [
  // ── 木器起点 ────────────────────────────────────────
  {
    id: "crafting_table",
    kind: "item",
    requires: [],
    needsItems: [{ name: "oak_planks", count: 4 }],
    hint: "wood-start.zh",
    desc: "工作台：4 块木板合成，解锁 3×3 合成格，一切工具的起点（徒手撸树即可起步）。",
  },
  {
    id: "wooden_pickaxe",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [
      { name: "oak_planks", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "wood-start.zh",
    desc: "木镐：3 木板 + 2 木棍，可以开始挖石头（圆石）。",
  },
  {
    id: "wooden_axe",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [
      { name: "oak_planks", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "wood-start.zh",
    desc: "木斧：3 木板 + 2 木棍，加速砍树。",
  },
  {
    id: "wooden_sword",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [
      { name: "oak_planks", count: 2 },
      { name: "stick", count: 1 },
    ],
    hint: "wood-start.zh",
    desc: "木剑：2 木板 + 1 木棍，最基础的自卫武器。",
  },
  {
    id: "wooden_shovel",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [
      { name: "oak_planks", count: 1 },
      { name: "stick", count: 2 },
    ],
    hint: "wood-start.zh",
    desc: "木铲：1 木板 + 2 木棍，加速挖泥土/沙砾。",
  },

  // ── 石器时代 ────────────────────────────────────────
  {
    id: "cobblestone",
    kind: "item",
    requires: ["wooden_pickaxe"],
    hint: "stone-tools.zh",
    desc: "圆石：用木镐（或更好）挖掘石头掉落，石器与熔炉的原料。",
  },
  {
    id: "stone_pickaxe",
    kind: "item",
    requires: ["crafting_table", "cobblestone"],
    needsItems: [
      { name: "cobblestone", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "stone-tools.zh",
    desc: "石镐：3 圆石 + 2 木棍，可以开采铁矿石。",
  },
  {
    id: "stone_axe",
    kind: "item",
    requires: ["crafting_table", "cobblestone"],
    needsItems: [
      { name: "cobblestone", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "stone-tools.zh",
    desc: "石斧：3 圆石 + 2 木棍，砍树更快，也是早期应急武器。",
  },
  {
    id: "stone_sword",
    kind: "item",
    requires: ["crafting_table", "cobblestone"],
    needsItems: [
      { name: "cobblestone", count: 2 },
      { name: "stick", count: 1 },
    ],
    hint: "stone-tools.zh",
    desc: "石剑：2 圆石 + 1 木棍，比木剑更耐用、伤害更高。",
  },
  {
    id: "stone_shovel",
    kind: "item",
    requires: ["crafting_table", "cobblestone"],
    needsItems: [
      { name: "cobblestone", count: 1 },
      { name: "stick", count: 2 },
    ],
    hint: "stone-tools.zh",
    desc: "石铲：1 圆石 + 2 木棍。",
  },
  {
    id: "furnace",
    kind: "item",
    requires: ["crafting_table", "cobblestone"],
    needsItems: [{ name: "cobblestone", count: 8 }],
    hint: "furnace-fuel.zh",
    desc: "熔炉：8 圆石合成，熔炼矿物与烹饪食物的核心方块。",
  },
  {
    id: "coal",
    kind: "item",
    requires: ["wooden_pickaxe"],
    hint: "furnace-fuel.zh",
    desc: "煤炭：木镐即可开采煤矿石，主力燃料（1 个烧 8 个物品），也用来做火把。",
  },
  {
    id: "torch",
    kind: "item",
    requires: ["coal"],
    needsItems: [
      { name: "coal", count: 1 },
      { name: "stick", count: 1 },
    ],
    hint: "first-night.zh",
    desc: "火把：1 煤炭/木炭 + 1 木棍出 4 支，照亮区域阻止敌怪生成。",
  },

  // ── 铁器时代 ────────────────────────────────────────
  {
    id: "raw_iron",
    kind: "item",
    requires: ["stone_pickaxe"],
    hint: "iron-age.zh",
    desc: "粗铁：用石镐（或更好）开采铁矿石掉落，熔炼后得到铁锭。",
  },
  {
    id: "iron_ingot",
    kind: "item",
    requires: ["furnace", "raw_iron"],
    needsItems: [{ name: "raw_iron", count: 1 }],
    hint: "iron-age.zh",
    desc: "铁锭：熔炉中熔炼粗铁获得，铁器时代的通用材料。",
  },
  {
    id: "iron_pickaxe",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [
      { name: "iron_ingot", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "iron-age.zh",
    desc: "铁镐：3 铁锭 + 2 木棍，可以开采钻石、金矿与红石。",
  },
  {
    id: "iron_sword",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [
      { name: "iron_ingot", count: 2 },
      { name: "stick", count: 1 },
    ],
    hint: "iron-age.zh",
    desc: "铁剑：2 铁锭 + 1 木棍，中期主力武器。",
  },
  {
    id: "iron_helmet",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [{ name: "iron_ingot", count: 5 }],
    hint: "iron-age.zh",
    desc: "铁头盔：5 铁锭。",
  },
  {
    id: "iron_chestplate",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [{ name: "iron_ingot", count: 8 }],
    hint: "iron-age.zh",
    desc: "铁胸甲：8 铁锭，护甲值最高的部位。",
  },
  {
    id: "iron_leggings",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [{ name: "iron_ingot", count: 7 }],
    hint: "iron-age.zh",
    desc: "铁护腿：7 铁锭。",
  },
  {
    id: "iron_boots",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [{ name: "iron_ingot", count: 4 }],
    hint: "iron-age.zh",
    desc: "铁靴子：4 铁锭。",
  },
  {
    id: "bucket",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [{ name: "iron_ingot", count: 3 }],
    hint: "mining-diamonds.zh",
    desc: "铁桶：3 铁锭，装水防岩浆、制取黑曜石的必备道具。",
  },
  {
    id: "flint_and_steel",
    kind: "item",
    requires: ["iron_ingot"],
    needsItems: [
      { name: "iron_ingot", count: 1 },
      { name: "flint", count: 1 },
    ],
    hint: "nether-portal.zh",
    desc: "打火石：1 铁锭 + 1 燧石（挖沙砾获得），点燃下界传送门。",
  },
  {
    id: "shield",
    kind: "item",
    requires: ["crafting_table", "iron_ingot"],
    needsItems: [
      { name: "oak_planks", count: 6 },
      { name: "iron_ingot", count: 1 },
    ],
    hint: "hostile-mobs.zh",
    desc: "盾牌：6 木板 + 1 铁锭，格挡箭矢与近战攻击。",
  },
  {
    id: "chest",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [{ name: "oak_planks", count: 8 }],
    hint: "death-recovery.zh",
    desc: "箱子：8 木板，贵重物资入箱保存，降低死亡损失。",
  },

  // ── 生存支线：床 / 食物 ─────────────────────────────
  {
    id: "white_wool",
    kind: "item",
    requires: [],
    hint: "bed-respawn.zh",
    desc: "白色羊毛：可通过绵羊、线合成或探索获得；科技图不指定唯一来源。",
  },
  {
    id: "white_bed",
    kind: "item",
    requires: ["crafting_table", "white_wool"],
    needsItems: [
      { name: "white_wool", count: 3 },
      { name: "oak_planks", count: 3 },
    ],
    hint: "bed-respawn.zh",
    desc: "床：3 同色羊毛 + 3 木板，跳过夜晚并设置重生点。",
  },
  {
    id: "cooked_beef",
    kind: "item",
    requires: ["furnace"],
    needsItems: [{ name: "beef", count: 1 }],
    hint: "food-basics.zh",
    desc: "牛排：熔炉烤生牛肉，回复 8 点饥饿值的优质食物。",
  },
  {
    id: "bread",
    kind: "item",
    requires: ["crafting_table"],
    needsItems: [{ name: "wheat", count: 3 }],
    hint: "food-basics.zh",
    desc: "面包：3 小麦合成，稳定可再生的食物来源。",
  },

  // ── 钻石与黑曜石 ────────────────────────────────────
  {
    id: "diamond",
    kind: "item",
    requires: ["iron_pickaxe"],
    gatedBy: ["deepslate_layer"],
    hint: "mining-diamonds.zh",
    desc: "钻石：深层（Y=-59 附近最佳）用铁镐开采钻石矿获得。",
  },
  {
    id: "diamond_pickaxe",
    kind: "item",
    requires: ["crafting_table", "diamond"],
    needsItems: [
      { name: "diamond", count: 3 },
      { name: "stick", count: 2 },
    ],
    hint: "mining-diamonds.zh",
    desc: "钻石镐：3 钻石 + 2 木棍，唯一能开采黑曜石的镐（下界合金前）。",
  },
  {
    id: "diamond_sword",
    kind: "item",
    requires: ["crafting_table", "diamond"],
    needsItems: [
      { name: "diamond", count: 2 },
      { name: "stick", count: 1 },
    ],
    hint: "mining-diamonds.zh",
    desc: "钻石剑：2 钻石 + 1 木棍，后期主力武器。",
  },
  {
    id: "obsidian",
    kind: "item",
    requires: ["diamond_pickaxe", "bucket"],
    hint: "nether-portal.zh",
    desc: "黑曜石：水浇岩浆源生成，需钻石镐开采；传送门框架材料。",
  },

  // ── 下界与末地主干 ──────────────────────────────────
  {
    id: "nether_access",
    kind: "capability",
    requires: ["obsidian", "flint_and_steel"],
    needsItems: [{ name: "obsidian", count: 10 }],
    gatedBy: ["nether_portal"],
    hint: "nether-portal.zh",
    desc: "进入下界：至少 10 块黑曜石搭传送门框架（省四角），打火石点燃。",
  },
  {
    id: "blaze_rod",
    kind: "item",
    requires: ["nether_access", "iron_sword"],
    gatedBy: ["nether_fortress"],
    hint: "nether-portal.zh",
    desc: "烈焰棒：下界要塞击杀烈焰人掉落，酿造与末影之眼的必需材料。",
  },
  {
    id: "blaze_powder",
    kind: "item",
    requires: ["blaze_rod"],
    needsItems: [{ name: "blaze_rod", count: 1 }],
    desc: "烈焰粉：1 烈焰棒磨成 2 份烈焰粉。",
  },
  {
    id: "ender_pearl",
    kind: "item",
    requires: ["iron_sword"],
    desc: "末影珍珠：击杀末影人概率掉落（主世界夜晚/下界诡异森林均有分布）。",
  },
  {
    id: "ender_eye",
    kind: "item",
    requires: ["ender_pearl", "blaze_powder"],
    needsItems: [
      { name: "ender_pearl", count: 1 },
      { name: "blaze_powder", count: 1 },
    ],
    desc: "末影之眼：1 末影珍珠 + 1 烈焰粉合成，用于定位并激活末地传送门。",
  },
  {
    id: "stronghold_located",
    kind: "capability",
    requires: ["ender_eye"],
    needsItems: [{ name: "ender_eye", count: 12 }],
    gatedBy: ["stronghold"],
    desc: "定位要塞：抛掷末影之眼指向要塞方向，跟随其飞行方向寻找（备足约 12 只眼）。",
  },
  {
    id: "end_access",
    kind: "capability",
    requires: ["stronghold_located"],
    needsItems: [{ name: "ender_eye", count: 12 }],
    gatedBy: ["end_portal"],
    desc: "进入末地：在要塞传送门房间用末影之眼补满 12 个门框并激活传送门。",
  },
  {
    id: "defeat_dragon",
    kind: "milestone",
    requires: ["end_access", "diamond_sword"],
    gatedBy: ["the_end"],
    desc: "击杀末影龙：先摧毁黑曜石柱顶端的末影水晶，再集火末影龙（通关里程碑）。",
  },
];
