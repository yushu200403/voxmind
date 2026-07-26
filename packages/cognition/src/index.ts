/**
 * @voxmind/cognition —— 唯一出口。
 * createCognition（内部装配 Gatekeeper/主决策/目标栈/工具注册/反射）。
 * @doc docs/03-agents-orchestration.md
 */
export * from "./contracts";
export { createCognition, type CognitionHandle, type CognitionDeps } from "./cognition";
// 新增导出（契约补充提案：不改动已有签名，只做扩展；供 player-runtime 装配与测试复用）
export { createGoalStack } from "./goal-stack";
export { createDigestBuffer, summarizeEvent } from "./digest";
export { createGatekeeper } from "./gatekeeper";
export { createToolRegistry } from "./tool-registry";
export {
  registerCognitionTools,
  MAIN_BRAIN_TOOL_NAMES,
  RESEARCH_TOOL_NAMES,
  type SkillCtxBase,
} from "./tools";
export { createMainBrain, type MainBrainDeps, type MainBrainHandle } from "./main-brain";
export { runResearchDelegation, ResearchOutputSchema, type DelegationOutcome } from "./delegation";
export { loadPrompts, type PromptAssets } from "./prompts";
