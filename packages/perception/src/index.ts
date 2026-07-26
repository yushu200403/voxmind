/**
 * @voxmind/perception —— 唯一出口。
 * @doc docs/04-perception-worldmodel.md
 */
export * from "./contracts";
export { createPerception } from "./perception";
// 新增导出（契约补充；未改动已有签名）：
export { estimateTokens } from "./projector";
export { INTEREST_BLOCKS, STALE_DEFAULTS } from "./world-model";
export { resolveTuning, type ResolvedTuning } from "./aggregator";
