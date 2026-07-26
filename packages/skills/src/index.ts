/**
 * @voxmind/skills —— 唯一出口。
 * 实现由 Wave C 补齐：createSkillRegistry / createSkillEngine / registerBuiltinSkills。
 * @doc docs/05-skills-actions.md
 */
export * from "./contracts";
export { createSkillRegistry, createSkillEngine, toRegistrable } from "./engine";
export { registerBuiltinSkills, BUILTIN_SKILL_NAMES, LOG_NAMES } from "./builtin";
