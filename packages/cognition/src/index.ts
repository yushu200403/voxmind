/**
 * @voxmind/cognition —— 唯一出口。
 * createCognition（内部装配 Gatekeeper/主决策/目标栈/工具注册/反射）。
 * @doc docs/03-agents-orchestration.md
 */
export * from "./contracts";
export { createCognition, type CognitionHandle, type CognitionDeps } from "./cognition";
// 装配与测试可复用的认知基础组件。
export { createGoalStack } from "./goal-stack";
export { evaluateGoalSuccess, type GoalSuccessEvaluation } from "./goal-success";
export { createDigestBuffer, summarizeEvent } from "./digest";
export { createGatekeeper } from "./gatekeeper";
export {
  createSituationScheduler,
  type DeliveredSituation,
  type SituationScheduler,
} from "./situation-scheduler";
export { createToolRegistry } from "./tool-registry";
export {
  registerCognitionTools,
  MAIN_BRAIN_TOOL_NAMES,
  RESEARCH_TOOL_NAMES,
  type SkillCtxBase,
} from "./tools";
export { createMainBrain, type MainBrainDeps, type MainBrainHandle } from "./main-brain";
export { runResearchDelegation, ResearchOutputSchema, type DelegationOutcome } from "./delegation";
export {
  createReflexPolicyAgent,
  ReflexPolicySchema,
  type ReflexPolicy,
  type ReflexPolicyHandle,
  type ReflexPolicySnapshot,
  type UrgentThreatDecision,
} from "./reflex-policy";
export { loadPrompts, type PromptAssets } from "./prompts";
