/**
 * A 层：结构化事实（docs/07.3）——注入 IGameData 的真值包装，canonicalize 先行、
 * 解析失败一律 not-found，不做模糊补全（反幻觉数据底座）。
 *
 * whatCanCraftFrom：首查时构建「原料名 → 可产物集合」倒排缓存（懒构建，一次遍历全部
 * 物品配方），随后判定候选产物是否存在某条配方原料全部 ⊆ 给定材料集合。
 *
 * requirementsFor：递归展开材料树——每节点记录全部配方分支（recipes 字段），children
 * 沿第一分支展开；path Set 做循环检测（如 iron_ingot ↔ iron_nugget 互为配方）；
 * 无法解析的名字标记 unknown:true（根节点无法解析按契约返回 null）。
 */
import type { IGameData } from "@voxmind/game-data";
import type { ExistsVerdict, IStructuredKB, MaterialTreeNode } from "./contracts";
import type { BiomeFact, BlockRefFact, FoodFact, MobRefFact, RecipeFact, SmeltFact } from "./facts-types";

export function createStructuredKB(gameData: IGameData): IStructuredKB {
  /** 原料 canonical 名 → 以其为原料的产物集合（懒构建）。 */
  let craftIndex: Map<string, Set<string>> | null = null;

  function ensureCraftIndex(): Map<string, Set<string>> {
    if (craftIndex !== null) return craftIndex;
    const index = new Map<string, Set<string>>();
    for (const product of gameData.allItemNames()) {
      for (const recipe of gameData.recipesFor(product)) {
        for (const ing of recipe.ingredients) {
          let set = index.get(ing.name);
          if (set === undefined) {
            set = new Set<string>();
            index.set(ing.name, set);
          }
          set.add(product);
        }
      }
    }
    craftIndex = index;
    return index;
  }

  function exists(name: string): ExistsVerdict {
    const ref = gameData.canonicalize(name);
    if (ref === null) return { exists: false };
    return { exists: true, canonical: ref.name, kind: ref.kind };
  }

  function getItem(
    name: string,
  ): {
    name: string;
    displayName: string;
    zhName?: string;
    stackSize: number;
    maxDurability?: number;
  } | null {
    const fact = gameData.item(name);
    if (fact === null) return null;
    const zh = gameData.zhName(fact.name);
    return {
      name: fact.name,
      displayName: fact.displayName,
      ...(zh !== null ? { zhName: zh } : {}),
      stackSize: fact.stackSize,
      ...(fact.maxDurability !== undefined ? { maxDurability: fact.maxDurability } : {}),
    };
  }

  function getRecipe(item: string): RecipeFact[] | null {
    const recipes = gameData.recipesFor(item);
    if (recipes.length === 0) return null;
    return recipes.map((r) => ({
      result: { ...r.result },
      ingredients: r.ingredients.map((i) => ({ ...i })),
      requiresTable: r.requiresTable,
    }));
  }

  function getBlock(name: string): BlockRefFact | null {
    const fact = gameData.block(name);
    if (fact === null) return null;
    const zh = gameData.zhName(fact.name);
    return {
      name: fact.name,
      displayName: fact.displayName,
      ...(zh !== null ? { zhName: zh } : {}),
      ...(fact.hardness !== undefined ? { hardness: fact.hardness } : {}),
      harvestTools: [...(fact.harvestTools ?? [])],
      drops: [...fact.drops],
      diggable: fact.diggable,
    };
  }

  function getBiome(name: string): BiomeFact | null {
    const fact = gameData.biome(name);
    if (fact === null) return null;
    return {
      name: fact.name,
      displayName: fact.displayName,
      category: fact.category,
      dimension: fact.dimension,
      temperature: fact.temperature,
      hasPrecipitation: fact.hasPrecipitation,
    };
  }

  function getSmelting(item: string): SmeltFact | null {
    const s = gameData.smeltingFor(item);
    return s === null ? null : { input: s.input, output: s.output };
  }

  function getFood(name: string): FoodFact | null {
    const f = gameData.food(name);
    return f === null ? null : { name: f.name, foodPoints: f.foodPoints, saturation: f.saturation };
  }

  function getMob(name: string): MobRefFact | null {
    const e = gameData.entity(name);
    if (e === null) return null;
    return {
      name: e.name,
      displayName: e.displayName,
      kind: e.kind,
      ...(e.hp !== undefined ? { hp: e.hp } : {}),
    };
  }

  function whatCanCraftFrom(items: string[]): string[] {
    const have = new Set<string>();
    for (const it of items) {
      const ref = gameData.canonicalize(it);
      if (ref !== null) have.add(ref.name);
    }
    if (have.size === 0) return [];
    const index = ensureCraftIndex();
    const candidates = new Set<string>();
    for (const name of have) {
      for (const product of index.get(name) ?? []) candidates.add(product);
    }
    const out: string[] = [];
    for (const cand of candidates) {
      const craftable = gameData
        .recipesFor(cand)
        .some((r) => r.ingredients.every((i) => have.has(i.name)));
      if (craftable) out.push(cand);
    }
    return out.sort();
  }

  function buildNode(name: string, count: number, path: ReadonlySet<string>): MaterialTreeNode {
    if (gameData.canonicalize(name) === null) {
      // 理论上配方原料都可解析；此分支覆盖策展/边角数据异常，诚实标记而非丢弃。
      return { item: name, count, recipes: [], children: [], unknown: true };
    }
    const allRecipes = gameData.recipesFor(name);
    const node: MaterialTreeNode = {
      item: name,
      count,
      recipes: allRecipes.map((r) => ({
        ingredients: r.ingredients.map((i) => ({ ...i })),
        requiresTable: r.requiresTable,
      })),
      children: [],
    };
    if (path.has(name)) {
      node.cyclic = true; // 循环处不再展开（如 iron_ingot → iron_nugget → iron_ingot）。
      return node;
    }
    const first = allRecipes[0];
    if (first !== undefined) {
      const crafts = Math.ceil(count / Math.max(1, first.result.count));
      const nextPath = new Set(path);
      nextPath.add(name);
      for (const ing of first.ingredients) {
        node.children.push(buildNode(ing.name, ing.count * crafts, nextPath));
      }
    }
    return node;
  }

  function requirementsFor(item: string, count?: number): MaterialTreeNode | null {
    const ref = gameData.canonicalize(item);
    if (ref === null) return null;
    return buildNode(ref.name, count ?? 1, new Set());
  }

  return {
    exists,
    getItem,
    getBlock,
    getRecipe,
    getSmelting,
    whatCanCraftFrom,
    requirementsFor,
    getMob,
    getBiome,
    getFood,
  };
}
