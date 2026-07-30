/**
 * 动作可供性：把世界观测、结构化游戏事实和动作目标组合成确定性判断。
 * 本层只回答“当前是否具备执行条件、风险是什么”，不执行动作，也不替代技能最终预检。
 */
import { dist } from "@voxmind/core";
import type { EntityObs, EnvState, InventoryState, ItemReq, SelfState, Vec3 } from "@voxmind/core";
import type { IPerceptionQuery, LandmarkRef } from "./contracts";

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

const CRAFTING_TABLE_NAMES = ["crafting_table"];
const SLEEP_HOSTILE_RADIUS = 8;
const AFFORDANCE_PATH_BUDGET_MS = 40;

export type AffordanceAction = "sleep" | "mine" | "place" | "craft" | "fight" | "escape" | "reach";

export interface AffordanceRequest {
  action: AffordanceAction;
  /** mine/place/craft/fight 的 canonical 名。 */
  name?: string;
  /** craft 的目标产物数量；省略为 1。 */
  count?: number;
  /** 已知目标坐标；省略时由规则查询最近目标。 */
  target?: Vec3;
}

export interface AffordanceVerdict {
  action: AffordanceAction;
  status: "allowed" | "blocked" | "unknown";
  recommendation: "proceed" | "avoid" | "observe";
  reasons: string[];
  risks: string[];
  missing: string[];
  suggestions: string[];
  resolvedTarget?: Vec3;
}

interface BlockFactLike {
  name: string;
  diggable: boolean;
  harvestTools: string[];
}

interface RecipeFactLike {
  result: ItemReq;
  ingredients: ItemReq[];
  requiresTable: boolean;
}

export interface AffordanceKnowledge {
  getBlock(name: string): BlockFactLike | null;
  getRecipe(item: string): RecipeFactLike[] | null;
}

export interface ImmediateAffordanceSituation {
  self: SelfState | null;
  env: EnvState | null;
  inventory: InventoryState | null;
  hostiles: EntityObs[];
  bed: LandmarkRef | null;
}

function verdict(
  action: AffordanceAction,
  status: AffordanceVerdict["status"],
  recommendation: AffordanceVerdict["recommendation"],
  reasons: string[],
  opts?: {
    risks?: string[];
    missing?: string[];
    suggestions?: string[];
    resolvedTarget?: Vec3;
  },
): AffordanceVerdict {
  return {
    action,
    status,
    recommendation,
    reasons,
    risks: opts?.risks ?? [],
    missing: opts?.missing ?? [],
    suggestions: opts?.suggestions ?? [],
    ...(opts?.resolvedTarget !== undefined ? { resolvedTarget: { ...opts.resolvedTarget } } : {}),
  };
}

function itemCounts(inv: InventoryState | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of inv?.items ?? []) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}

function availableItemNames(inv: InventoryState | null): Set<string> {
  const names = new Set((inv?.items ?? []).map((item) => item.name));
  if (inv?.heldItem !== undefined) names.add(inv.heldItem.name);
  return names;
}

function hasObservedBlockAt(world: IPerceptionQuery, names: readonly string[], target: Vec3): boolean {
  const self = world.self();
  if (self === null) return false;
  const radius = Math.min(128, Math.max(8, Math.ceil(dist(self.position, target)) + 1));
  return world
    .blocksInRadius({ names: [...names] }, radius, 128)
    .some(
      (block) =>
        block.position.x === target.x &&
        block.position.y === target.y &&
        block.position.z === target.z,
    );
}

function missingIngredients(recipe: RecipeFactLike, count: number, counts: ReadonlyMap<string, number>): ItemReq[] {
  const crafts = Math.ceil(count / Math.max(1, recipe.result.count));
  const missing: ItemReq[] = [];
  for (const ingredient of recipe.ingredients) {
    const required = ingredient.count * crafts;
    const have = counts.get(ingredient.name) ?? 0;
    if (have < required) missing.push({ name: ingredient.name, count: required - have });
  }
  return missing;
}

async function assessPath(
  world: IPerceptionQuery,
  action: AffordanceAction,
  target: Vec3,
  reasons: string[],
  risks: string[],
  suggestions: string[],
): Promise<AffordanceVerdict> {
  const reachability = await world.pathProbe(target, AFFORDANCE_PATH_BUDGET_MS);
  if (reachability === "unreachable") {
    return verdict(action, "blocked", "avoid", [...reasons, "当前路径不可达"], {
      risks,
      suggestions: [...suggestions, "更换目标或先清理路径"],
      resolvedTarget: target,
    });
  }
  if (reachability === "unknown") {
    return verdict(action, "unknown", "observe", [...reasons, "路径探测在预算内无法确定"], {
      risks,
      missing: ["目标路径可达性"],
      suggestions: [...suggestions, "缩短目标距离或先移动到中间地标"],
      resolvedTarget: target,
    });
  }
  return verdict(action, "allowed", risks.length > 0 ? "avoid" : "proceed", [...reasons, "目标路径可达"], {
    risks,
    suggestions,
    resolvedTarget: target,
  });
}

/** 评估单个动作；结果是建议，不产生世界副作用，技能执行前仍需运行技能自身 preconditions。 */
export async function assessAffordance(
  world: IPerceptionQuery,
  knowledge: AffordanceKnowledge,
  request: AffordanceRequest,
): Promise<AffordanceVerdict> {
  const self = world.self();
  const env = world.env();
  const inv = world.inventory();

  if (self === null) {
    return verdict(request.action, "unknown", "observe", ["缺少新鲜的自身状态"], {
      missing: ["self-state"],
      suggestions: ["重新查询自身状态后再判断"],
    });
  }

  switch (request.action) {
    case "sleep": {
      if (self.isSleeping) return verdict("sleep", "allowed", "proceed", ["当前已经进入睡眠"]);
      if (self.dimension !== "overworld") {
        return verdict("sleep", "blocked", "avoid", ["当前维度无法安全睡眠，使用床会爆炸"], {
          risks: ["床爆炸可能造成致命伤害和地形破坏"],
          suggestions: ["不要激活床，改用安全庇护或等待"],
        });
      }
      if (self.gameMode === "spectator") {
        return verdict("sleep", "blocked", "avoid", ["旁观模式无法使用床"]);
      }
      if (env === null) {
        return verdict("sleep", "unknown", "observe", ["缺少时间和天气观测"], {
          missing: ["environment-state"],
          suggestions: ["刷新环境状态"],
        });
      }
      if (env.phase !== "night" && env.weather !== "thunder") {
        return verdict("sleep", "blocked", "observe", ["当前既不是夜晚也不是雷暴天气"], {
          suggestions: ["等待夜晚或雷暴再睡眠"],
        });
      }
      const nearbyHostiles = world.hostilesNear(SLEEP_HOSTILE_RADIUS);
      if (nearbyHostiles.length > 0) {
        return verdict("sleep", "blocked", "avoid", [SLEEP_HOSTILE_RADIUS + " 格内存在敌对生物"], {
          risks: nearbyHostiles.slice(0, 4).map((hostile) => `${hostile.kind} 距离 ${hostile.distance.toFixed(1)} 格`),
          suggestions: ["先撤离、清除威胁或封闭睡眠区域"],
        });
      }
      const bedLandmark = world.landmark("bed");
      const bed =
        request.target ??
        (bedLandmark?.dimension === self.dimension ? bedLandmark.position : undefined) ??
        world.nearestBlock({ names: [...BED_NAMES] }, 32)?.position;
      if (bed === undefined) {
        return verdict("sleep", "blocked", "observe", ["附近没有已知床或床地标"], {
          missing: ["bed"],
          suggestions: ["放置床或先寻找床"],
        });
      }
      if (request.target !== undefined && !hasObservedBlockAt(world, BED_NAMES, request.target)) {
        return verdict("sleep", "unknown", "observe", ["指定坐标尚未观测到床"], {
          missing: ["bed-at-target"],
          suggestions: ["重新查询床方块或改用已登记床地标"],
          resolvedTarget: request.target,
        });
      }
      return await assessPath(world, "sleep", bed, ["维度、时间和威胁条件允许睡眠"], [], []);
    }

    case "mine": {
      if (self.gameMode === "adventure" || self.gameMode === "spectator") {
        return verdict("mine", "blocked", "avoid", [`${self.gameMode} 模式下不能按普通生存方式挖掘`]);
      }
      if (request.name === undefined) {
        return verdict("mine", "unknown", "observe", ["没有指定目标方块"], {
          missing: ["block-name"],
          suggestions: ["先查询附近目标方块"],
        });
      }
      const block = knowledge.getBlock(request.name);
      if (block === null) return verdict("mine", "blocked", "avoid", [`未知方块：${request.name}`]);
      if (!block.diggable) return verdict("mine", "blocked", "avoid", [`${block.name} 不可挖掘`]);
      const target = request.target ?? world.nearestBlock({ names: [block.name] }, 64)?.position;
      if (target === undefined) {
        return verdict("mine", "blocked", "observe", [`附近未发现 ${block.name}`], {
          suggestions: ["换区域搜索或选择其他资源"],
        });
      }
      if (request.target !== undefined && !hasObservedBlockAt(world, [block.name], request.target)) {
        return verdict("mine", "unknown", "observe", [`指定坐标尚未观测到 ${block.name}`], {
          missing: ["target-block-observation"],
          suggestions: ["重新查询目标方块位置"],
          resolvedTarget: request.target,
        });
      }
      if (self.gameMode !== "creative" && block.harvestTools.length > 0) {
        const available = availableItemNames(inv);
        const accepted = block.harvestTools.filter((tool) => available.has(tool));
        if (accepted.length === 0) {
          return verdict("mine", "blocked", "avoid", [`缺少能正确采集 ${block.name} 的工具`], {
            missing: block.harvestTools,
            risks: ["使用错误工具可能破坏方块但不产生掉落物"],
            suggestions: [`先取得以下任一工具：${block.harvestTools.slice(0, 8).join("、")}`],
            resolvedTarget: target,
          });
        }
      }
      const risks = inv?.freeSlots === 0 ? ["背包已满，掉落物可能无法拾取"] : [];
      return await assessPath(world, "mine", target, [`${block.name} 可挖掘且采集工具满足要求`], risks, []);
    }

    case "place": {
      if (self.gameMode === "adventure" || self.gameMode === "spectator") {
        return verdict("place", "blocked", "avoid", [`${self.gameMode} 模式下不能按普通生存方式放置方块`]);
      }
      if (request.name === undefined) {
        return verdict("place", "unknown", "observe", ["没有指定要放置的方块"], { missing: ["block-name"] });
      }
      const block = knowledge.getBlock(request.name);
      if (block === null) return verdict("place", "blocked", "avoid", [`${request.name} 不是可识别方块`]);
      if ((itemCounts(inv).get(block.name) ?? 0) < 1) {
        return verdict("place", "blocked", "observe", [`背包中没有 ${block.name}`], {
          missing: [block.name],
          suggestions: ["先收集或合成该方块"],
        });
      }
      if (request.target === undefined) {
        return verdict("place", "allowed", "proceed", ["物品与游戏模式满足，具体支撑面由 place.block 技能选择"], {
          suggestions: ["执行前使用 skills.precheck 复核技能参数"],
        });
      }
      return await assessPath(world, "place", request.target, ["背包中有目标方块"], [], ["放置时仍需核验支撑面和碰撞"]);
    }

    case "craft": {
      if (request.name === undefined) {
        return verdict("craft", "unknown", "observe", ["没有指定目标产物"], { missing: ["item-name"] });
      }
      const recipes = knowledge.getRecipe(request.name);
      if (recipes === null || recipes.length === 0) {
        return verdict("craft", "blocked", "avoid", [`${request.name} 没有可用合成配方`]);
      }
      const count = Math.max(1, Math.floor(request.count ?? 1));
      const counts = itemCounts(inv);
      const table = world.nearestBlock({ names: CRAFTING_TABLE_NAMES }, 16);
      let bestMissing: ItemReq[] | null = null;
      let tableOnly = false;
      for (const recipe of recipes) {
        const missing = missingIngredients(recipe, count, counts);
        if (bestMissing === null || missing.length < bestMissing.length) bestMissing = missing;
        if (missing.length > 0) continue;
        if (recipe.requiresTable && table === null) {
          tableOnly = true;
          continue;
        }
        return verdict("craft", "allowed", "proceed", [
          `材料足够合成 ${request.name} ×${count}`,
          recipe.requiresTable ? "附近有工作台" : "可在随身合成格完成",
        ]);
      }
      if (tableOnly) {
        return verdict("craft", "blocked", "observe", ["材料足够，但配方需要工作台"], {
          missing: ["crafting_table"],
          suggestions: ["寻找、放置或返回工作台附近"],
        });
      }
      return verdict("craft", "blocked", "observe", ["当前材料不足"], {
        missing: (bestMissing ?? []).map((item) => `${item.name} x${item.count}`),
        suggestions: ["先收集缺失材料"],
      });
    }

    case "fight": {
      if (self.gameMode === "spectator") return verdict("fight", "blocked", "avoid", ["旁观模式无法攻击实体"]);
      const target = world.nearestEntity({
        ...(request.name !== undefined ? { kinds: [request.name] } : { category: "hostile" as const }),
        maxDist: 32,
      });
      if (target === null) return verdict("fight", "blocked", "observe", ["附近没有匹配的战斗目标"]);
      const hostiles = world.hostilesNear(16);
      const armorPieces = inv === null ? 0 : Object.values(inv.armor).filter((item) => item !== undefined).length;
      const risks: string[] = [];
      if (self.health <= 8) risks.push(`生命值偏低（${self.health}/20）`);
      if (self.food <= 6) risks.push(`饥饿值偏低（${self.food}/20）`);
      if (armorPieces === 0) risks.push("未装备盔甲");
      if (hostiles.length > 1) risks.push(`附近有 ${hostiles.length} 个敌对生物`);
      if (target.aimingAtMe === true) risks.push("目标正在瞄准自己");
      return verdict("fight", "allowed", risks.length > 0 ? "avoid" : "proceed", [`战斗目标 ${target.kind} 距离 ${target.distance.toFixed(1)} 格`], {
        risks,
        suggestions: risks.length > 0 ? ["优先撤退、补给或装备后再战斗"] : [],
        resolvedTarget: target.position,
      });
    }

    case "escape": {
      const hostiles = world.hostilesNear(16);
      const reasons: string[] = [];
      if (self.inLava) reasons.push("当前在岩浆中");
      if (self.inWater && self.air < 120) reasons.push(`水下氧气偏低（${self.air}/300）`);
      if (hostiles.length > 0) reasons.push(`16 格内有 ${hostiles.length} 个敌对生物`);
      if (reasons.length === 0) {
        return verdict("escape", "allowed", "observe", ["当前没有已知紧急危险"], {
          suggestions: ["保持当前策略，出现威胁时再撤离"],
        });
      }
      return verdict("escape", "allowed", "proceed", reasons, {
        suggestions: self.inWater && self.air < 120 ? ["优先使用 survive.surface"] : ["使用 survive.fleeDanger 或 combat.retreat"],
      });
    }

    case "reach": {
      if (request.target === undefined) {
        return verdict("reach", "unknown", "observe", ["没有指定目标坐标"], { missing: ["target"] });
      }
      if (dist(self.position, request.target) <= 1.5) {
        return verdict("reach", "allowed", "proceed", ["已经位于目标附近"], { resolvedTarget: request.target });
      }
      return await assessPath(world, "reach", request.target, ["已取得目标坐标"], [], []);
    }
  }
}

/** 生成每轮快照中的极简即时提示；只列出确定且高价值的动作，不输出泛化噪声。 */
export function summarizeImmediateAffordances(situation: ImmediateAffordanceSituation): string | null {
  const { self, env, inventory, hostiles, bed } = situation;
  if (self === null) return "行动提示: 自身状态未知，先刷新观测";
  const hints: string[] = [];
  if (self.inLava) hints.push("立即脱离岩浆");
  if (self.inWater && self.air < 120) hints.push(`氧气${self.air}/300，立即上浮`);
  if (hostiles.length > 0 && self.health <= 8) hints.push("低生命且附近有敌对生物，优先撤退");
  if (
    env !== null &&
    self.dimension === "overworld" &&
    (env.phase === "night" || env.weather === "thunder") &&
    bed?.dimension === self.dimension &&
    hostiles.every((hostile) => hostile.distance > SLEEP_HOSTILE_RADIUS)
  ) {
    hints.push("睡眠基本条件满足，可用 perception.affordance 复核");
  }
  if (inventory?.freeSlots === 0) hints.push("背包已满，采集前先整理或存放物品");
  return hints.length > 0 ? `行动提示: ${hints.join("；")}` : null;
}
