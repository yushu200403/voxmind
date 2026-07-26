/**
 * 策展实体补充事实。
 * 背景（实测）：minecraft-data 3.111.0 @ 1.21.1 实体数据无 hp 字段；type 也不含 neutral
 * （末影人/僵尸猪灵等被标为 hostile）。此处按 Minecraft Wiki 1.21 通识补充：
 * - NEUTRAL_ENTITIES：Wiki 分类为「中立生物」的常见项（保守收录：蜘蛛在明亮处中立但
 *   夜间主动攻击，对 bot 战斗决策按敌对处理更安全，故不列入）。
 * - ENTITY_HP：常见生物基础生命值（Wiki 各生物页；仅收录数值固定、无歧义的，
 *   史莱姆/岩浆怪随体型变化故不收录；狼取野生 8 点）。
 */
export const NEUTRAL_ENTITIES: ReadonlySet<string> = new Set([
  "enderman",
  "zombified_piglin",
  "piglin",
  "wolf",
  "bee",
  "iron_golem",
  "llama",
  "trader_llama",
  "panda",
  "polar_bear",
  "goat",
  "dolphin",
]);

export const ENTITY_HP: Readonly<Record<string, number>> = {
  // 敌对（Wiki 各生物页，1.21）
  zombie: 20,
  husk: 20,
  drowned: 20,
  skeleton: 20,
  stray: 20,
  creeper: 20,
  spider: 16,
  cave_spider: 12,
  enderman: 40,
  witch: 26,
  blaze: 20,
  ghast: 10,
  wither_skeleton: 20,
  zombified_piglin: 20,
  piglin: 16,
  hoglin: 40,
  guardian: 30,
  elder_guardian: 80,
  shulker: 30,
  phantom: 20,
  silverfish: 8,
  endermite: 8,
  pillager: 24,
  vindicator: 24,
  evoker: 24,
  ravager: 100,
  warden: 500,
  ender_dragon: 200,
  wither: 300,
  // 友好/中立
  villager: 20,
  iron_golem: 100,
  cow: 10,
  pig: 10,
  sheep: 8,
  chicken: 4,
  wolf: 8,
  bee: 10,
  cat: 10,
  fox: 10,
  dolphin: 10,
};
