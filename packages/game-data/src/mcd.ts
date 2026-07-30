/**
 * minecraft-data 的唯一加载点（全仓其余代码禁止直接 import minecraft-data）。
 * 启动即校验可加载（F-08 进程内前半）：版本数据缺失时立刻 throw，不带病运行。
 * @doc docs/07-knowledge-base.md#73-结构化事实层aminecraft-data
 *
 * 实测记录（minecraft-data 3.111.0，Node 24 ESM，2026-07 本机）：
 * - ESM 下 `import minecraftData from "minecraft-data"` 的 default 即工厂函数（CJS 互操作）。
 * - mcd.recipes 是 { [resultItemId: number]: Recipe[] }；1.21.1 数据里 inShape 单元格为
 *   number|null，ingredients 为 number[]，result 为 { id, count }（类型声明还允许
 *   [id,meta] / {id,metadata,count} 形态，转换代码需防御性归一化）。
 * - block.harvestTools 是 { "<itemId>": true }（键是字符串形式的物品 id）；block.drops 是物品 id 数组。
 * - 1.21.1 实体数据无 hp 字段；type 取值 mob/other/animal/living/projectile/ambient/
 *   hostile/water_creature/passive/player，另有 category（"Hostile mobs" 等）。
 * - foodsByName 含 foodPoints / saturation；language 仅 en_us（键如 item.minecraft.iron_pickaxe）。
 * - biomesByName 含 displayName/category/dimension/temperature/has_precipitation。
 */
import minecraftData from "minecraft-data";

export const MC_VERSION = "1.21.1";

export type Mcd = minecraftData.IndexedData;
export type McdRecipe = minecraftData.Recipe;
export type McdRecipeItem = minecraftData.RecipeItem;

let cached: Mcd | null = null;

export function loadMcd(): Mcd {
  if (cached === null) {
    const data = minecraftData(MC_VERSION);
    // 类型上不可为空，但版本数据缺失时运行时会返回 null——启动即失败，禁止静默降级。
    if (data == null) {
      throw new Error(`minecraft-data: version ${MC_VERSION} not available`);
    }
    cached = data;
  }
  return cached;
}
