/**
 * @voxmind/cognition —— 唯一出口。
 * 实现由 Wave D 补齐：createCognition（内部装配 Gatekeeper/主决策/目标栈/工具注册/反射）。
 * @doc docs/03-agents-orchestration.md
 */
export * from "./contracts";
export { createCognition, type CognitionHandle, type CognitionDeps } from "./cognition";
