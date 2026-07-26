/**
 * runtime-host 核心：玩家子进程监督者（进程级看门狗，docs/09 §9.7）。
 * 全部外部效应注入化（parentLink/spawnPlayer/clock/logger/idGen），
 * 定时逻辑用「到期列表 + tick()」模式，ManualClock 可测；main.ts 里由真 setInterval 驱动 tick()。
 *
 * 职责：
 *  - host.spawn/stop/restart 命令处理（玩家级租约防双拉起，9.9）；
 *  - RelayToPlayer 解包下行、子进程消息包 FromPlayer 上行；
 *  - 心跳监听（缺失超时判假死→强杀→走 crash 重启路径，9.4 最终判据）；
 *  - 崩溃退避重启（RestartTracker）与重启风暴熔断→隔离（L4）。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
import type { Clock, IdGenerator, ILogger } from "@voxmind/core";
import type { Envelope, HostCommand, HostEvent, RelayToPlayer } from "@voxmind/protocol";
import {
  makeEnvelope,
  parseEnvelope,
  parseHandshake,
  parseHostCommand,
  parseRelayToPlayer,
  parseTelemetry,
} from "@voxmind/protocol";
import type { IRestartTracker } from "@voxmind/reliability";
import { createRestartTracker } from "@voxmind/reliability";

// ── 注入接口 ──────────────────────────────────────────

/** 与父进程（控制面）的消息链路。生产 = process.send / process.on('message') 包装。 */
export interface ParentLink {
  send(envelope: Envelope): void;
  onMessage(cb: (raw: unknown) => void): void;
}

/** 一个玩家子进程的句柄。生产实现见 ./spawn；测试用假子进程。 */
export interface ChildHandle {
  send(envelope: Envelope): void;
  onMessage(cb: (raw: unknown) => void): void;
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
  pid?: number;
}

export type SpawnPlayer = (playerId: string, playerDir: string, configJson: string) => ChildHandle;

export interface RestartPolicy {
  windowMs: number;
  maxRestartsInWindow: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_RESTART_POLICY: RestartPolicy = {
  windowMs: 600_000,
  maxRestartsInWindow: 5,
  baseBackoffMs: 1000,
  maxBackoffMs: 60_000,
};

export interface RuntimeHostDeps {
  parentLink: ParentLink;
  spawnPlayer: SpawnPlayer;
  clock: Clock;
  logger: ILogger;
  idGen: IdGenerator;
  restart?: Partial<RestartPolicy>;
  /** 心跳缺失判假死阈值（config.reliability.heartbeatMissTimeoutMs，默认 15000）。 */
  heartbeatMissTimeoutMs?: number;
  /** 优雅停止宽限（默认 5000），超时强杀。 */
  stopGraceMs?: number;
}

export interface RuntimeHost {
  /** 扫描到期定时任务 + 心跳超时（main.ts 里真 setInterval 周期调用；测试手动调用）。 */
  tick(): void;
  /** 全部子进程优雅停止（宽限后强杀仍由 tick() 驱动）。 */
  stop(): void;
  /** 观测辅助：某玩家当前状态（测试/调试用）。 */
  playerStatus(playerId: string): string | undefined;
}

// ── 内部状态 ──────────────────────────────────────────

/** 内部状态含 stopping（HostEvent 枚举无此值，不上报，仅用于租约判定）。 */
type InternalStatus = HostEvent["status"] | "stopping";

const IN_FLIGHT: ReadonlySet<InternalStatus> = new Set([
  "starting",
  "running",
  "stopping",
  "restarting",
]);

interface PlayerEntry {
  playerId: string;
  playerDir: string;
  configJson: string;
  status: InternalStatus;
  child: ChildHandle | undefined;
  /** 单调毫秒；running 期间由 telemetry heartbeat 刷新。 */
  lastHeartbeat: number | undefined;
  tracker: IRestartTracker;
  /** 每次 spawn 递增；旧子进程回调按 epoch 忽略。 */
  epoch: number;
  exited: boolean;
  explicitStop: boolean;
  pendingRestart: boolean;
  /** 心跳超时已判假死并 kill，等待 exit（防重复 kill；crash detail 用）。 */
  presumedDead: boolean;
}

interface DueTask {
  at: number;
  playerId: string;
  epoch: number;
  kind: "kill-grace" | "respawn";
}

// ── 实现 ──────────────────────────────────────────────

export function createRuntimeHost(deps: RuntimeHostDeps): RuntimeHost {
  const { parentLink, spawnPlayer, clock, idGen } = deps;
  const logger = deps.logger.child({ module: "runtime-host" });
  const policy: RestartPolicy = { ...DEFAULT_RESTART_POLICY, ...deps.restart };
  const heartbeatMissTimeoutMs = deps.heartbeatMissTimeoutMs ?? 15_000;
  const stopGraceMs = deps.stopGraceMs ?? 5000;

  const players = new Map<string, PlayerEntry>();
  let tasks: DueTask[] = [];

  const emitStatus = (playerId: string, status: HostEvent["status"], detail?: string): void => {
    const ev: HostEvent = {
      op: "host.player-status",
      playerId,
      status,
      ...(detail !== undefined ? { detail } : {}),
    };
    parentLink.send(makeEnvelope("event", ev, { clock, idGen }));
  };

  const schedule = (task: DueTask): void => {
    tasks.push(task);
  };

  const cancelTasks = (playerId: string, kind?: DueTask["kind"]): void => {
    tasks = tasks.filter(
      (t) => !(t.playerId === playerId && (kind === undefined || t.kind === kind)),
    );
  };

  // ── 子进程生命周期 ─────────────────────────────────

  const doSpawn = (entry: PlayerEntry): void => {
    entry.epoch += 1;
    const epoch = entry.epoch;
    entry.exited = false;
    entry.explicitStop = false;
    entry.pendingRestart = false;
    entry.presumedDead = false;
    entry.lastHeartbeat = undefined;
    let child: ChildHandle;
    try {
      child = spawnPlayer(entry.playerId, entry.playerDir, entry.configJson);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error("host.spawn.failed", { playerId: entry.playerId, error: msg });
      entry.exited = true;
      entry.child = undefined;
      handleCrash(entry, `spawn failed: ${msg}`);
      return;
    }
    entry.child = child;
    entry.status = "starting";
    logger.info("host.player.spawned", {
      playerId: entry.playerId,
      epoch,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
    });
    emitStatus(entry.playerId, "starting");
    child.onMessage((raw) => handleChildMessage(entry, epoch, raw));
    child.onExit((code) => handleExit(entry, epoch, code));
  };

  const markRunning = (entry: PlayerEntry, via: string): void => {
    if (entry.status !== "starting") return;
    entry.status = "running";
    entry.lastHeartbeat = clock.monotonic();
    logger.info("host.player.running", { playerId: entry.playerId, via });
    emitStatus(entry.playerId, "running", `via ${via}`);
  };

  const handleChildMessage = (entry: PlayerEntry, epoch: number, raw: unknown): void => {
    if (entry.epoch !== epoch || entry.exited) return; // 旧代际子进程的迟到消息
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      logger.warn("host.child-message.invalid", {
        playerId: entry.playerId,
        code: parsed.error.code,
      });
      return;
    }
    const env = parsed.value;
    if (env.kind === "handshake") {
      const hs = parseHandshake(env.payload);
      if (!hs.ok) {
        logger.warn("host.child-handshake.invalid", { playerId: entry.playerId });
        return;
      }
      markRunning(entry, "handshake");
    } else if (env.kind === "telemetry") {
      const t = parseTelemetry(env.payload);
      if (!t.ok) {
        logger.warn("host.child-telemetry.invalid", { playerId: entry.playerId });
        return;
      }
      if (t.value.op === "heartbeat") {
        markRunning(entry, "heartbeat");
        entry.lastHeartbeat = clock.monotonic();
      }
    }
    // 全部合法子进程消息包 FromPlayer 上行（外层 kind 沿用 inner kind，控制面按 kind 分派）。
    parentLink.send(
      makeEnvelope(
        env.kind,
        {
          op: "from-player",
          playerId: entry.playerId,
          inner: env as unknown as Record<string, unknown>,
        },
        {
          clock,
          idGen,
          ...(env.correlationId !== undefined ? { correlationId: env.correlationId } : {}),
        },
      ),
    );
  };

  const handleCrash = (entry: PlayerEntry, detail: string): void => {
    entry.status = "crashed";
    logger.warn("host.player.crashed", { playerId: entry.playerId, detail });
    emitStatus(entry.playerId, "crashed", detail);
    const r = entry.tracker.record();
    if (r.verdict === "storm") {
      entry.status = "quarantined";
      logger.error("host.player.quarantined", { playerId: entry.playerId });
      emitStatus(
        entry.playerId,
        "quarantined",
        `restart storm: >${policy.maxRestartsInWindow} restarts in ${policy.windowMs}ms`,
      );
      return;
    }
    entry.status = "restarting";
    emitStatus(entry.playerId, "restarting", `retry in ${r.nextBackoffMs}ms`);
    schedule({
      at: clock.monotonic() + r.nextBackoffMs,
      playerId: entry.playerId,
      epoch: entry.epoch,
      kind: "respawn",
    });
  };

  const handleExit = (entry: PlayerEntry, epoch: number, code: number | null): void => {
    if (entry.epoch !== epoch || entry.exited) return;
    entry.exited = true;
    entry.child = undefined;
    cancelTasks(entry.playerId, "kill-grace");
    logger.info("host.player.exited", { playerId: entry.playerId, code });
    if (entry.explicitStop) {
      if (entry.pendingRestart) {
        emitStatus(entry.playerId, "restarting", "explicit restart");
        doSpawn(entry);
        return;
      }
      entry.status = "stopped";
      emitStatus(entry.playerId, "stopped", `exit code ${String(code)}`);
      return;
    }
    const detail = entry.presumedDead
      ? `heartbeat missing >${heartbeatMissTimeoutMs}ms, presumed dead and killed`
      : `exit code ${String(code)}`;
    handleCrash(entry, detail);
  };

  // ── 命令处理 ───────────────────────────────────────

  const stopChild = (entry: PlayerEntry, pendingRestart: boolean): void => {
    entry.explicitStop = true;
    entry.pendingRestart = pendingRestart;
    entry.status = "stopping";
    entry.child?.send(
      makeEnvelope("command", { op: "lifecycle" as const, action: "stop" as const }, { clock, idGen }),
    );
    schedule({
      at: clock.monotonic() + stopGraceMs,
      playerId: entry.playerId,
      epoch: entry.epoch,
      kind: "kill-grace",
    });
  };

  const handleSpawnCmd = (cmd: Extract<HostCommand, { op: "host.spawn" }>): void => {
    const existing = players.get(cmd.playerId);
    if (existing !== undefined && IN_FLIGHT.has(existing.status)) {
      const reported: HostEvent["status"] =
        existing.status === "stopping" ? "running" : existing.status;
      logger.warn("host.spawn.rejected", { playerId: cmd.playerId, status: existing.status });
      emitStatus(
        cmd.playerId,
        reported,
        `spawn rejected: lease held (player already ${existing.status})`,
      );
      return;
    }
    // 新租约：全新 entry（含全新 RestartTracker——显式重拉视为人工介入，计数清零）。
    const entry: PlayerEntry = {
      playerId: cmd.playerId,
      playerDir: cmd.playerDir,
      configJson: JSON.stringify(cmd.config),
      status: "stopped",
      child: undefined,
      lastHeartbeat: undefined,
      tracker: createRestartTracker({ clock, ...policy }),
      epoch: 0,
      exited: true,
      explicitStop: false,
      pendingRestart: false,
      presumedDead: false,
    };
    players.set(cmd.playerId, entry);
    doSpawn(entry);
  };

  const handleStopCmd = (playerId: string): void => {
    const entry = players.get(playerId);
    if (entry === undefined) {
      logger.warn("host.stop.unknown-player", { playerId });
      return;
    }
    if (entry.status === "restarting") {
      // 显式 stop 取消挂起的自动重启。
      cancelTasks(playerId, "respawn");
      entry.status = "stopped";
      emitStatus(playerId, "stopped", "cancelled pending restart");
      return;
    }
    if (entry.exited || entry.child === undefined) {
      entry.status = "stopped";
      emitStatus(playerId, "stopped", "already stopped");
      return;
    }
    stopChild(entry, false);
  };

  const handleRestartCmd = (playerId: string): void => {
    const entry = players.get(playerId);
    if (entry === undefined) {
      logger.warn("host.restart.unknown-player", { playerId });
      return;
    }
    if (entry.status === "restarting") {
      cancelTasks(playerId, "respawn");
      doSpawn(entry);
      return;
    }
    if (entry.exited || entry.child === undefined) {
      doSpawn(entry);
      return;
    }
    stopChild(entry, true);
  };

  const handleRelay = (relay: RelayToPlayer): void => {
    const entry = players.get(relay.playerId);
    if (entry === undefined || entry.child === undefined || entry.exited) {
      logger.warn("host.relay.unknown-player", { playerId: relay.playerId });
      return;
    }
    const inner = parseEnvelope(relay.inner);
    if (!inner.ok) {
      logger.warn("host.relay.invalid-inner", {
        playerId: relay.playerId,
        code: inner.error.code,
      });
      return;
    }
    entry.child.send(inner.value);
  };

  const handleParentMessage = (raw: unknown): void => {
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      logger.warn("host.parent-message.invalid", { code: parsed.error.code });
      return;
    }
    const env = parsed.value;
    const relay = parseRelayToPlayer(env.payload);
    if (relay.ok) {
      handleRelay(relay.value);
      return;
    }
    if (env.kind === "command") {
      const cmd = parseHostCommand(env.payload);
      if (!cmd.ok) {
        logger.warn("host.command.invalid", { code: cmd.error.code });
        return;
      }
      switch (cmd.value.op) {
        case "host.spawn":
          handleSpawnCmd(cmd.value);
          return;
        case "host.stop":
          handleStopCmd(cmd.value.playerId);
          return;
        case "host.restart":
          handleRestartCmd(cmd.value.playerId);
          return;
      }
    }
    logger.warn("host.parent-message.unhandled", { kind: env.kind });
  };

  parentLink.onMessage(handleParentMessage);

  // ── tick：到期任务 + 心跳监控 ───────────────────────

  const tick = (): void => {
    const now = clock.monotonic();
    const due = tasks.filter((t) => t.at <= now);
    tasks = tasks.filter((t) => t.at > now);
    for (const task of due) {
      const entry = players.get(task.playerId);
      if (entry === undefined || entry.epoch !== task.epoch) continue;
      if (task.kind === "kill-grace") {
        if (!entry.exited && entry.child !== undefined) {
          logger.warn("host.stop.grace-timeout", { playerId: entry.playerId, stopGraceMs });
          entry.child.kill();
        }
      } else if (entry.status === "restarting") {
        doSpawn(entry);
      }
    }
    // 心跳缺失 = 假死最终判据（9.4）：强杀，exit 回调走 crash 重启路径。
    for (const entry of players.values()) {
      if (entry.status !== "running" || entry.presumedDead) continue;
      if (entry.lastHeartbeat === undefined || entry.child === undefined) continue;
      const sinceMs = now - entry.lastHeartbeat;
      if (sinceMs <= heartbeatMissTimeoutMs) continue;
      entry.presumedDead = true;
      logger.warn("host.heartbeat.missing", {
        playerId: entry.playerId,
        sinceMs,
        timeoutMs: heartbeatMissTimeoutMs,
      });
      entry.child.kill();
    }
  };

  return {
    tick,
    stop() {
      logger.info("host.stopping", { players: players.size });
      for (const entry of players.values()) {
        if (entry.status === "restarting") {
          cancelTasks(entry.playerId, "respawn");
          entry.status = "stopped";
          emitStatus(entry.playerId, "stopped", "host shutdown");
          continue;
        }
        if (!entry.exited && entry.child !== undefined && entry.status !== "stopping") {
          stopChild(entry, false);
        }
      }
    },
    playerStatus(playerId) {
      return players.get(playerId)?.status;
    },
  };
}
