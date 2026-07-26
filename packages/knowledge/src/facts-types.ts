/** A 层返回类型（转发 game-data 形状，避免上层直依 game-data）。 */
import type { ItemReq } from "@voxmind/core";

export interface RecipeFact {
  result: ItemReq;
  ingredients: ItemReq[];
  requiresTable: boolean;
}

export interface SmeltFact {
  input: string;
  output: string;
}

export interface FoodFact {
  name: string;
  foodPoints: number;
  saturation: number;
}

export interface MobRefFact {
  name: string;
  displayName: string;
  kind: "hostile" | "passive" | "neutral" | "player" | "other";
  hp?: number;
}
