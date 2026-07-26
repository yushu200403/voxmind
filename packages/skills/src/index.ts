/**
 * @voxmind/skills —— 唯一出口。
 * 实现由 Wave C 补齐：createSkillRegistry / createSkillEngine / registerBuiltinSkills。
 * @doc docs/05-skills-actions.md
 */
export * from "./contracts";
export { createSkillRegistry, createSkillEngine } from "./engine";
export { registerBuiltinSkills } from "./builtin";
