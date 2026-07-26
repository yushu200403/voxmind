/**
 * 占位实现文件：Wave A 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - Watchdog 用注入 Clock 驱动定时检查（测试可用 ManualClock + 手动 tick()）；
 *  - RecoveryLadder：generic 类按 L1→L2→L3→L4 逐级；model-layer 类直接走 enterModelSafeMode（不计入 L3 重启计数）；
 *  - CheckpointStore 落 persistence.CheckpointRepo（保留最近 N 份）；
 *  - RestartTracker：窗口计数 + 指数退避。
 */
import type { Clock, ILogger } from "@voxmind/core";
import type { CheckpointRepo } from "@voxmind/persistence";
import type {
  ICheckpointStore,
  IHealth,
  IRecoveryLadder,
  IRestartTracker,
  IWatchdog,
  RecoveryActions,
  RestartTrackerOpts,
} from "./contracts";

export function createWatchdog(_opts: { clock: Clock; checkIntervalMs?: number; logger?: ILogger }): IWatchdog & { tick(): void } {
  throw new Error("not implemented: Wave A reliability");
}

export function createRecoveryLadder(_opts: {
  actions: RecoveryActions;
  logger?: ILogger;
  maxL1Attempts?: number;
}): IRecoveryLadder {
  throw new Error("not implemented: Wave A reliability");
}

export function createCheckpointStore(_opts: {
  repo: CheckpointRepo;
  clock: Clock;
  idGen: () => string;
  keepN?: number;
}): ICheckpointStore {
  throw new Error("not implemented: Wave A reliability");
}

export function createRestartTracker(_opts: RestartTrackerOpts): IRestartTracker {
  throw new Error("not implemented: Wave A reliability");
}

export function createHealth(_initialState?: string): IHealth {
  throw new Error("not implemented: Wave A reliability");
}
