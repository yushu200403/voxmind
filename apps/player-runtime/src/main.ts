/**
 * Player Runtime 进程入口（Wave E 实现）。
 * 职责：组装 L0–L7（见 docs/02 · 2.5），经 IPC 与 runtime-host 通信（protocol Envelope），
 * 有序启动（9.9）：Config → 持久层 → 检查点 → KB → 连 MC → 看门狗 → 首轮恢复决策。
 * 环境入参（由 runtime-host 传递）：VOXMIND_PLAYER_ID / VOXMIND_PLAYER_DIR / VOXMIND_PLAYER_CONFIG。
 * 模型调用经内部协议转发给控制面集中 Gateway（8.3.1）；本进程不持有 API Key。
 * 装配与运行逻辑在 ./runtime（全注入可测）；本文件只做平台边界接线。
 * @doc docs/02-architecture.md#25-单个-player-runtime-内部分层
 */
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createIdGenerator, realSleeper, systemClock, systemRng } from "@voxmind/core";
import { loadConfig } from "@voxmind/config";
import { createMineflayerAdapter } from "@voxmind/mc-adapter";
import { openPlayerStores, type PlayerStores } from "@voxmind/persistence";
import type { Envelope } from "@voxmind/protocol";
import { createTelemetry } from "@voxmind/telemetry";
import { createPlayerRuntime } from "./runtime";

/** 优雅关闭上限：9.9 带超时，超时强制退出。 */
const SHUTDOWN_DEADLINE_MS = 8000;
/** apps/player-runtime/src/main.ts → 仓库根（prompts/ 所在）。 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function fatal(message: string): never {
  process.stderr.write(`player-runtime: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const playerId = process.env["VOXMIND_PLAYER_ID"];
  const playerDir = process.env["VOXMIND_PLAYER_DIR"];
  const configJson = process.env["VOXMIND_PLAYER_CONFIG"];
  if (playerId === undefined || playerId === "") {
    fatal("缺少 VOXMIND_PLAYER_ID（必须由 runtime-host fork 注入）");
  }
  if (playerDir === undefined || playerDir === "") {
    fatal("缺少 VOXMIND_PLAYER_DIR（必须由 runtime-host fork 注入）");
  }
  if (configJson === undefined || configJson === "") {
    fatal("缺少 VOXMIND_PLAYER_CONFIG（必须由 runtime-host fork 注入）");
  }

  let overrides: unknown;
  try {
    overrides = JSON.parse(configJson);
  } catch (e) {
    fatal(`VOXMIND_PLAYER_CONFIG 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  const configR = loadConfig({ overrides: [overrides] });
  if (!configR.ok) {
    fatal(`配置校验失败：${configR.error.message}`);
  }
  const config = configR.value;

  const sendFn = process.send?.bind(process);
  if (sendFn === undefined) {
    fatal("无 IPC 通道（必须由 runtime-host fork，不支持直接运行）");
  }

  const clock = systemClock;
  const rng = systemRng();
  const idGen = createIdGenerator(clock, rng, "pr-");
  const { logger } = createTelemetry({
    level: config.current().telemetry.logLevel,
    clock,
    bindings: { module: "player-runtime", playerId },
  });

  let stores: PlayerStores;
  try {
    stores = await openPlayerStores(playerDir);
  } catch (e) {
    fatal(`持久层打开失败（${playerDir}）：${e instanceof Error ? e.message : String(e)}`);
  }

  const runtime = createPlayerRuntime({
    playerId,
    parentLink: {
      send: (envelope: Envelope) => {
        sendFn(envelope);
      },
      onMessage: (cb) => {
        process.on("message", (raw: unknown) => cb(raw));
      },
    },
    adapter: createMineflayerAdapter({ logger, clock, rng }),
    stores,
    config,
    clock,
    rng,
    idGen,
    logger,
    promptsDir: path.resolve(REPO_ROOT, "prompts"),
    playerDir,
    sleeper: realSleeper,
    requestProcessShutdown: shutdown,
  });

  let tickMs = config.current().gatekeeper.schedulerTickMs;
  let interval = setInterval(() => runtime.tick(), tickMs);
  const unsubscribeConfig = config.subscribe((next) => {
    const nextTickMs = next.gatekeeper.schedulerTickMs;
    if (nextTickMs === tickMs) return;
    tickMs = nextTickMs;
    clearInterval(interval);
    interval = setInterval(() => runtime.tick(), tickMs);
  });

  let exiting = false;
  function shutdown(reason: string): void {
    if (exiting) return;
    exiting = true;
    const force = setTimeout(() => {
      logger.error("player-runtime.shutdown-timeout", { reason, deadlineMs: SHUTDOWN_DEADLINE_MS });
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    force.unref();
    void runtime.gracefulShutdown(reason).then(async () => {
      unsubscribeConfig();
      clearInterval(interval);
      try {
        await stores.close();
      } catch (e) {
        logger.warn("player-runtime.stores-close-failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
      process.exit(0);
    });
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // 父进程死亡/通道关闭：不留孤儿进程
  process.on("disconnect", () => shutdown("parent disconnected"));

  await runtime.start();
  logger.info("player-runtime.started", { pid: process.pid });
}

void main();
