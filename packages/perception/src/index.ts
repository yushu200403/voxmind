/**
 * @voxmind/perception —— 唯一出口。
 * @doc docs/04-perception-worldmodel.md
 */
export * from "./contracts";
export { createPerception } from "./perception";
// 供装配、诊断与测试复用的感知基础组件。
export { estimateTokens } from "./projector";
export { INTEREST_BLOCKS, STALE_DEFAULTS } from "./world-model";
export { resolveTuning, type ResolvedTuning } from "./aggregator";
