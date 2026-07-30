/**
 * control-plane 进程入口（Wave E 实现）。
 * 职责：REST API（/api/v1，见 docs/11.2 M1 子集：players CRUD+启停、command、traces、
 * kb/search、config、model routes、health）+ WS 实时频道（11.3，seq 补投）+
 * Orchestrator（fork runtime-host、遥测聚合）+ 集中 Model Gateway（Runtime 模型请求
 * 经内部协议转发到此，密钥只在这里）+ 控制面 SQLite（players/audit/costs/decision_traces）。
 * 默认绑定 127.0.0.1（11.6）；存在构建产物时托管 web-ui（@fastify/static + SPA fallback）。
 * @doc docs/11-web-ui-api.md
 */
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createIdGenerator, systemClock, systemRng } from "@voxmind/core";
import { loadConfig } from "@voxmind/config";
import { createTelemetry } from "@voxmind/telemetry";
import { openControlStores } from "@voxmind/persistence";
import { createModelGateway } from "@voxmind/model-gateway";
import { createGameData } from "@voxmind/game-data";
import { createKnowledgeBase } from "@voxmind/knowledge";
import { createControlPlane } from "./server";
import { createCostMeterSink } from "./orchestrator";
import { resolveControlPlanePaths } from "./paths";
import { reconcileOrphanedPlayers } from "./reconcile";
import type { HostLink } from "./shared";
import { loadWebAuthConfig } from "./web-auth";

async function main(): Promise<void> {
  const paths = resolveControlPlanePaths(import.meta.url, process.env["VOXMIND_CONFIG"]);
  const cfgResult = loadConfig({
    globalFile: paths.configFile,
  });
  if (!cfgResult.ok) {
    process.stderr.write(
      `[control-plane] config load failed: ${cfgResult.error.code}: ${cfgResult.error.message}\n`,
    );
    process.exit(1);
  }
  const config = cfgResult.value;
  const cfg = config.current();
  const webAuth = loadWebAuthConfig(process.env);

  const clock = systemClock;
  const rng = systemRng();
  const idGen = createIdGenerator(clock, rng, "cp-");
  const telemetry = createTelemetry({
    level: cfg.telemetry.logLevel,
    clock,
    bindings: { module: "control-plane" },
  });
  const logger = telemetry.logger;

  const stores = await openControlStores(join(cfg.control.dataDir, "control", "control.db"));
  const reconciled = await reconcileOrphanedPlayers(stores.players);
  if (reconciled > 0) {
    logger.warn("control-plane.reconciled-orphaned-players", { count: reconciled });
  }
  const gateway = createModelGateway({
    config,
    clock,
    rng,
    logger,
    meterSink: createCostMeterSink({ stores, idGen, logger }),
  });
  const knowledge = createKnowledgeBase({ gameData: createGameData() });
  let shuttingDown = false;

  // fork runtime-host（Node IPC 传 Envelope JSON 对象；子进程 tsx 直跑 TS 源码，ADR-0001）
  const child = fork(paths.hostEntry, [], { execArgv: ["--import", "tsx"] });
  child.on("exit", (code, signal) => {
    logger.error("runtime-host.exited", { code, signal });
    if (!shuttingDown) {
      void reconcileOrphanedPlayers(stores.players)
        .then((count) => {
          if (count > 0) logger.warn("control-plane.reconciled-after-host-exit", { count });
        })
        .catch((e: unknown) => {
          logger.error("control-plane.reconcile-after-host-exit-failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        });
    }
  });
  child.on("error", (e) => {
    logger.error("runtime-host.error", { error: e.message });
  });
  const hostLink: HostLink = {
    send: (env) => {
      if (child.connected) {
        child.send(env);
      } else {
        logger.warn("host-link.send-dropped", { kind: env.kind });
      }
    },
    onMessage: (cb) => {
      child.on("message", cb);
    },
  };

  const staticRoot = paths.staticRoot;
  const hasWebUi = existsSync(join(staticRoot, "index.html"));
  const cp = createControlPlane({
    config,
    stores,
    gateway,
    hostLink,
    knowledge,
    clock,
    idGen,
    logger,
    webAuth,
    ...(hasWebUi ? { staticRoot } : {}),
  });

  const shutdown = (sig: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("control-plane.shutdown", { sig });
    void (async () => {
      try {
        await cp.stop();
      } catch (e) {
        logger.warn("shutdown.server-close-failed", { error: String(e) });
      }
      try {
        child.kill();
      } catch (e) {
        logger.warn("shutdown.host-kill-failed", { error: String(e) });
      }
      try {
        await reconcileOrphanedPlayers(stores.players);
      } catch (e) {
        logger.warn("shutdown.reconcile-failed", { error: String(e) });
      }
      try {
        await stores.close();
      } catch (e) {
        logger.warn("shutdown.stores-close-failed", { error: String(e) });
      }
      process.exit(0);
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await cp.start();
  logger.info("control-plane.started", {
    host: cfg.control.bindHost,
    port: cfg.control.apiPort,
    webUi: hasWebUi,
  });
}

void main().catch((e: unknown) => {
  process.stderr.write(
    `[control-plane] fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  process.exit(1);
});
