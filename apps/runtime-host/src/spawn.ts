/**
 * SpawnPlayer 的生产实现：child_process.fork 直跑 TS（ADR-0001，execArgv --import tsx）。
 * execPath 沿用当前进程 Node（绝对路径启动链）；cwd 固定仓库根，保证 tsx 与 workspace 依赖可解析。
 * 已用真实探针验证 fork + '--import tsx' + IPC 往返可用（test/fork-probe.test.ts 保留为回归）。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildHandle, SpawnPlayer } from "./host";

/** apps/runtime-host/src/spawn.ts → 仓库根。 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface RealSpawnOptions {
  /** 仓库根（默认按本文件位置推导）。 */
  repoRoot?: string;
  /** 子进程入口（默认 apps/player-runtime/src/main.ts；探针测试用 fixture 覆盖）。 */
  entryPath?: string;
}

export function createRealSpawnPlayer(opts?: RealSpawnOptions): SpawnPlayer {
  const repoRoot = opts?.repoRoot ?? REPO_ROOT;
  const entryPath = opts?.entryPath ?? path.resolve(repoRoot, "apps/player-runtime/src/main.ts");

  return (playerId, playerDir, configJson): ChildHandle => {
    const cp = fork(entryPath, {
      execArgv: ["--import", "tsx"],
      cwd: repoRoot,
      env: {
        ...process.env,
        VOXMIND_PLAYER_ID: playerId,
        VOXMIND_PLAYER_DIR: playerDir,
        VOXMIND_PLAYER_CONFIG: configJson,
      },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    return {
      send(envelope) {
        if (cp.connected) cp.send(envelope);
      },
      onMessage(cb) {
        cp.on("message", cb);
      },
      kill() {
        cp.kill("SIGKILL");
      },
      onExit(cb) {
        cp.on("exit", (code) => cb(code));
      },
      ...(cp.pid !== undefined ? { pid: cp.pid } : {}),
    };
  };
}
