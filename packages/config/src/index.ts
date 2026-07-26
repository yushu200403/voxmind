/**
 * @voxmind/config —— 分层配置唯一出口。
 * @doc docs/12-persistence-config.md#124-配置系统分层--校验--热更必须
 */
export * from "./contracts";
export { loadConfig, deepMerge } from "./loader";
