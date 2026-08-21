/**
 * runtime-host 进程入口。
 * 由 control-plane fork（Node IPC 通道）；无 IPC 通道（直接运行）时打日志退出。
 * 职责：fork/监督多个 player-runtime 子进程（进程级看门狗，9.7）：
 * 心跳监听（缺失 15s 判假死→强杀）、退避重启（RestartTracker）、重启风暴熔断→隔离告警（L4）、
 * 玩家级租约（防双拉起，9.9）、Envelope 消息中继（控制面↔子进程）。
 * 子进程用 tsx 加载 player-runtime/src/main.ts（ADR-0001），execPath 用当前 Node（绝对路径启动链）。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
import process from "node:process";
import { createIdGenerator, systemClock, systemRng, VOXMIND_VERSION } from "@voxmind/core";
import type { Envelope } from "@voxmind/protocol";
import { PROTOCOL_VERSION, makeEnvelope } from "@voxmind/protocol";
import { createTelemetry } from "@voxmind/telemetry";
import type { ParentLink } from "./host";
import { createRuntimeHost } from "./host";
import { createRealSpawnPlayer } from "./spawn";

const TICK_INTERVAL_MS = 1000;
/** 优雅关闭上限：stop 宽限 5s + 余量。 */
const SHUTDOWN_DEADLINE_MS = 7000;

function main(): void {
  const clock = systemClock;
  const { logger } = createTelemetry({
    level: "info",
    clock,
    bindings: { module: "runtime-host" },
  });

  const sendFn = process.send?.bind(process);
  if (sendFn === undefined) {
    logger.error("runtime-host.no-ipc", {
      hint: "runtime-host must be forked by control-plane with an IPC channel",
    });
    process.exitCode = 1;
    return;
  }

  const parentLink: ParentLink = {
    send(envelope: Envelope) {
      // SIGTERM 时控制面可能先关闭 IPC、玩家子进程随后才退出并回报状态。
      // 给 send 提供回调可避免 Node 将 ERR_IPC_CHANNEL_CLOSED 作为未处理 error 抛出。
      if (!process.connected) return;
      try {
        sendFn(envelope, (error) => {
          if (error === null) return;
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ERR_IPC_CHANNEL_CLOSED" && code !== "ERR_IPC_DISCONNECTED") {
            logger.warn("runtime-host.ipc-send-failed", { error: error.message, code });
          }
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ERR_IPC_CHANNEL_CLOSED" && code !== "ERR_IPC_DISCONNECTED") throw error;
      }
    },
    onMessage(cb) {
      process.on("message", (raw: unknown) => cb(raw));
    },
  };

  const idGen = createIdGenerator(clock, systemRng(), "host-");
  const host = createRuntimeHost({
    parentLink,
    spawnPlayer: createRealSpawnPlayer(),
    clock,
    logger,
    idGen,
  });

  // 启动即向控制面握手：/ready 以收到首条合法 envelope 为准翻绿（真机试运行发现的缺口）
  parentLink.send(
    makeEnvelope(
      "handshake",
      { op: "handshake", v: PROTOCOL_VERSION, role: "runtime-host", appVersion: VOXMIND_VERSION },
      { clock, idGen },
    ),
  );

  const interval = setInterval(() => host.tick(), TICK_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("runtime-host.shutdown", { reason });
    host.stop();
    // 继续 tick 驱动宽限强杀；到期后退出。
    setTimeout(() => {
      clearInterval(interval);
      process.exit(0);
    }, SHUTDOWN_DEADLINE_MS).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // 父进程死亡/通道关闭：不留孤儿，全部子进程优雅停止后退出。
  process.on("disconnect", () => shutdown("parent disconnected"));

  logger.info("runtime-host.started", { pid: process.pid });
}

main();
