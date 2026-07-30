/**
 * IGameData 实现：minecraft-data 1.21.1 真值 + 策展补充数据（熔炼/燃料/中文名/实体补充）。
 * 契约见 ./contracts.ts；minecraft-data 加载与实测记录见 ./mcd.ts。
 * @doc docs/07-knowledge-base.md#73-结构化事实层aminecraft-data
 *
 * 名称解析（canonicalize）：精确 canonical 名 → 中文别名表 → displayName 忽略大小写；
 * 全部失败返回 null，不做模糊猜测（docs/07.6 反幻觉闸的数据底座）。
 * 各查询方法内部先 canonicalize，因此中文名/displayName 也可直接查询。
 *
 * smeltingFor(item) 语义：item 先按「产物」匹配（返回策展表中第一条，如 iron_ingot →
 * raw_iron 冶炼）；无产物匹配时按「原料」匹配（如 raw_iron → iron_ingot）。均无则 null。
 */
import type {
  BiomeFact,
  BlockFact,
  CanonicalRef,
  EntityFact,
  FoodFact,
  FuelFact,
  IGameData,
  ItemFact,
  RecipeFact,
  SmeltFact,
} from "./contracts";
import type { ItemReq } from "@voxmind/core";
import { loadMcd, MC_VERSION, type Mcd, type McdRecipe, type McdRecipeItem } from "./mcd";
import { SMELTING } from "./data/smelting";
import { FUELS } from "./data/fuels";
import { ZH_ALIASES } from "./data/zh-aliases";
import { ZH_NAMES } from "./data/zh-names";
import { ENTITY_HP, NEUTRAL_ENTITIES } from "./data/entity-facts";

export function createGameData(): IGameData {
  // 创建即加载并校验（F-08 进程内前半：版本数据缺失立刻失败）。
  const mcd = loadMcd();
  const displayNameIndex = buildDisplayNameIndex(mcd);

  function kindOf(canonical: string): CanonicalRef["kind"] | null {
    // 同名冲突时的优先级：item > block > entity（合成/需求推导以物品为主语）。
    if (mcd.itemsByName[canonical] !== undefined) return "item";
    if (mcd.blocksByName[canonical] !== undefined) return "block";
    if (mcd.entitiesByName[canonical] !== undefined) return "entity";
    return null;
  }

  function canonicalize(nameOrAlias: string): CanonicalRef | null {
    const query = nameOrAlias.trim();
    if (query === "") return null;

    // 1) 精确 canonical 名（含全小写化的宽容匹配，如 "Iron_Pickaxe"）。
    for (const candidate of [query, query.toLowerCase()]) {
      const kind = kindOf(candidate);
      if (kind !== null) return { kind, name: candidate };
    }

    // 2) 中文别名表（标准译名 + 俗称；可携带 kind 覆盖）。
    const target = ZH_ALIASES.get(query);
    if (target !== undefined) {
      if (typeof target === "string") {
        const kind = kindOf(target);
        return kind !== null ? { kind, name: target } : null;
      }
      return { kind: target.kind, name: target.name };
    }

    // 3) displayName 忽略大小写（如 "Iron Pickaxe" / "iron pickaxe"）。
    const byDisplay = displayNameIndex.get(query.toLowerCase());
    if (byDisplay !== undefined) return byDisplay;

    return null; // 不做模糊猜测。
  }

  /** 解析到 canonical 名（不关心 kind），供各查询方法复用。 */
  function resolveName(nameOrAlias: string): string | null {
    return canonicalize(nameOrAlias)?.name ?? null;
  }

  function item(name: string): ItemFact | null {
    const canonical = resolveName(name);
    if (canonical === null) return null;
    const raw = mcd.itemsByName[canonical];
    if (raw === undefined) return null;
    return {
      id: raw.id,
      name: raw.name,
      displayName: raw.displayName,
      stackSize: raw.stackSize,
      ...(raw.maxDurability !== undefined ? { maxDurability: raw.maxDurability } : {}),
    };
  }

  function block(name: string): BlockFact | null {
    const canonical = resolveName(name);
    if (canonical === null) return null;
    const raw = mcd.blocksByName[canonical];
    if (raw === undefined) return null;

    // harvestTools: { "<itemId>": true } → item 名数组；无此字段 = 徒手可采 = 空数组（契约注释）。
    const harvestTools: string[] = [];
    if (raw.harvestTools !== undefined) {
      for (const idKey of Object.keys(raw.harvestTools)) {
        const toolName = mcd.items[Number(idKey)]?.name;
        if (toolName !== undefined) harvestTools.push(toolName);
      }
    }

    // drops: (id | { drop: id | {id, metadata} })[] → item 名数组（未知 id 丢弃，不编造）。
    const drops: string[] = [];
    for (const d of raw.drops) {
      const dropId = typeof d === "number" ? d : typeof d.drop === "number" ? d.drop : d.drop.id;
      const dropName = mcd.items[dropId]?.name;
      if (dropName !== undefined) drops.push(dropName);
    }

    return {
      id: raw.id,
      name: raw.name,
      displayName: raw.displayName,
      ...(raw.hardness !== null && raw.hardness !== undefined ? { hardness: raw.hardness } : {}),
      harvestTools,
      drops,
      diggable: raw.diggable,
    };
  }

  function entity(name: string): EntityFact | null {
    const canonical = resolveName(name);
    if (canonical === null) return null;
    const raw = mcd.entitiesByName[canonical];
    if (raw === undefined) return null;
    const hp = ENTITY_HP[raw.name];
    return {
      id: raw.id,
      name: raw.name,
      displayName: raw.displayName,
      kind: entityKind(raw.name, raw.type, raw.category),
      ...(hp !== undefined ? { hp } : {}),
    };
  }

  function recipesFor(itemName: string): RecipeFact[] {
    const canonical = resolveName(itemName);
    if (canonical === null) return [];
    const resultItem = mcd.itemsByName[canonical];
    if (resultItem === undefined) return [];
    const rawRecipes = mcd.recipes[resultItem.id];
    if (rawRecipes === undefined) return [];

    const facts: RecipeFact[] = [];
    for (const raw of rawRecipes) {
      const fact = toRecipeFact(mcd, raw);
      if (fact !== null) facts.push(fact);
    }
    return facts;
  }

  function smeltingFor(itemName: string): SmeltFact | null {
    const canonical = resolveName(itemName);
    if (canonical === null) return null;
    const byOutput = SMELTING.find((s) => s.output === canonical);
    if (byOutput !== undefined) return { input: byOutput.input, output: byOutput.output };
    const byInput = SMELTING.find((s) => s.input === canonical);
    if (byInput !== undefined) return { input: byInput.input, output: byInput.output };
    return null;
  }

  function food(name: string): FoodFact | null {
    const canonical = resolveName(name);
    if (canonical === null) return null;
    const raw = mcd.foodsByName[canonical];
    if (raw === undefined) return null;
    return { name: raw.name, foodPoints: raw.foodPoints, saturation: raw.saturation };
  }

  function biome(name: string): BiomeFact | null {
    const query = name.trim().toLowerCase().replace(/^minecraft:/, "");
    if (query === "") return null;
    const raw =
      mcd.biomesByName[query] ??
      mcd.biomesArray.find((candidate) => candidate.displayName.toLowerCase() === query);
    if (raw === undefined) return null;
    if (typeof raw.has_precipitation !== "boolean") return null;
    return {
      id: raw.id,
      name: raw.name,
      displayName: raw.displayName,
      category: raw.category,
      dimension: raw.dimension,
      temperature: raw.temperature,
      hasPrecipitation: raw.has_precipitation,
    };
  }

  function zhName(name: string): string | null {
    const direct = ZH_NAMES[name];
    if (direct !== undefined) return direct;
    const canonical = resolveName(name);
    if (canonical === null) return null;
    return ZH_NAMES[canonical] ?? null;
  }

  return {
    // Version.minecraftVersion 在类型上可选，实测 1.21.1 存在；兜底用锁定常量。
    mcVersion: () => mcd.version.minecraftVersion ?? MC_VERSION,
    canonicalize,
    exists: (name) => canonicalize(name) !== null,
    item,
    block,
    entity,
    recipesFor,
    smeltingFor,
    fuels: (): FuelFact[] => FUELS.map((f) => ({ ...f })),
    food,
    biome,
    zhName,
    allItemNames: () => mcd.itemsArray.map((i) => i.name),
  };
}

// ---------------------------------------------------------------------------
// 内部辅助
// ---------------------------------------------------------------------------

function buildDisplayNameIndex(mcd: Mcd): Map<string, CanonicalRef> {
  const index = new Map<string, CanonicalRef>();
  // 先注册 entity/block，后注册 item —— 后写覆盖，实现 item > block > entity 的优先级。
  for (const e of mcd.entitiesArray) {
    index.set(e.displayName.toLowerCase(), { kind: "entity", name: e.name });
  }
  for (const b of mcd.blocksArray) {
    index.set(b.displayName.toLowerCase(), { kind: "block", name: b.name });
  }
  for (const i of mcd.itemsArray) {
    index.set(i.displayName.toLowerCase(), { kind: "item", name: i.name });
  }
  return index;
}

function entityKind(
  name: string,
  type: string,
  category: string | undefined,
): EntityFact["kind"] {
  // 1.21.1 实体数据无 neutral 类型（实测），先查策展中立表。
  if (NEUTRAL_ENTITIES.has(name)) return "neutral";
  if (type === "player") return "player";
  if (type === "hostile") return "hostile";
  if (type === "animal" || type === "passive" || type === "water_creature") return "passive";
  // 类型为 mob/living/other 等笼统值时退回 category（如末影龙 type=mob, category=Hostile mobs）。
  if (category === "Hostile mobs") return "hostile";
  if (category === "Passive mobs") return "passive";
  return "other";
}

/**
 * RecipeItem 归一化：1.21.1 实测只有 number|null 与 {id,count}，
 * 但类型声明允许 [id,meta] / {id,metadata,count}，防御性处理全部形态。
 */
function recipeItemId(ri: McdRecipeItem): number | null {
  if (ri === null || ri === undefined) return null;
  if (typeof ri === "number") return ri;
  if (Array.isArray(ri)) {
    const first = ri[0];
    return typeof first === "number" ? first : null;
  }
  return typeof ri.id === "number" ? ri.id : null;
}

function recipeItemCount(ri: McdRecipeItem): number {
  if (ri !== null && ri !== undefined && !Array.isArray(ri) && typeof ri === "object") {
    return ri.count ?? 1;
  }
  return 1;
}

function toRecipeFact(mcd: Mcd, raw: McdRecipe): RecipeFact | null {
  const counts = new Map<number, number>();
  let shapedRows = 0;
  let shapedCols = 0;

  if ("inShape" in raw) {
    shapedRows = raw.inShape.length;
    for (const row of raw.inShape) {
      shapedCols = Math.max(shapedCols, row.length);
      for (const cell of row) {
        const id = recipeItemId(cell);
        if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
  } else {
    for (const ing of raw.ingredients) {
      const id = recipeItemId(ing);
      if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  const ingredients: ItemReq[] = [];
  let total = 0;
  for (const [id, count] of counts) {
    const name = mcd.items[id]?.name;
    if (name === undefined) return null; // 原料 id 不可解析：整条配方丢弃，不产出半真半假的数据。
    ingredients.push({ name, count });
    total += count;
  }

  const resultId = recipeItemId(raw.result);
  if (resultId === null) return null;
  const resultName = mcd.items[resultId]?.name;
  if (resultName === undefined) return null;

  // 2x2 随身合成格放不下 ⇒ 需要工作台：形状任一维 >2，或原料种类 >4，或总数 >4。
  const requiresTable = shapedRows > 2 || shapedCols > 2 || counts.size > 4 || total > 4;

  return {
    result: { name: resultName, count: recipeItemCount(raw.result) },
    ingredients,
    requiresTable,
  };
}
