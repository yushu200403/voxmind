/**
 * 版本化游戏事实契约（A 层真值的底座）。
 * @doc docs/07-knowledge-base.md#73-结构化事实层aminecraft-data
 */
import type { ItemReq } from "@voxmind/core";

export interface ItemFact {
  id: number;
  name: string;
  displayName: string;
  stackSize: number;
  maxDurability?: number;
}

export interface BlockFact {
  id: number;
  name: string;
  displayName: string;
  hardness?: number;
  /** 需要的最低采集工具（canonical item 名）；空数组 = 徒手可采。 */
  harvestTools?: string[];
  drops: string[];
  diggable: boolean;
}

export interface EntityFact {
  id: number;
  name: string;
  displayName: string;
  kind: "hostile" | "passive" | "neutral" | "player" | "other";
  hp?: number;
}

export interface RecipeFact {
  result: ItemReq;
  ingredients: ItemReq[];
  requiresTable: boolean;
}

export interface SmeltFact {
  input: string;
  output: string;
}

export interface FuelFact {
  name: string;
  burnTicks: number;
}

export interface FoodFact {
  name: string;
  foodPoints: number;
  saturation: number;
}

export interface BiomeFact {
  id: number;
  name: string;
  displayName: string;
  category: string;
  dimension: string;
  temperature: number;
  hasPrecipitation: boolean;
}

export interface CanonicalRef {
  kind: "item" | "block" | "entity";
  name: string;
}

export interface IGameData {
  mcVersion(): string;
  /** 中英名/别名/译名 → canonical 引用；解析失败返回 null。 */
  canonicalize(nameOrAlias: string): CanonicalRef | null;
  exists(name: string): boolean;
  item(name: string): ItemFact | null;
  block(name: string): BlockFact | null;
  entity(name: string): EntityFact | null;
  recipesFor(item: string): RecipeFact[];
  /** 策展补充数据（minecraft-data 无熔炼表）。 */
  smeltingFor(item: string): SmeltFact | null;
  fuels(): FuelFact[];
  food(name: string): FoodFact | null;
  biome(name: string): BiomeFact | null;
  /** 自维护 1.21.1 中文译名；缺失返回 null（显示 canonical id，不编造）。 */
  zhName(name: string): string | null;
  allItemNames(): string[];
}
