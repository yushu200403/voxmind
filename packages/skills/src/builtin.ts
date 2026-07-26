/**
 * 占位实现文件：Wave C 在此实现首期技能集（5.5 标 [核心] 的 M1 子集优先）。
 * M1 必需：nav.goto / nav.returnHome / gather.wood / mine.block / craft.item /
 *          survive.eat（含反射版逻辑）/ survive.fleeDanger / combat.retreat /
 *          collect.drops / store.deposit / store.withdraw / smelt.item
 * 每个技能：真实前置校验（hasItems/pathProbe/kb.getRecipe）、可中断（响应 signal）、
 * 执行后核验（如 craft 后重新读背包确认产物增量），失败结构化上报。
 */
import type { ISkillRegistry } from "./contracts";

export function registerBuiltinSkills(_registry: ISkillRegistry): void {
  throw new Error("not implemented: Wave C skills");
}
