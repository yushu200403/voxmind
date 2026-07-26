/**
 * @voxmind/runtime-host —— 唯一出口。
 * createRuntimeHost 供测试与控制面内嵌可选；进程形态入口见 ./main。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
export { createRuntimeHost, DEFAULT_RESTART_POLICY } from "./host";
export type {
  ChildHandle,
  ParentLink,
  RestartPolicy,
  RuntimeHost,
  RuntimeHostDeps,
  SpawnPlayer,
} from "./host";
export { createRealSpawnPlayer } from "./spawn";
export type { RealSpawnOptions } from "./spawn";
