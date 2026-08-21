/**
 * M1 内置技能集（docs/05 · 5.5 标 [核心] 的 M1 子集）。
 * 共同要求：真实前置校验（hasItems/kb.getRecipe——接地闸）、响应 signal（长循环每步检查）、
 * 执行后核验（重读背包/方块状态）、失败结构化（FailureReason）；技能内不调用 LLM、不改目标栈。
 *
 * 中断语义：技能检测到 ctx.signal.aborted 时直接返回 { status:'aborted', abortReason:'cancelled' }，
 * 引擎会按实际中止来源（preempted/cancelled/timeout）归一化。
 */
import { z } from "zod";
import { dist, err, fmtVec, ok } from "@voxmind/core";
import type { ActFailure, FailureReason, ItemReq, Vec3 } from "@voxmind/core";
import type { RecipeFact } from "@voxmind/game-data";
import type { EquipDest, NavGoal } from "@voxmind/mc-adapter";
import type { ISkill, ISkillRegistry, Precheck, SkillContext, SkillResult } from "./contracts";
import { toRegistrable } from "./engine";

// ── 名单常量（canonical 名）──────────────────────────────
/** 原木类方块（gather.wood 的目标）。 */
export const LOG_NAMES = [
  "oak_log",
  "spruce_log",
  "birch_log",
  "jungle_log",
  "acacia_log",
  "dark_oak_log",
  "mangrove_log",
  "cherry_log",
  "pale_oak_log",
] as const;
const LOG_NAME_SET = new Set<string>(LOG_NAMES);

const CHEST_NAMES = ["chest", "trapped_chest", "barrel"];
const FURNACE_NAMES = ["furnace", "blast_furnace", "smoker"];
const BED_NAMES = [
  "white_bed",
  "orange_bed",
  "magenta_bed",
  "light_blue_bed",
  "yellow_bed",
  "lime_bed",
  "pink_bed",
  "gray_bed",
  "light_gray_bed",
  "cyan_bed",
  "purple_bed",
  "blue_bed",
  "brown_bed",
  "green_bed",
  "red_bed",
  "black_bed",
] as const;
const BLOCK_INTERACTION_RANGE = 4;
const DIG_APPROACH_TIMEOUT_MS = 60_000;
const ENTITY_INTERACTION_RANGE = 3;
const STATE_SYNC_POLL_MS = 100;
const STATE_SYNC_POLLS = 20;
const DROP_SPAWN_POLLS = 5;
const COMBAT_ATTACK_INTERVAL_MS = 650;
const COMBAT_FOLLOW_RANGE = 2.5;
const COMBAT_SAFETY_RADIUS = 24;

/** 当前短时近战闭环不具备可靠的爆炸、飞行与首领应对能力。 */
export const COMBAT_ENGAGE_UNSUPPORTED_KINDS = [
  "creeper",
  "warden",
  "wither",
  "ender_dragon",
  "ghast",
  "phantom",
] as const;
const COMBAT_ENGAGE_UNSUPPORTED_KIND_SET = new Set<string>(
  COMBAT_ENGAGE_UNSUPPORTED_KINDS,
);

const waitAbortable = async (ctx: SkillContext, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  });

const waitForCondition = async (
  ctx: SkillContext,
  predicate: () => boolean,
  polls = STATE_SYNC_POLLS,
): Promise<boolean> => {
  for (let i = 0; i < polls; i++) {
    if (predicate()) return true;
    if (ctx.signal.aborted) return false;
    const continued = await waitAbortable(ctx, STATE_SYNC_POLL_MS);
    if (!continued) return false;
  }
  return predicate();
};

const waitForInventoryIncrease = (
  ctx: SkillContext,
  readCount: () => number,
  before: number,
): Promise<boolean> => waitForCondition(ctx, () => readCount() > before);

/** 掉落物会延迟生成并可能落到低处；实体出现后按 ID 跟随真实三维位置。 */
function pickupGoal(ctx: SkillContext, fallback: Vec3, knownEntityId?: number): NavGoal {
  const drop = ctx.world.nearestEntity({ kinds: ["item"], category: "other", maxDist: 8 });
  const entityId = knownEntityId ?? drop?.id;
  if (entityId !== undefined) return { kind: "follow", entityId, range: 0 };
  const y = ctx.world.self()?.position.y ?? fallback.y;
  return { kind: "pos", pos: { x: fallback.x, y, z: fallback.z }, range: 0 };
}

const waitForInventoryOrDrop = (
  ctx: SkillContext,
  readCount: () => number,
  before: number,
): Promise<boolean> =>
  waitForCondition(
    ctx,
    () =>
      readCount() > before ||
      ctx.world.nearestEntity({ kinds: ["item"], category: "other", maxDist: 8 }) !== null,
    DROP_SPAWN_POLLS,
  );

/** 燃料优先级（简化名单；FakeAdapter/真实冶炼均逐个查背包）。 */
const FUEL_PRIORITY = [
  "coal",
  "charcoal",
  "coal_block",
  "dried_kelp_block",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "bamboo_planks",
  "pale_oak_planks",
];

/** 食物优先级：熟食 > 面包/烤土豆 > 其他可食（策展名单；SkillKbView 无食物档案查询）。 */
const FOOD_PRIORITY = [
  "cooked_beef",
  "cooked_porkchop",
  "cooked_chicken",
  "cooked_mutton",
  "cooked_rabbit",
  "cooked_cod",
  "cooked_salmon",
  "baked_potato",
  "bread",
  "golden_carrot",
  "pumpkin_pie",
  "apple",
  "carrot",
  "melon_slice",
  "sweet_berries",
  "cookie",
  "dried_kelp",
  "beetroot",
  "beef",
  "porkchop",
  "chicken",
  "mutton",
  "rabbit",
  "cod",
  "salmon",
  "potato",
];

const FLEE_DISTANCE = 16;
const NATURAL_REGEN_FOOD_LEVEL = 18;
const SLEEP_HOSTILE_RADIUS = 8;

type ArmorSlot = Extract<EquipDest, "head" | "chest" | "legs" | "feet">;

/** 同一槽位从左到右优先；不比较当前观测尚未提供的附魔。 */
const ARMOR_PRIORITY: Record<ArmorSlot, readonly string[]> = {
  head: [
    "netherite_helmet",
    "diamond_helmet",
    "iron_helmet",
    "turtle_helmet",
    "chainmail_helmet",
    "golden_helmet",
    "leather_helmet",
  ],
  chest: [
    "netherite_chestplate",
    "diamond_chestplate",
    "iron_chestplate",
    "chainmail_chestplate",
    "golden_chestplate",
    "leather_chestplate",
  ],
  legs: [
    "netherite_leggings",
    "diamond_leggings",
    "iron_leggings",
    "chainmail_leggings",
    "golden_leggings",
    "leather_leggings",
  ],
  feet: [
    "netherite_boots",
    "diamond_boots",
    "iron_boots",
    "chainmail_boots",
    "golden_boots",
    "leather_boots",
  ],
};

// ── 结果/前置构造助手 ────────────────────────────────────
function success<R>(value: R, observations?: string): SkillResult<R> {
  return { status: "success", value, ...(observations !== undefined ? { observations } : {}) };
}

function failed(reason: FailureReason, recoverable: boolean, observations?: string): SkillResult<never> {
  return { status: "failed", reason, recoverable, ...(observations !== undefined ? { observations } : {}) };
}

const cancelled = (): SkillResult<never> => ({ status: "aborted", abortReason: "cancelled" });

const preFail = (missing: string): Precheck => err<FailureReason>({ kind: "precondition", missing });

/** Adapter 失败 → SkillResult：signal 已中止时归一为 aborted，其余透传结构化原因。 */
function fromAct(ctx: SkillContext, f: ActFailure): SkillResult<never> {
  if (ctx.signal.aborted) return cancelled();
  return failed(f.reason, f.recoverable, f.observations);
}

// ── 背包观测助手（执行后核验的基础）─────────────────────
function invCountOf(ctx: SkillContext, name: string): number {
  const inv = ctx.world.inventory();
  if (inv === null) return 0;
  let n = 0;
  for (const it of inv.items) if (it.name === name) n += it.count;
  return n;
}

function invCountOfAny(ctx: SkillContext, names: readonly string[]): number {
  let n = 0;
  for (const name of names) n += invCountOf(ctx, name);
  return n;
}

function invTotal(ctx: SkillContext): number {
  const inv = ctx.world.inventory();
  if (inv === null) return 0;
  let n = 0;
  for (const it of inv.items) n += it.count;
  return n;
}

function firstInInventory(ctx: SkillContext, names: readonly string[]): string | null {
  for (const name of names) if (invCountOf(ctx, name) >= 1) return name;
  return null;
}

const missingList = (missing: ItemReq[]): string =>
  `missing:${missing.map((m) => `${m.name} x${m.count}`).join(",")}`;

const vec3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

function armorAt(ctx: SkillContext, slot: ArmorSlot): string | null {
  return ctx.world.inventory()?.armor[slot]?.name ?? null;
}

/** 优先使用廉价且耐用性尚可的合格工具，避免为普通采集消耗高价值装备。 */
function resourceConservingToolPriority(name: string): number {
  if (name.startsWith("stone_")) return 0;
  if (name.startsWith("wooden_")) return 1;
  if (name.startsWith("iron_")) return 2;
  if (name.startsWith("golden_")) return 3;
  if (name.startsWith("diamond_")) return 4;
  if (name.startsWith("netherite_")) return 5;
  return 6;
}

function requiredHarvestTool(ctx: SkillContext, blockName: string): string | null | undefined {
  const self = ctx.world.self();
  if (self?.gameMode === "creative") return null;
  const block = ctx.kb.getBlock(blockName);
  if (block === null || !block.diggable) return undefined;
  if (block.harvestTools.length === 0) return null;
  const inv = ctx.world.inventory();
  if (inv === null) return undefined;
  const held = inv.heldItem?.name;
  if (held !== undefined && block.harvestTools.includes(held)) return null;
  const available = inv.items
    .map((item) => item.name)
    .filter((name) => block.harvestTools.includes(name))
    .sort(
      (a, b) =>
        resourceConservingToolPriority(a) - resourceConservingToolPriority(b) || a.localeCompare(b),
    );
  return available[0];
}

function canUseCollectBlock(ctx: SkillContext, blockName: string): boolean {
  if (!ctx.caps.has("collect-block")) return false;
  if (ctx.world.self()?.gameMode === "creative") return false;
  const block = ctx.kb.getBlock(blockName);
  const inv = ctx.world.inventory();
  if (block === null || inv === null || block.harvestTools.length === 0) return false;
  const available = new Set<string>();
  if (inv.heldItem !== undefined && block.harvestTools.includes(inv.heldItem.name)) {
    available.add(inv.heldItem.name);
  }
  for (const item of inv.items) {
    if (block.harvestTools.includes(item.name)) available.add(item.name);
  }
  return available.size === 1;
}

function bestArmorForSlot(ctx: SkillContext, slot: ArmorSlot): string | null {
  const inv = ctx.world.inventory();
  if (inv === null) return null;
  const available = new Set(inv.items.map((item) => item.name));
  const equipped = inv.armor[slot]?.name;
  if (equipped !== undefined) available.add(equipped);
  return ARMOR_PRIORITY[slot].find((name) => available.has(name)) ?? null;
}

function heldItemPrecheck(ctx: SkillContext, item: string | undefined): Precheck {
  if (item === undefined) return ok(undefined);
  const items = ctx.world.hasItems([{ name: item, count: 1 }]);
  return items.ok ? ok(undefined) : preFail(item);
}

function entityTargetPrecheck(ctx: SkillContext, entityId: number): Precheck {
  const entity = ctx.world.nearestEntity({ ids: [entityId] });
  if (entity === null) return err({ kind: "target-missing", target: `entity:${entityId}` });
  if (entity.distance > ENTITY_INTERACTION_RANGE) {
    return err({
      kind: "out-of-range",
      distance: entity.distance,
      maxDistance: ENTITY_INTERACTION_RANGE,
      target: entity.position,
    });
  }
  return ok(undefined);
}

function blockTargetPrecheck(ctx: SkillContext, position: Vec3): Precheck {
  const block = ctx.world.blockAt(position);
  if (block === null) return err({ kind: "target-missing", target: `block@${fmtVec(position)}` });
  const self = ctx.world.self();
  if (self === null) return preFail("self-state");
  const distance = dist(self.position, position);
  if (distance > BLOCK_INTERACTION_RANGE) {
    return err({ kind: "out-of-range", distance, maxDistance: BLOCK_INTERACTION_RANGE, target: position });
  }
  return ok(undefined);
}

// ── 通用原子交互 ────────────────────────────────────────
const blockInteractSchema = z.object({
  position: vec3Schema.describe("要交互的方块坐标"),
  item: z.string().optional().describe("交互前装备到主手的可选物品 canonical id"),
});
type BlockInteractArgs = z.infer<typeof blockInteractSchema>;

const blockInteract: ISkill<BlockInteractArgs, { position: Vec3; item?: string }> = {
  name: "block.interact",
  description:
    "激活按钮、拉杆、门、容器等可交互方块；不能挖掘或采集方块，原木必须用 gather.wood，其他资源用 mine.block。不会自动寻路。",
  argsSchema: blockInteractSchema,
  tags: ["core", "interruptible"],
  preconditions(args, ctx) {
    const target = blockTargetPrecheck(ctx, args.position);
    if (!target.ok) return target;
    const block = ctx.world.blockAt(args.position);
    if (block !== null && LOG_NAME_SET.has(block.name)) {
      return preFail(`use-gather.wood:${block.name}`);
    }
    if (args.item !== undefined && ctx.kb.getBlock(args.item) !== null) {
      return preFail(`use-place.block:${args.item}`);
    }
    return heldItemPrecheck(ctx, args.item);
  },
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const target = blockTargetPrecheck(ctx, args.position);
    if (!target.ok) return failed(target.error, true);
    const block = ctx.world.blockAt(args.position);
    if (block !== null && LOG_NAME_SET.has(block.name)) {
      return failed(
        { kind: "precondition", missing: `use-gather.wood:${block.name}` },
        true,
        "block.interact 只会激活方块，不能采集原木；请改用 gather.wood",
      );
    }
    if (args.item !== undefined && ctx.kb.getBlock(args.item) !== null) {
      return failed(
        { kind: "precondition", missing: `use-place.block:${args.item}` },
        true,
        `block.interact 不负责放置方块；请改用 place.block({ item: "${args.item}" })`,
      );
    }
    if (args.item !== undefined) {
      const equipped = await ctx.act.equip(args.item, "hand", { signal: ctx.signal });
      if (!equipped.ok) return fromAct(ctx, equipped.error);
    }
    const interacted = await ctx.act.activateBlock(args.position, { signal: ctx.signal });
    if (!interacted.ok) return fromAct(ctx, interacted.error);
    return success(
      { position: args.position, ...(args.item !== undefined ? { item: args.item } : {}) },
      `已向 ${fmtVec(args.position)} 发送激活动作；这不表示方块已被破坏或物品已被采集`,
    );
  },
};

const entityInteractSchema = z.object({
  entityId: z.number().int().nonnegative().describe("新鲜世界快照中的实体 id"),
  item: z.string().optional().describe("交互前装备到主手的可选物品 canonical id"),
});
type EntityInteractArgs = z.infer<typeof entityInteractSchema>;

const entityInteract: ISkill<EntityInteractArgs, { entityId: number; item?: string }> = {
  name: "entity.interact",
  description: "使用当前主手或指定物品与目标实体交互一次；不会自动靠近、筛选实体或决定用途。",
  argsSchema: entityInteractSchema,
  tags: ["core", "interruptible"],
  preconditions(args, ctx) {
    const target = entityTargetPrecheck(ctx, args.entityId);
    return target.ok ? heldItemPrecheck(ctx, args.item) : target;
  },
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const target = entityTargetPrecheck(ctx, args.entityId);
    if (!target.ok) return failed(target.error, true);
    if (args.item !== undefined) {
      const equipped = await ctx.act.equip(args.item, "hand", { signal: ctx.signal });
      if (!equipped.ok) return fromAct(ctx, equipped.error);
    }
    const interacted = await ctx.act.activateEntity(args.entityId, { signal: ctx.signal });
    if (!interacted.ok) return fromAct(ctx, interacted.error);
    return success(
      { entityId: args.entityId, ...(args.item !== undefined ? { item: args.item } : {}) },
      `已与实体 ${args.entityId} 交互`,
    );
  },
};

const combatAttackSchema = z.object({
  entityId: z.number().int().nonnegative().describe("新鲜世界快照中的实体 id"),
  item: z.string().optional().describe("攻击前装备到主手的可选武器 canonical id"),
});
type CombatAttackArgs = z.infer<typeof combatAttackSchema>;

const combatAttack: ISkill<CombatAttackArgs, { entityId: number; item?: string }> = {
  name: "combat.attack",
  description: "对触及范围内的指定实体执行一次攻击；不会自动追击、选敌或持续战斗。",
  argsSchema: combatAttackSchema,
  tags: ["core", "interruptible", "dangerous"],
  preconditions(args, ctx) {
    const target = entityTargetPrecheck(ctx, args.entityId);
    return target.ok ? heldItemPrecheck(ctx, args.item) : target;
  },
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const target = entityTargetPrecheck(ctx, args.entityId);
    if (!target.ok) return failed(target.error, true);
    if (args.item !== undefined) {
      const equipped = await ctx.act.equip(args.item, "hand", { signal: ctx.signal });
      if (!equipped.ok) return fromAct(ctx, equipped.error);
    }
    const attacked = await ctx.act.attack(args.entityId, { signal: ctx.signal });
    if (!attacked.ok) return fromAct(ctx, attacked.error);
    return success(
      { entityId: args.entityId, ...(args.item !== undefined ? { item: args.item } : {}) },
      `已攻击实体 ${args.entityId} 一次`,
    );
  },
};

const combatEngageSchema = z.object({
  entityId: z.number().int().nonnegative().describe("新鲜世界快照中的敌对实体 id"),
  item: z.string().describe("短时迎战使用的近战武器 canonical id"),
  minHealth: z.number().min(1).max(20).default(10).describe("低于该生命值时立即脱战撤退"),
  maxHostiles: z.number().int().min(1).max(6).default(2).describe("安全半径内允许的最大敌对数量"),
  maxAttacks: z.number().int().min(1).max(20).default(6).describe("本轮最多攻击次数"),
});
type CombatEngageArgs = z.infer<typeof combatEngageSchema>;

interface CombatEngageResult {
  entityId: number;
  attacks: number;
  resolved: boolean;
}

function unsupportedCombatThreat(ctx: SkillContext): string | null {
  const hostile = ctx.world
    .hostilesNear(COMBAT_SAFETY_RADIUS)
    .find((candidate) => COMBAT_ENGAGE_UNSUPPORTED_KIND_SET.has(candidate.kind));
  return hostile?.kind ?? null;
}

function combatRiskReason(ctx: SkillContext, args: CombatEngageArgs): string | null {
  const self = ctx.world.self();
  if (self === null) return "自身状态缺失";
  if (self.health < args.minHealth) {
    return `生命值 ${self.health} 低于脱战线 ${args.minHealth}`;
  }
  const hostiles = ctx.world.hostilesNear(COMBAT_SAFETY_RADIUS);
  if (hostiles.length > args.maxHostiles) {
    return `敌对数量 ${hostiles.length} 超过上限 ${args.maxHostiles}`;
  }
  const unsupported = unsupportedCombatThreat(ctx);
  return unsupported === null ? null : `出现不支持的威胁 ${unsupported}`;
}

async function disengageCombat(
  ctx: SkillContext,
  reason: string,
): Promise<SkillResult<never>> {
  const nearest = ctx.world.nearestEntity({ category: "hostile", maxDist: COMBAT_SAFETY_RADIUS });
  if (nearest === null) {
    return failed(
      { kind: "interrupted-by-threat", threat: reason },
      true,
      `短时战斗因${reason}停止；附近已无可核验敌对目标`,
    );
  }
  const retreated = await fleeFrom(ctx, nearest.position);
  if (retreated.status === "aborted") return retreated;
  if (retreated.status === "failed") {
    return failed(
      { kind: "interrupted-by-threat", threat: reason },
      true,
      `短时战斗因${reason}停止，但撤退未完成：${retreated.observations ?? retreated.reason.kind}`,
    );
  }
  return failed(
    { kind: "interrupted-by-threat", threat: reason },
    true,
    `短时战斗因${reason}停止，已撤退至距威胁 ${retreated.value.distance.toFixed(1)} 格`,
  );
}

const combatEngage: ISkill<CombatEngageArgs, CombatEngageResult> = {
  name: "combat.engage",
  description: "对一个普通近战敌对目标执行有界迎战：靠近、按攻击冷却反击，并在生命、数量或敌种风险越界时立即撤退。不是完整 PvP。",
  argsSchema: combatEngageSchema,
  tags: ["core", "reflex", "interruptible", "dangerous"],
  preconditions(args, ctx) {
    const self = ctx.world.self();
    if (self === null) return preFail("self-state");
    if (self.health < args.minHealth) return preFail(`health>=${args.minHealth}`);
    const target = ctx.world.nearestEntity({ ids: [args.entityId] });
    if (target === null) return err({ kind: "target-missing", target: `entity:${args.entityId}` });
    if (target.category !== "hostile") return preFail("hostile-target");
    if (ctx.world.hostilesNear(COMBAT_SAFETY_RADIUS).length > args.maxHostiles) {
      return preFail(`hostiles<=${args.maxHostiles}`);
    }
    const unsupported = unsupportedCombatThreat(ctx);
    if (unsupported !== null) return preFail(`unsupported-combat:${unsupported}`);
    return heldItemPrecheck(ctx, args.item);
  },
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const equipped = await ctx.act.equip(args.item, "hand", { signal: ctx.signal });
    if (!equipped.ok) return fromAct(ctx, equipped.error);
    let attacks = 0;
    while (attacks < args.maxAttacks) {
      if (ctx.signal.aborted) return cancelled();
      const risk = combatRiskReason(ctx, args);
      if (risk !== null) return disengageCombat(ctx, risk);

      let target = ctx.world.nearestEntity({ ids: [args.entityId] });
      if (target === null) {
        return success(
          { entityId: args.entityId, attacks, resolved: true },
          `目标已离开或被击败，短时迎战完成（攻击 ${attacks} 次）`,
        );
      }
      if (target.category !== "hostile") {
        return failed({ kind: "precondition", missing: "hostile-target" }, false);
      }
      if (target.distance > ENTITY_INTERACTION_RANGE) {
        const moved = await ctx.act.moveTo(
          { kind: "follow", entityId: args.entityId, range: COMBAT_FOLLOW_RANGE },
          { signal: ctx.signal, timeoutMs: 2000 },
        );
        if (!moved.ok) return fromAct(ctx, moved.error);
        target = ctx.world.nearestEntity({ ids: [args.entityId] });
        if (target === null) {
          return success(
            { entityId: args.entityId, attacks, resolved: true },
            `追近过程中目标已离开或被其他来源消灭`,
          );
        }
        if (target.category !== "hostile") {
          return failed({ kind: "precondition", missing: "hostile-target" }, false);
        }
        if (target.distance > ENTITY_INTERACTION_RANGE) {
          return failed(
            {
              kind: "out-of-range",
              distance: target.distance,
              maxDistance: ENTITY_INTERACTION_RANGE,
              target: target.position,
            },
            true,
            "追近后目标仍超出攻击范围",
          );
        }
        const riskAfterMove = combatRiskReason(ctx, args);
        if (riskAfterMove !== null) return disengageCombat(ctx, riskAfterMove);
      }
      const attacked = await ctx.act.attack(args.entityId, { signal: ctx.signal });
      if (!attacked.ok) return fromAct(ctx, attacked.error);
      attacks += 1;
      ctx.reportProgress({
        percent: Math.round((attacks / args.maxAttacks) * 100),
        note: `短时迎战已攻击 ${attacks}/${args.maxAttacks} 次`,
      });
      if (ctx.world.nearestEntity({ ids: [args.entityId] }) === null) {
        return success(
          { entityId: args.entityId, attacks, resolved: true },
          `目标已被击败或离开，短时迎战完成（攻击 ${attacks} 次）`,
        );
      }
      if (attacks < args.maxAttacks && !(await waitAbortable(ctx, COMBAT_ATTACK_INTERVAL_MS))) {
        return cancelled();
      }
    }
    return success(
      { entityId: args.entityId, attacks, resolved: false },
      `已完成 ${attacks} 次有界反击，目标仍存在；停止连击并交回认知层重新评估`,
    );
  },
};

const itemUseSchema = z.object({
  item: z.string().describe("要使用的物品 canonical id；技能会先装备到指定手"),
  hand: z.enum(["hand", "off-hand"]).optional().describe("使用主手或副手；省略为主手"),
});
type ItemUseArgs = z.infer<typeof itemUseSchema>;

const itemUse: ISkill<ItemUseArgs, { item: string; hand: "hand" | "off-hand" }> = {
  name: "item.use",
  description: "装备并使用一次指定物品；不推断物品用途，也不自动重复。",
  argsSchema: itemUseSchema,
  tags: ["core", "interruptible"],
  preconditions: (args, ctx) => heldItemPrecheck(ctx, args.item),
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const hand = args.hand ?? "hand";
    const equipped = await ctx.act.equip(args.item, hand, { signal: ctx.signal });
    if (!equipped.ok) return fromAct(ctx, equipped.error);
    const used = await ctx.act.useItem({ hand, signal: ctx.signal });
    if (!used.ok) return fromAct(ctx, used.error);
    return success({ item: args.item, hand }, `已使用${hand === "hand" ? "主手" : "副手"}物品一次`);
  },
};

// ── nav.goto ─────────────────────────────────────────────
const navGotoSchema = z.object({
  x: z.number().optional().describe("目标 X 坐标；使用 target 时可省略"),
  y: z.number().optional().describe("目标 Y 坐标；使用 target 时可省略"),
  z: z.number().optional().describe("目标 Z 坐标；使用 target 时可省略"),
  target: vec3Schema.optional().describe("目标坐标；与扁平 x/y/z 二选一"),
  range: z.number().min(0).optional().describe("到达判定半径（格）；省略默认 1"),
}).superRefine((args, ctx) => {
  if (args.target === undefined && (args.x === undefined || args.y === undefined || args.z === undefined)) {
    ctx.addIssue({
      code: "custom",
      message: "必须提供完整 x/y/z 或 target:{x,y,z}",
    });
  }
});
type NavGotoArgs = z.infer<typeof navGotoSchema>;

const navGoto: ISkill<NavGotoArgs, { position: Vec3 }> = {
  name: "nav.goto",
  description: "走到指定坐标附近。接受 {x,y,z} 或 {target:{x,y,z}}；未知目的地请先用感知/记忆确定坐标。",
  argsSchema: navGotoSchema,
  tags: ["core", "interruptible"],
  preconditions: () => ok(undefined),
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const target: Vec3 = args.target ?? { x: args.x!, y: args.y!, z: args.z! };
    const r = await ctx.act.moveTo(
      { kind: "pos", pos: target, ...(args.range !== undefined ? { range: args.range } : {}) },
      { signal: ctx.signal },
    );
    if (!r.ok) return fromAct(ctx, r.error);
    // 执行后核验：确认确实到了目标附近
    const self = ctx.world.self();
    const arriveRange = (args.range ?? 1) + 0.5;
    if (self !== null && dist(self.position, target) > arriveRange) {
      return failed(
        { kind: "unreachable", target },
        true,
        `moveTo 返回成功但离目标仍有 ${dist(self.position, target).toFixed(1)} 格`,
      );
    }
    return success({ position: self?.position ?? target }, `已到达 ${fmtVec(target)} 附近`);
  },
};

// ── nav.returnHome ───────────────────────────────────────
const navReturnHomeSchema = z.object({});
type NavReturnHomeArgs = z.infer<typeof navReturnHomeSchema>;

function homeLandmark(ctx: SkillContext): ReturnType<SkillContext["world"]["landmark"]> {
  return ctx.world.landmark("home") ?? ctx.world.landmark("bed") ?? ctx.world.landmark("spawn");
}

const navReturnHome: ISkill<NavReturnHomeArgs, { kind: string; position: Vec3 }> = {
  name: "nav.returnHome",
  description: "返回营地：按 home > 床 > 出生点的优先级找已登记地标并走过去。没有任何地标时失败。",
  argsSchema: navReturnHomeSchema,
  tags: ["core", "interruptible"],
  preconditions(_args, ctx) {
    return homeLandmark(ctx) === null ? preFail("landmark:home/bed/spawn") : ok(undefined);
  },
  async run(_args, ctx) {
    const lm = homeLandmark(ctx);
    if (lm === null) return failed({ kind: "precondition", missing: "landmark:home/bed/spawn" }, true);
    const r = await ctx.act.moveTo({ kind: "pos", pos: lm.position, range: 2 }, { signal: ctx.signal });
    if (!r.ok) return fromAct(ctx, r.error);
    const self = ctx.world.self();
    if (self !== null && dist(self.position, lm.position) > 3) {
      return failed({ kind: "unreachable", target: lm.position }, true, "moveTo 返回成功但未到地标附近");
    }
    return success({ kind: lm.kind, position: lm.position }, `已回到地标 ${lm.kind} ${fmtVec(lm.position)}`);
  },
};

// ── gather.wood ──────────────────────────────────────────
const gatherWoodSchema = z.object({
  count: z.number().int().min(1).max(64).describe("要采集的原木数量"),
});
type GatherWoodArgs = z.infer<typeof gatherWoodSchema>;

const gatherWood: ISkill<GatherWoodArgs, { gathered: number }> = {
  name: "gather.wood",
  description: "在附近找树并砍伐原木（任意木种），直到背包新增指定数量的原木。附近没有树时如实失败。",
  argsSchema: gatherWoodSchema,
  tags: ["core", "longrunning", "interruptible"],
  preconditions: () => ok(undefined),
  async run(args, ctx) {
    const startCount = invCountOfAny(ctx, LOG_NAMES);
    let guard = 0;
    for (;;) {
      const gained = invCountOfAny(ctx, LOG_NAMES) - startCount;
      if (gained >= args.count) return success({ gathered: gained }, `已采集原木 x${gained}`);
      if (ctx.signal.aborted) return cancelled();
      if (++guard > args.count * 4 + 8) {
        return failed({ kind: "unknown", detail: "gather-loop-guard" }, false, "采集循环超出保护上限");
      }
      const block = ctx.world.nearestBlock({ names: [...LOG_NAMES] }, 64);
      if (block === null) {
        return failed({ kind: "resource-depleted" }, true, `附近找不到原木；已采集 ${gained}/${args.count}`);
      }
      const mv = await ctx.act.moveTo(
        { kind: "block-reach", pos: block.position, reach: 5 },
        { signal: ctx.signal, timeoutMs: DIG_APPROACH_TIMEOUT_MS },
      );
      if (!mv.ok) return fromAct(ctx, mv.error);
      const before = invCountOfAny(ctx, LOG_NAMES);
      const dig = await ctx.act.dig(block.position, { signal: ctx.signal });
      if (!dig.ok) return fromAct(ctx, dig.error);
      // 破坏距离大于掉落物拾取半径；若背包尚未更新，主动走到树干脚下收集掉落物。
      if (invCountOfAny(ctx, LOG_NAMES) <= before) {
        await waitForInventoryOrDrop(ctx, () => invCountOfAny(ctx, LOG_NAMES), before);
      }
      if (invCountOfAny(ctx, LOG_NAMES) <= before) {
        const pickup = await ctx.act.moveTo(
          pickupGoal(ctx, block.position),
          { signal: ctx.signal },
        );
        if (!pickup.ok) return fromAct(ctx, pickup.error);
      }
      // 掉落物生成、吸附与背包状态批存在网络延迟；在有限窗口内等待真实增量。
      if (!(await waitForInventoryIncrease(ctx, () => invCountOfAny(ctx, LOG_NAMES), before))) {
        if (ctx.signal.aborted) return cancelled();
        return failed({ kind: "unknown", detail: "dig-no-log-gained" }, true, "挖掘后背包原木未增加");
      }
      ctx.reportProgress({
        note: `已采集 ${invCountOfAny(ctx, LOG_NAMES) - startCount}/${args.count}`,
        percent: Math.min(100, Math.round(((invCountOfAny(ctx, LOG_NAMES) - startCount) / args.count) * 100)),
      });
    }
  },
};

// ── mine.block ───────────────────────────────────────────
const mineBlockSchema = z.object({
  block: z.string().describe("目标方块的 canonical 英文名，如 'stone'、'iron_ore'"),
  count: z.number().int().min(1).max(256).describe("要挖掘的方块数量"),
});
type MineBlockArgs = z.infer<typeof mineBlockSchema>;

const mineBlock: ISkill<MineBlockArgs, { mined: number }> = {
  name: "mine.block",
  description: "定向挖掘指定种类的方块若干个（就近寻找）。方块名必须是真实存在的 canonical 名。",
  argsSchema: mineBlockSchema,
  tags: ["core", "longrunning", "interruptible"],
  preconditions(args, ctx) {
    const block = ctx.kb.getBlock(args.block);
    if (block === null) return preFail(`unknown-block:${args.block}`);
    if (!block.diggable) return preFail(`undiggable:${args.block}`);
    if (requiredHarvestTool(ctx, args.block) === undefined) return preFail(`harvest-tool:${args.block}`);
    return ok(undefined);
  },
  async run(args, ctx) {
    let mined = 0;
    let guard = 0;
    let useCollectBlock = canUseCollectBlock(ctx, args.block);
    const fromMineAct = (failure: ActFailure): SkillResult<never> => {
      const result = fromAct(ctx, failure);
      if (mined === 0 || result.status !== "failed") return result;
      const progress = `已挖 ${mined}/${args.count}`;
      return {
        ...result,
        observations:
          result.observations === undefined ? progress : `${progress}；${result.observations}`,
      };
    };
    while (mined < args.count) {
      if (ctx.signal.aborted) return cancelled();
      if (++guard > args.count * 4 + 8) {
        return failed({ kind: "unknown", detail: "mine-loop-guard" }, false, "挖掘循环超出保护上限");
      }
      const tool = requiredHarvestTool(ctx, args.block);
      if (tool === undefined) {
        return failed({ kind: "precondition", missing: `harvest-tool:${args.block}` }, true);
      }
      if (tool !== null) {
        const equipped = await ctx.act.equip(tool, "hand", { signal: ctx.signal });
        if (!equipped.ok) return fromMineAct(equipped.error);
        const verified = await waitForCondition(ctx, () => ctx.world.inventory()?.heldItem?.name === tool);
        if (ctx.signal.aborted) return cancelled();
        if (!verified) {
          return failed(
            { kind: "unknown", detail: `harvest-tool-not-equipped:${tool}` },
            true,
            `装备动作返回成功，但未观察到手持 ${tool}`,
          );
        }
      }
      const block = ctx.world.nearestBlock({ names: [args.block] }, 64);
      if (block === null) {
        return failed({ kind: "resource-depleted" }, true, `附近找不到 ${args.block}；已挖 ${mined}/${args.count}`);
      }
      if (useCollectBlock) {
        const beforeTotal = invTotal(ctx);
        const collected = await ctx.act.collectBlock(block.position, { signal: ctx.signal });
        if (!collected.ok && collected.error.reason.kind === "unsupported") {
          useCollectBlock = false;
          continue;
        }
        if (!collected.ok) return fromMineAct(collected.error);
        if (!(await waitForInventoryIncrease(ctx, () => invTotal(ctx), beforeTotal))) {
          if (ctx.signal.aborted) return cancelled();
          return failed(
            { kind: "unknown", detail: "collectblock-no-drop-gained" },
            true,
            "高阶采集返回成功，但背包无新增掉落物",
          );
        }
        mined += 1;
        ctx.checkpoint({ block: args.block, mined, requested: args.count });
        ctx.reportProgress({ note: `已挖 ${mined}/${args.count}`, percent: Math.round((mined / args.count) * 100) });
        continue;
      }
      const mv = await ctx.act.moveTo(
        { kind: "block-reach", pos: block.position, reach: 5 },
        { signal: ctx.signal, timeoutMs: DIG_APPROACH_TIMEOUT_MS },
      );
      if (!mv.ok) return fromMineAct(mv.error);
      const beforeTotal = invTotal(ctx);
      const dig = await ctx.act.dig(block.position, { signal: ctx.signal });
      if (!dig.ok) return fromMineAct(dig.error);
      if (invTotal(ctx) <= beforeTotal) {
        await waitForInventoryOrDrop(ctx, () => invTotal(ctx), beforeTotal);
      }
      if (invTotal(ctx) <= beforeTotal) {
        const pickup = await ctx.act.moveTo(
          pickupGoal(ctx, block.position),
          { signal: ctx.signal },
        );
        if (!pickup.ok) return fromMineAct(pickup.error);
      }
      // 掉落物名可能与方块名不同（如 stone→cobblestone），等待背包总量真实增量。
      if (!(await waitForInventoryIncrease(ctx, () => invTotal(ctx), beforeTotal))) {
        if (ctx.signal.aborted) return cancelled();
        return failed({ kind: "unknown", detail: "dig-no-drop-gained" }, true, "挖掘后背包无新增掉落物");
      }
      mined += 1;
      ctx.checkpoint({ block: args.block, mined, requested: args.count });
      ctx.reportProgress({ note: `已挖 ${mined}/${args.count}`, percent: Math.round((mined / args.count) * 100) });
    }
    return success({ mined }, `已挖掘 ${args.block} x${mined}`);
  },
};

// ── place.block ──────────────────────────────────────────
const placeBlockSchema = z.object({
  item: z.string().optional().describe("要从背包放置的方块物品 canonical 英文名，如 'crafting_table'"),
  block: z.string().optional().describe("item 的兼容别名；两者至少提供一个"),
}).superRefine((args, ctx) => {
  if (args.item === undefined && args.block === undefined) {
    ctx.addIssue({ code: "custom", path: ["item"], message: "item 或 block 至少提供一个" });
  }
});
type PlaceBlockArgs = z.infer<typeof placeBlockSchema>;

const PLACE_OFFSETS = [
  { x: 2, z: 0 },
  { x: -2, z: 0 },
  { x: 0, z: 2 },
  { x: 0, z: -2 },
  { x: 2, z: 2 },
  { x: -2, z: 2 },
  { x: 2, z: -2 },
  { x: -2, z: -2 },
] as const;
const PLACE_SUPPORT_DY = [0, -1, 1, -2] as const;

/** 可由放置动作直接替换的常见地表方块；其余已占用目标不交给 Mineflayer 等待超时。 */
const PLACE_REPLACEABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "snow",
]);

const placeBlock: ISkill<PlaceBlockArgs, { item: string; position: Vec3 }> = {
  name: "place.block",
  description:
    "把背包中的方块放在玩家附近地面上。会核验物品、尝试多个安全候选支撑面，并确认背包减少且世界中出现目标方块。",
  argsSchema: placeBlockSchema,
  tags: ["core", "interruptible"],
  preconditions(args, ctx) {
    const item = args.item ?? args.block!;
    if (!ctx.kb.exists(item)) return preFail(`unknown-item:${item}`);
    const items = ctx.world.hasItems([{ name: item, count: 1 }]);
    return items.ok ? ok(undefined) : preFail(missingList(items.missing));
  },
  async run(args, ctx) {
    const item = args.item ?? args.block!;
    const self = ctx.world.self();
    if (self === null) return failed({ kind: "precondition", missing: "self" }, true);
    const base = {
      x: Math.floor(self.position.x),
      y: Math.floor(self.position.y) - 1,
      z: Math.floor(self.position.z),
    };
    const before = invCountOf(ctx, item);
    let lastFailure: ActFailure | undefined;

    for (const offset of PLACE_OFFSETS) {
      for (const dy of PLACE_SUPPORT_DY) {
        if (ctx.signal.aborted) return cancelled();
        const refPos = { x: base.x + offset.x, y: base.y + dy, z: base.z + offset.z };
        const targetPos = { x: refPos.x, y: refPos.y + 1, z: refPos.z };
        const refBlock = ctx.world.blockAt(refPos);
        const targetBlock = ctx.world.blockAt(targetPos);
        if (refBlock === null || PLACE_REPLACEABLE_BLOCKS.has(refBlock.name)) continue;
        // FakeAdapter 以 null 表示空位；真机已加载空位则明确返回 air。
        if (targetBlock !== null && !PLACE_REPLACEABLE_BLOCKS.has(targetBlock.name)) continue;
        const placed = await ctx.act.placeBlock(
          refPos,
          { x: 0, y: 1, z: 0 },
          item,
          { signal: ctx.signal },
        );
        if (!placed.ok) {
          lastFailure = placed.error;
          continue;
        }

        const verified = await waitForCondition(ctx, () => {
          const itemConsumed = invCountOf(ctx, item) < before;
          const blockPresent = ctx.world
            .blocksInRadius({ names: [item] }, 8, 32)
            .some(
              (block) =>
                block.position.x === targetPos.x &&
                block.position.y === targetPos.y &&
                block.position.z === targetPos.z,
            );
          return itemConsumed && blockPresent;
        });
        if (ctx.signal.aborted) return cancelled();
        if (!verified) {
          return failed(
            { kind: "unknown", detail: "place-verify-failed" },
            true,
            `放置动作返回成功，但未确认 ${item} 出现在 ${fmtVec(targetPos)}`,
          );
        }
        return success(
          { item, position: targetPos },
          `已放置 ${item} 于 ${fmtVec(targetPos)}`,
        );
      }
    }

    return lastFailure !== undefined
      ? fromAct(ctx, lastFailure)
      : failed({ kind: "unreachable", target: base }, true, "附近没有可用的放置支撑面");
  },
};

// ── craft.item ───────────────────────────────────────────
const craftItemSchema = z.object({
  item: z.string().describe("要合成的物品 canonical 英文名，如 'wooden_pickaxe'"),
  count: z.number().int().min(1).max(64).optional().describe("要合成的数量；省略默认 1"),
});
type CraftItemArgs = z.infer<typeof craftItemSchema>;

interface PickedRecipe {
  recipe: RecipeFact;
  crafts: number;
  missing: ItemReq[];
}

/** 选配方：优先材料齐全的；都不齐则返回第一条（用于报缺料清单）。 */
function pickRecipe(ctx: SkillContext, item: string, count: number): PickedRecipe | null {
  const recipes = ctx.kb.getRecipe(item);
  if (recipes === null || recipes.length === 0) return null;
  let fallback: PickedRecipe | null = null;
  for (const recipe of recipes) {
    const crafts = Math.ceil(count / Math.max(1, recipe.result.count));
    const reqs = recipe.ingredients.map((i) => ({ name: i.name, count: i.count * crafts }));
    const chk = ctx.world.hasItems(reqs);
    if (chk.ok) return { recipe, crafts, missing: [] };
    if (fallback === null) fallback = { recipe, crafts, missing: chk.missing };
  }
  return fallback;
}

const craftItem: ISkill<CraftItemArgs, { crafted: number }> = {
  name: "craft.item",
  description:
    "用真实配方合成物品。会先核验配方存在与材料充足；需要工作台的配方会先找附近的工作台。物品不存在或没有配方会直接失败。",
  argsSchema: craftItemSchema,
  tags: ["core"],
  preconditions(args, ctx) {
    const count = args.count ?? 1;
    if (!ctx.kb.exists(args.item)) return preFail(`unknown-item:${args.item}`);
    const picked = pickRecipe(ctx, args.item, count);
    if (picked === null) return preFail(`no-recipe:${args.item}`); // 接地闸：查不到真实配方直接拒绝
    if (picked.missing.length > 0) return preFail(missingList(picked.missing));
    if (picked.recipe.requiresTable && ctx.world.nearestBlock({ names: ["crafting_table"] }, 64) === null) {
      return preFail("crafting_table");
    }
    return ok(undefined);
  },
  async run(args, ctx) {
    const count = args.count ?? 1;
    // 重入原则：执行时重新观测世界、重选配方
    const picked = pickRecipe(ctx, args.item, count);
    if (picked === null) return failed({ kind: "precondition", missing: `no-recipe:${args.item}` }, false);
    if (picked.missing.length > 0) {
      return failed({ kind: "precondition", missing: missingList(picked.missing) }, true, "材料不足");
    }
    let tablePos: Vec3 | undefined;
    if (picked.recipe.requiresTable) {
      const table = ctx.world.nearestBlock({ names: ["crafting_table"] }, 64);
      if (table === null) return failed({ kind: "precondition", missing: "crafting_table" }, true);
      const mv = await ctx.act.moveTo({ kind: "pos", pos: table.position, range: 2 }, { signal: ctx.signal });
      if (!mv.ok) return fromAct(ctx, mv.error);
      tablePos = table.position;
    }
    if (ctx.signal.aborted) return cancelled();
    const before = invCountOf(ctx, args.item);
    const r = await ctx.act.craft(args.item, picked.crafts, {
      signal: ctx.signal,
      ...(tablePos !== undefined ? { craftingTable: tablePos } : {}),
    });
    if (!r.ok) return fromAct(ctx, r.error);
    // 合成结果经服务器背包更新到达，允许短暂同步延迟后再判定。
    await waitForCondition(ctx, () => invCountOf(ctx, args.item) - before >= count);
    if (ctx.signal.aborted) return cancelled();
    const gained = invCountOf(ctx, args.item) - before;
    if (gained < count) {
      return failed(
        { kind: "unknown", detail: "craft-verify-failed" },
        true,
        `craft 返回成功但背包 ${args.item} 只增加了 ${gained}/${count}`,
      );
    }
    return success({ crafted: gained }, `已合成 ${args.item} x${gained}`);
  },
};

// ── smelt.item ───────────────────────────────────────────
const smeltItemSchema = z.object({
  item: z.string().describe("要熔炼的物品名（写产物或原料均可，如 'iron_ingot' 或 'raw_iron'）"),
  count: z.number().int().min(1).max(64).optional().describe("要熔炼的数量；省略默认 1"),
});
type SmeltItemArgs = z.infer<typeof smeltItemSchema>;

const smeltItem: ISkill<SmeltItemArgs, { smelted: number; output: string }> = {
  name: "smelt.item",
  description: "用附近的熔炉熔炼物品（自动从背包选燃料：煤/木炭/木板等）。需要附近有熔炉且背包有原料和燃料。",
  argsSchema: smeltItemSchema,
  tags: ["core", "longrunning", "interruptible"],
  preconditions(args, ctx) {
    const fact = ctx.kb.getSmelting(args.item);
    if (fact === null) return preFail(`no-smelting:${args.item}`);
    const count = args.count ?? 1;
    const chk = ctx.world.hasItems([{ name: fact.input, count }]);
    if (!chk.ok) return preFail(missingList(chk.missing));
    if (ctx.world.nearestBlock({ names: FURNACE_NAMES }, 64) === null) return preFail("furnace");
    if (firstInInventory(ctx, FUEL_PRIORITY) === null) return preFail("no-fuel");
    return ok(undefined);
  },
  async run(args, ctx) {
    const fact = ctx.kb.getSmelting(args.item);
    if (fact === null) return failed({ kind: "precondition", missing: `no-smelting:${args.item}` }, false);
    const count = args.count ?? 1;
    const furnace = ctx.world.nearestBlock({ names: FURNACE_NAMES }, 64);
    if (furnace === null) return failed({ kind: "precondition", missing: "furnace" }, true);
    const fuel = firstInInventory(ctx, FUEL_PRIORITY);
    if (fuel === null) return failed({ kind: "precondition", missing: "no-fuel" }, true);
    const mv = await ctx.act.moveTo({ kind: "pos", pos: furnace.position, range: 2 }, { signal: ctx.signal });
    if (!mv.ok) return fromAct(ctx, mv.error);
    if (ctx.signal.aborted) return cancelled();
    const before = invCountOf(ctx, fact.output);
    const r = await ctx.act.smelt(fact.input, count, furnace.position, fuel, { signal: ctx.signal });
    if (!r.ok) return fromAct(ctx, r.error);
    // 执行后核验：产物增量
    const gained = invCountOf(ctx, fact.output) - before;
    if (gained < count) {
      return failed(
        { kind: "unknown", detail: "smelt-verify-failed" },
        true,
        `smelt 返回成功但背包 ${fact.output} 只增加了 ${gained}/${count}`,
      );
    }
    return success({ smelted: gained, output: fact.output }, `已熔炼得到 ${fact.output} x${gained}`);
  },
};

// ── survive.sleep ────────────────────────────────────────
const surviveSleepSchema = z.object({
  bed: vec3Schema.optional().describe("已知床坐标；省略时按床地标、附近床的顺序查找"),
});
type SurviveSleepArgs = z.infer<typeof surviveSleepSchema>;

function sleepBed(args: SurviveSleepArgs, ctx: SkillContext): Vec3 | null {
  const self = ctx.world.self();
  const landmark = ctx.world.landmark("bed");
  const landmarkBed =
    landmark !== null && landmark.dimension === self?.dimension ? landmark.position : undefined;
  return (
    args.bed ??
    landmarkBed ??
    ctx.world.nearestBlock({ names: [...BED_NAMES] }, 32)?.position ??
    null
  );
}

function hasObservedBedAt(ctx: SkillContext, target: Vec3, radius: number): boolean {
  return ctx.world
    .blocksInRadius({ names: [...BED_NAMES] }, radius, 128)
    .some(
      (block) =>
        block.position.x === target.x &&
        block.position.y === target.y &&
        block.position.z === target.z,
    );
}

function sleepPreconditions(args: SurviveSleepArgs, ctx: SkillContext): Precheck {
  const self = ctx.world.self();
  if (self === null) return preFail("self-state");
  if (self.isSleeping) return ok(undefined);
  if (self.dimension !== "overworld") return preFail(`unsafe-bed-dimension:${self.dimension}`);
  if (self.gameMode === "spectator") return preFail("gamemode:spectator");
  const env = ctx.world.env();
  if (env === null) return preFail("environment-state");
  if (env.phase !== "night" && env.weather !== "thunder") return preFail("sleep-time");
  if (ctx.world.hostilesNear(SLEEP_HOSTILE_RADIUS).length > 0) return preFail("nearby-hostile");
  if (args.bed !== undefined && dist(self.position, args.bed) <= 8 && !hasObservedBedAt(ctx, args.bed, 8)) {
    return preFail("bed-at-target");
  }
  return sleepBed(args, ctx) === null ? preFail("bed") : ok(undefined);
}

const surviveSleep: ISkill<SurviveSleepArgs, { bed: Vec3; spawnSet: boolean }> = {
  name: "survive.sleep",
  description:
    "在主世界的夜晚或雷暴天气前往安全床位睡眠，并在成功后登记床地标与出生点。下界、末地或附近有敌对生物时拒绝执行。",
  argsSchema: surviveSleepSchema,
  tags: ["core", "interruptible"],
  preconditions: sleepPreconditions,
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const pre = sleepPreconditions(args, ctx);
    if (!pre.ok) return failed(pre.error, true);
    const before = ctx.world.self();
    if (before === null) return failed({ kind: "precondition", missing: "self-state" }, true);
    const bed = sleepBed(args, ctx);
    if (bed === null) return failed({ kind: "precondition", missing: "bed" }, true);
    if (before.isSleeping) return success({ bed, spawnSet: true }, "当前已在床上睡眠");

    const moved = await ctx.act.moveTo({ kind: "pos", pos: bed, range: 2 }, { signal: ctx.signal });
    if (!moved.ok) return fromAct(ctx, moved.error);
    if (!hasObservedBedAt(ctx, bed, 8)) {
      return failed({ kind: "precondition", missing: "bed-at-target" }, true, `目标 ${fmtVec(bed)} 未观察到床`);
    }
    const slept = await ctx.act.sleep(bed, { signal: ctx.signal });
    if (!slept.ok) return fromAct(ctx, slept.error);

    const observed = await waitForCondition(ctx, () => {
      const self = ctx.world.self();
      const env = ctx.world.env();
      return self?.isSleeping === true || (env !== null && env.phase !== "night");
    });
    if (ctx.signal.aborted) return cancelled();
    if (!observed) {
      return failed(
        { kind: "unknown", detail: "sleep-not-observed" },
        true,
        "睡眠动作返回成功，但未观察到入睡或夜晚结束",
      );
    }
    ctx.registerLandmark({
      kind: "bed",
      position: { ...bed },
      dimension: before.dimension,
      label: "出生床",
      observedAt: Date.now(),
    });
    return success({ bed, spawnSet: true }, `已在 ${fmtVec(bed)} 睡眠并登记出生床`);
  },
};

// ── equip.bestArmor ──────────────────────────────────────
const equipBestArmorSchema = z.object({});
type EquipBestArmorArgs = z.infer<typeof equipBestArmorSchema>;

const equipBestArmor: ISkill<
  EquipBestArmorArgs,
  { equipped: Array<{ slot: ArmorSlot; item: string }>; unchanged: ArmorSlot[] }
> = {
  name: "equip.bestArmor",
  description: "按确定性的原版材质优先级，为头、胸、腿、脚四个槽位装备背包中防护等级更高的盔甲；不臆测附魔效果。",
  argsSchema: equipBestArmorSchema,
  tags: ["core", "helper", "interruptible"],
  preconditions(_args, ctx) {
    if (ctx.world.inventory() === null) return preFail("inventory-state");
    if (ctx.world.self()?.gameMode === "spectator") return preFail("gamemode:spectator");
    const hasArmor = (Object.keys(ARMOR_PRIORITY) as ArmorSlot[]).some((slot) => bestArmorForSlot(ctx, slot) !== null);
    return hasArmor ? ok(undefined) : preFail("no-armor");
  },
  async run(_args, ctx) {
    const equipped: Array<{ slot: ArmorSlot; item: string }> = [];
    const unchanged: ArmorSlot[] = [];
    for (const slot of Object.keys(ARMOR_PRIORITY) as ArmorSlot[]) {
      if (ctx.signal.aborted) return cancelled();
      const best = bestArmorForSlot(ctx, slot);
      const current = armorAt(ctx, slot);
      if (best === null || best === current) {
        unchanged.push(slot);
        continue;
      }
      const result = await ctx.act.equip(best, slot, { signal: ctx.signal });
      if (!result.ok) return fromAct(ctx, result.error);
      const verified = await waitForCondition(ctx, () => armorAt(ctx, slot) === best);
      if (ctx.signal.aborted) return cancelled();
      if (!verified) {
        return failed(
          { kind: "unknown", detail: `armor-equip-not-observed:${slot}` },
          true,
          `装备动作返回成功，但 ${slot} 槽位未观察到 ${best}`,
        );
      }
      equipped.push({ slot, item: best });
    }
    return success(
      { equipped, unchanged },
      equipped.length > 0
        ? `已装备最佳盔甲：${equipped.map((entry) => `${entry.slot}=${entry.item}`).join("，")}`
        : "当前已是背包可提供的最佳盔甲组合",
    );
  },
};

// ── survive.eat ──────────────────────────────────────────
const surviveEatSchema = z.object({});
type SurviveEatArgs = z.infer<typeof surviveEatSchema>;

const surviveEat: ISkill<SurviveEatArgs, { item: string; foodBefore: number; foodAfter: number }> = {
  name: "survive.eat",
  description: "从背包按优先级（熟食 > 面包 > 其他可食物品）选一样食物吃掉，恢复饥饿值。背包没有食物时失败。",
  argsSchema: surviveEatSchema,
  tags: ["core", "reactive"],
  preconditions(_args, ctx) {
    return firstInInventory(ctx, FOOD_PRIORITY) === null ? preFail("no-food") : ok(undefined);
  },
  async run(_args, ctx) {
    const food = firstInInventory(ctx, FOOD_PRIORITY);
    if (food === null) return failed({ kind: "precondition", missing: "no-food" }, true);
    const before = ctx.world.self()?.food ?? 0;
    const eq = await ctx.act.equip(food, "hand", { signal: ctx.signal });
    if (!eq.ok) return fromAct(ctx, eq.error);
    const cs = await ctx.act.consume(food, { signal: ctx.signal });
    if (!cs.ok) return fromAct(ctx, cs.error);
    // 执行后核验：food 上升（已满格 20 视为达成）
    const after = ctx.world.self()?.food ?? 0;
    if (after > before || after >= 20) {
      return success({ item: food, foodBefore: before, foodAfter: after }, `吃了 ${food}，饥饿值 ${before}→${after}`);
    }
    return failed({ kind: "unknown", detail: "food-not-restored" }, true, `吃了 ${food} 但饥饿值未上升（${before}→${after}）`);
  },
};

// ── survive.stabilize ────────────────────────────────────
const surviveStabilizeSchema = z.object({});
type SurviveStabilizeArgs = z.infer<typeof surviveStabilizeSchema>;
type SurviveStabilizeResult =
  | { action: "retreat"; distance: number }
  | { action: "eat"; item: string; foodBefore: number; foodAfter: number }
  | { action: "recover"; health: number; food: number };

const surviveStabilize: ISkill<SurviveStabilizeArgs, SurviveStabilizeResult> = {
  name: "survive.stabilize",
  description: "生命危急时按当前世界状态选择撤退、进食或等待自然恢复；全程使用确定性规则，不调用模型。",
  argsSchema: surviveStabilizeSchema,
  tags: ["reflex", "interruptible"],
  preconditions(_args, ctx) {
    return ctx.world.self() === null ? preFail("self-state") : ok(undefined);
  },
  async run(_args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const self = ctx.world.self();
    if (self === null) return failed({ kind: "precondition", missing: "self-state" }, true);

    const hostile = ctx.world.nearestEntity({ category: "hostile" });
    if (hostile !== null) {
      const retreated = await fleeFrom(ctx, hostile.position);
      if (retreated.status !== "success") return retreated;
      return success(
        { action: "retreat", distance: retreated.value.distance },
        retreated.observations ?? "生命危急，已撤离附近威胁",
      );
    }

    if (self.food >= NATURAL_REGEN_FOOD_LEVEL) {
      return success(
        { action: "recover", health: self.health, food: self.food },
        `当前无持续威胁且饥饿值已达到自然恢复线（${self.food}），保持安全并等待生命恢复`,
      );
    }

    if (firstInInventory(ctx, FOOD_PRIORITY) !== null) {
      const eaten = await surviveEat.run({}, ctx);
      if (eaten.status !== "success") return eaten;
      return success({ action: "eat", ...eaten.value }, eaten.observations);
    }

    return failed(
      { kind: "precondition", missing: "no-food" },
      true,
      `生命危急且饥饿值为 ${self.food}，但背包中没有可用食物`,
    );
  },
};

// ── survive.surface ──────────────────────────────────────
const surviveSurfaceSchema = z.object({});
type SurviveSurfaceArgs = z.infer<typeof surviveSurfaceSchema>;

const surviveSurface: ISkill<SurviveSurfaceArgs, { surfaced: boolean; airBefore: number; airAfter: number }> = {
  name: "survive.surface",
  description: "溺水时立即持续上浮，直到头部重新获得空气；不依赖寻路器。",
  argsSchema: surviveSurfaceSchema,
  tags: ["reflex", "interruptible"],
  preconditions: () => ok(undefined),
  async run(_args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const before = ctx.world.self();
    if (before === null) return failed({ kind: "precondition", missing: "self-state" }, true);
    if (!before.inWater) {
      return success({ surfaced: false, airBefore: before.air, airAfter: before.air }, "当前不在水下，无需上浮");
    }
    const result = await ctx.act.surface({ signal: ctx.signal, timeoutMs: 15_000 });
    if (!result.ok) return fromAct(ctx, result.error);
    await waitForCondition(ctx, () => {
      const observed = ctx.world.self();
      return observed !== null && (observed.air > before.air || !observed.inWater);
    });
    if (ctx.signal.aborted) return cancelled();
    const after = ctx.world.self();
    const airAfter = after?.air ?? before.air;
    if (after !== null && (airAfter > before.air || !after.inWater)) {
      return success(
        { surfaced: true, airBefore: before.air, airAfter },
        `已上浮并重新获得空气（${before.air}→${airAfter}）`,
      );
    }
    return failed(
      { kind: "unknown", detail: "surface-not-observed" },
      true,
      `上浮动作结束但尚未观察到空气恢复（${before.air}→${airAfter}）`,
    );
  },
};

// ── survive.fleeDanger ───────────────────────────────────
const fleeDangerSchema = z.object({
  from: vec3Schema.optional().describe("危险源坐标；省略时取最近敌对生物的位置"),
});
type FleeDangerArgs = z.infer<typeof fleeDangerSchema>;

async function fleeFrom(ctx: SkillContext, from: Vec3): Promise<SkillResult<{ fled: boolean; distance: number }>> {
  const r = await ctx.act.moveTo({ kind: "flee", from, distance: FLEE_DISTANCE }, { signal: ctx.signal });
  if (!r.ok) return fromAct(ctx, r.error);
  const self = ctx.world.self();
  const d = self === null ? 0 : dist(self.position, from);
  if (d < FLEE_DISTANCE - 1) {
    return failed({ kind: "blocked", detail: "still-near-danger" }, true, `逃离后距危险源仍只有 ${d.toFixed(1)} 格`);
  }
  return success({ fled: true, distance: d }, `已远离危险源至 ${d.toFixed(1)} 格外`);
}

const fleeDanger: ISkill<FleeDangerArgs, { fled: boolean; distance: number }> = {
  name: "survive.fleeDanger",
  description: "立即背向危险源逃离约 16 格（岩浆/爆炸/围攻等紧急脱险）。可指定危险源坐标，否则取最近敌对生物。",
  argsSchema: fleeDangerSchema,
  tags: ["reflex", "interruptible"],
  preconditions: () => ok(undefined),
  async run(args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const from = args.from ?? ctx.world.nearestEntity({ category: "hostile" })?.position ?? null;
    if (from === null) return success({ fled: false, distance: 0 }, "附近没有已知威胁，无需逃离");
    return fleeFrom(ctx, from);
  },
};

// ── combat.retreat ───────────────────────────────────────
const combatRetreatSchema = z.object({});
type CombatRetreatArgs = z.infer<typeof combatRetreatSchema>;

const combatRetreat: ISkill<CombatRetreatArgs, { retreated: boolean; distance: number }> = {
  name: "combat.retreat",
  description: "从最近的敌对生物处撤退拉开距离（约 16 格）。附近没有敌对生物时直接成功返回。",
  argsSchema: combatRetreatSchema,
  tags: ["core", "reactive", "interruptible"],
  preconditions: () => ok(undefined),
  async run(_args, ctx) {
    if (ctx.signal.aborted) return cancelled();
    const hostile = ctx.world.nearestEntity({ category: "hostile" });
    if (hostile === null) return success({ retreated: false, distance: 0 }, "附近无敌对生物，无需撤退");
    const r = await fleeFrom(ctx, hostile.position);
    if (r.status !== "success") return r;
    return success({ retreated: true, distance: r.value.distance }, r.observations);
  },
};

// ── collect.drops ────────────────────────────────────────
const collectDropsSchema = z.object({
  radius: z.number().min(1).max(64).optional().describe("搜索半径（格）；省略默认 16"),
});
type CollectDropsArgs = z.infer<typeof collectDropsSchema>;

const collectDrops: ISkill<CollectDropsArgs, { visitedDrops: number; itemsGained: number }> = {
  name: "collect.drops",
  description: "走到附近每个掉落物的位置以拾取它们（简化实现：靠近即依赖自动拾取，最终以背包变化为准）。",
  argsSchema: collectDropsSchema,
  tags: ["core", "interruptible"],
  preconditions: () => ok(undefined),
  async run(args, ctx) {
    const radius = args.radius ?? 16;
    const visited = new Set<number>();
    const beforeTotal = invTotal(ctx);
    let moved = 0;
    for (;;) {
      if (ctx.signal.aborted) return cancelled();
      const drop = ctx.world.nearestEntity({ kinds: ["item"], category: "other", maxDist: radius });
      if (drop === null || visited.has(drop.id)) break;
      visited.add(drop.id);
      const mv = await ctx.act.moveTo(
        pickupGoal(ctx, drop.position, drop.id),
        { signal: ctx.signal },
      );
      if (!mv.ok) return fromAct(ctx, mv.error);
      moved += 1;
      ctx.reportProgress({ note: `已走到 ${moved} 个掉落物位置` });
    }
    const gained = invTotal(ctx) - beforeTotal;
    return success(
      { visitedDrops: moved, itemsGained: gained },
      `走到了 ${moved} 个掉落物位置；背包净增 ${gained} 件（简化实现：不逐件确认拾取，以背包核验为准）`,
    );
  },
};

// ── store.deposit / store.withdraw ───────────────────────
const storeItemSchema = z.object({
  item: z.string().describe("物品 canonical 英文名"),
  count: z.number().int().min(1).max(1728).describe("数量"),
});
type StoreItemArgs = z.infer<typeof storeItemSchema>;

function nearestChest(ctx: SkillContext): ReturnType<SkillContext["world"]["nearestBlock"]> {
  return ctx.world.nearestBlock({ names: CHEST_NAMES }, 64);
}

const storeDeposit: ISkill<StoreItemArgs, { deposited: number }> = {
  name: "store.deposit",
  description: "把背包里的指定物品存入附近的箱子。需要附近有箱子且背包有足够数量。",
  argsSchema: storeItemSchema,
  tags: ["core"],
  preconditions(args, ctx) {
    const chk = ctx.world.hasItems([{ name: args.item, count: args.count }]);
    if (!chk.ok) return preFail(missingList(chk.missing));
    if (nearestChest(ctx) === null) return preFail("chest");
    return ok(undefined);
  },
  async run(args, ctx) {
    const chest = nearestChest(ctx);
    if (chest === null) return failed({ kind: "precondition", missing: "chest" }, true);
    const mv = await ctx.act.moveTo({ kind: "pos", pos: chest.position, range: 2 }, { signal: ctx.signal });
    if (!mv.ok) return fromAct(ctx, mv.error);
    const open = await ctx.act.openContainer(chest.position, { signal: ctx.signal });
    if (!open.ok) return fromAct(ctx, open.error);
    const before = invCountOf(ctx, args.item);
    const dep = await open.value.deposit(args.item, args.count);
    await open.value.close();
    if (!dep.ok) return fromAct(ctx, dep.error);
    // 执行后核验：背包减少了对应数量
    const removed = before - invCountOf(ctx, args.item);
    if (removed !== args.count) {
      return failed(
        { kind: "unknown", detail: "deposit-verify-failed" },
        true,
        `deposit 返回成功但背包 ${args.item} 只减少了 ${removed}/${args.count}`,
      );
    }
    return success({ deposited: args.count }, `已存入 ${args.item} x${args.count}`);
  },
};

const storeWithdraw: ISkill<StoreItemArgs, { withdrawn: number }> = {
  name: "store.withdraw",
  description: "从附近的箱子取出指定物品到背包。需要附近有箱子；箱子里数量不足会失败。",
  argsSchema: storeItemSchema,
  tags: ["core"],
  preconditions(_args, ctx) {
    // 箱内容物开箱前不可见（诚实观测）：只前置校验箱子存在
    return nearestChest(ctx) === null ? preFail("chest") : ok(undefined);
  },
  async run(args, ctx) {
    const chest = nearestChest(ctx);
    if (chest === null) return failed({ kind: "precondition", missing: "chest" }, true);
    const mv = await ctx.act.moveTo({ kind: "pos", pos: chest.position, range: 2 }, { signal: ctx.signal });
    if (!mv.ok) return fromAct(ctx, mv.error);
    const open = await ctx.act.openContainer(chest.position, { signal: ctx.signal });
    if (!open.ok) return fromAct(ctx, open.error);
    const before = invCountOf(ctx, args.item);
    const wd = await open.value.withdraw(args.item, args.count);
    await open.value.close();
    if (!wd.ok) return fromAct(ctx, wd.error);
    // 执行后核验：背包增加了对应数量
    const gained = invCountOf(ctx, args.item) - before;
    if (gained !== args.count) {
      return failed(
        { kind: "unknown", detail: "withdraw-verify-failed" },
        true,
        `withdraw 返回成功但背包 ${args.item} 只增加了 ${gained}/${args.count}`,
      );
    }
    return success({ withdrawn: args.count }, `已取出 ${args.item} x${args.count}`);
  },
};

// ── 注册 ─────────────────────────────────────────────────
/** M1 内置技能名单（注册顺序即 list() 顺序）。 */
export const BUILTIN_SKILL_NAMES = [
  "block.interact",
  "entity.interact",
  "combat.attack",
  "combat.engage",
  "item.use",
  "nav.goto",
  "nav.returnHome",
  "gather.wood",
  "mine.block",
  "place.block",
  "craft.item",
  "smelt.item",
  "survive.sleep",
  "equip.bestArmor",
  "survive.stabilize",
  "survive.eat",
  "survive.surface",
  "survive.fleeDanger",
  "combat.retreat",
  "collect.drops",
  "store.deposit",
  "store.withdraw",
] as const;

export function registerBuiltinSkills(registry: ISkillRegistry): void {
  registry.register(toRegistrable(blockInteract));
  registry.register(toRegistrable(entityInteract));
  registry.register(toRegistrable(combatAttack));
  registry.register(toRegistrable(combatEngage));
  registry.register(toRegistrable(itemUse));
  registry.register(toRegistrable(navGoto));
  registry.register(toRegistrable(navReturnHome));
  registry.register(toRegistrable(gatherWood));
  registry.register(toRegistrable(mineBlock));
  registry.register(toRegistrable(placeBlock));
  registry.register(toRegistrable(craftItem));
  registry.register(toRegistrable(smeltItem));
  registry.register(toRegistrable(surviveSleep));
  registry.register(toRegistrable(equipBestArmor));
  registry.register(toRegistrable(surviveStabilize));
  registry.register(toRegistrable(surviveEat));
  registry.register(toRegistrable(surviveSurface));
  registry.register(toRegistrable(fleeDanger));
  registry.register(toRegistrable(combatRetreat));
  registry.register(toRegistrable(collectDrops));
  registry.register(toRegistrable(storeDeposit));
  registry.register(toRegistrable(storeWithdraw));
}
