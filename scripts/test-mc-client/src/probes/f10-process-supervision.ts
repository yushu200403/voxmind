/**
 * F-10 进程监督（离线可跑）：createRuntimeHost + createRealSpawnPlayer 真实 fork
 * 心跳子进程（src/fixtures/dummy-player.ts），SIGKILL 强杀后断言 host 在退避后
 * respawn 且新代际恢复 running；最后优雅停止全部子进程。证据含重启耗时与状态轨迹。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIdGenerator, systemClock, systemRng, noopLogger } from "@voxmind/core";
import { createRealSpawnPlayer, createRuntimeHost } from "@voxmind/runtime-host";
import type { ChildHandle, ParentLink } from "@voxmind/runtime-host";
import type { ProbeDef, ProbeStatus } from "../probe";

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "dummy-player.ts",
);

const PLAYER_ID = "probe-f10";
const TICK_MS = 50;
const BASE_BACKOFF_MS = 400;
const WAIT_RUNNING_MS = 25_000;
const WAIT_STOPPED_MS = 10_000;

interface StatusEvent {
  status: string;
  detail?: string;
  at: number;
}

export interface F10Outcome {
  status: ProbeStatus;
  evidence: Record<string, unknown>;
}

/** 探针主体独立导出，测试直接调用（不经 CLI）。 */
export async function runF10(opts?: { kills?: number; log?: (m: string) => void }): Promise<F10Outcome> {
  const kills = opts?.kills ?? 1;
  const log = opts?.log ?? ((): void => {});
  const idGen = createIdGenerator(systemClock, systemRng(), "f10-");

  const statusTrail: StatusEvent[] = [];
  const waiters: Array<() => void> = [];
  const notifyWaiters = (): void => {
    // 遍历副本：waiter 命中后会把自己从 waiters 移除
    for (const w of [...waiters]) w();
  };

  let commandCb: ((raw: unknown) => void) | undefined;
  const parentLink: ParentLink = {
    send(envelope) {
      const payload = envelope.payload as { op?: string; status?: string; detail?: string };
      if (payload.op === "host.player-status" && typeof payload.status === "string") {
        statusTrail.push({
          status: payload.status,
          ...(payload.detail !== undefined ? { detail: payload.detail } : {}),
          at: Math.round(performance.now()),
        });
        log(`  F-10 status: ${payload.status}${payload.detail !== undefined ? ` (${payload.detail})` : ""}`);
        notifyWaiters();
      }
    },
    onMessage(cb) {
      commandCb = cb;
    },
  };

  const realSpawn = createRealSpawnPlayer({ entryPath: FIXTURE });
  const spawnedHandles: ChildHandle[] = [];
  const host = createRuntimeHost({
    parentLink,
    spawnPlayer: (playerId, playerDir, configJson) => {
      const handle = realSpawn(playerId, playerDir, configJson);
      spawnedHandles.push(handle);
      return handle;
    },
    clock: systemClock,
    logger: noopLogger,
    idGen,
    restart: {
      baseBackoffMs: BASE_BACKOFF_MS,
      maxBackoffMs: 2_000,
      windowMs: 60_000,
      maxRestartsInWindow: kills + 2,
    },
    stopGraceMs: 3_000,
  });
  const ticker = setInterval(() => host.tick(), TICK_MS);

  /** 等待 statusTrail 从 fromIndex 起出现目标状态。 */
  const waitStatus = (target: string, fromIndex: number, timeoutMs: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const idx = statusTrail.findIndex((e, i) => i >= fromIndex && e.status === target);
        if (idx >= 0) {
          cleanup();
          resolve(idx);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待状态 ${target} 超时（${timeoutMs}ms）；轨迹：${statusTrail.map((e) => e.status).join("→")}`));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        const i = waiters.indexOf(check);
        if (i >= 0) waiters.splice(i, 1);
      };
      waiters.push(check);
      check();
    });

  const respawns: Array<{ kill: number; respawnMs: number; killedPid: number }> = [];
  try {
    if (commandCb === undefined) throw new Error("runtime-host 未注册 parentLink.onMessage");
    const t0 = performance.now();
    commandCb({
      v: 1,
      id: idGen(),
      ts: Date.now(),
      kind: "command",
      payload: {
        op: "host.spawn",
        playerId: PLAYER_ID,
        playerDir: path.join(tmpdir(), "voxmind-f10"),
        config: {},
      },
    });
    let cursor = (await waitStatus("running", 0, WAIT_RUNNING_MS)) + 1;
    const firstSpawnMs = Math.round(performance.now() - t0);

    for (let k = 1; k <= kills; k++) {
      const lastHandle = spawnedHandles[spawnedHandles.length - 1];
      const pid = lastHandle?.pid;
      if (pid === undefined) throw new Error("子进程 pid 不可得，无法强杀");
      const tKill = performance.now();
      process.kill(pid); // Windows 上等效 TerminateProcess（强杀）
      const runningIdx = await waitStatus("running", cursor, WAIT_RUNNING_MS);
      const respawnMs = Math.round(performance.now() - tKill);
      respawns.push({ kill: k, respawnMs, killedPid: pid });
      cursor = runningIdx + 1;
    }

    // 优雅停止
    commandCb({
      v: 1,
      id: idGen(),
      ts: Date.now(),
      kind: "command",
      payload: { op: "host.stop", playerId: PLAYER_ID },
    });
    await waitStatus("stopped", cursor, WAIT_STOPPED_MS);

    const sawCrash = statusTrail.some((e) => e.status === "crashed");
    const sawRestarting = statusTrail.some((e) => e.status === "restarting");
    const pass = respawns.length === kills && sawCrash && sawRestarting;
    return {
      status: pass ? "PASS" : "FAIL",
      evidence: {
        kills,
        spawnsTotal: spawnedHandles.length,
        firstSpawnMs,
        respawns,
        backoffBaseMs: BASE_BACKOFF_MS,
        crashDetected: sawCrash,
        restartingObserved: sawRestarting,
        statusTrail,
        note: "重启风暴熔断（quarantined）与检查点恢复由 runtime-host/player-runtime 单元与集成测试覆盖",
      },
    };
  } catch (e) {
    return {
      status: "FAIL",
      evidence: {
        error: e instanceof Error ? e.message : String(e),
        statusTrail,
        spawnsTotal: spawnedHandles.length,
      },
    };
  } finally {
    clearInterval(ticker);
    host.stop();
    // 兜底清扫：不留孤儿子进程（kill 已退出的进程会抛错，忽略）
    for (const h of spawnedHandles) {
      try {
        h.kill();
      } catch {
        /* already dead */
      }
    }
  }
}

export const probeF10: ProbeDef = {
  id: "F-10",
  title: "runtime-host 进程监督（强杀→退避 respawn）",
  requiresServer: false,
  async run(ctx) {
    return runF10({ kills: ctx.full ? 3 : 1, log: ctx.log });
  },
};
