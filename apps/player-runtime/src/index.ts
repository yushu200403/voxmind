/**
 * @voxmind/player-runtime —— 唯一出口。
 * createPlayerRuntime（单玩家进程装配，全注入可测）+ createProxyRouter（IPC 模型代理路由）。
 * 进程形态入口见 ./main（由 runtime-host fork）。
 * @doc docs/02-architecture.md#25-单个-player-runtime-内部分层
 */
export { createPlayerRuntime } from "./runtime";
export type { PlayerRuntimeDeps, PlayerRuntimeHandle, RuntimeParentLink } from "./runtime";
export { createProxyRouter } from "./proxy-router";
export type { IpcProxyRouter, ProxyRouterDeps } from "./proxy-router";
export { createStatsTracker, STATS_KV_KEY } from "./stats-tracker";
export type { StatsTrackerDeps, StatsTrackerHandle } from "./stats-tracker";
