/**
 * createControlPlane：REST(/api/v1) + WS(/api/v1/ws) + Orchestrator 组装（全注入可测）。
 * 生产入口 main.ts 负责 fork runtime-host / 打开 SQLite / 组装 gateway 后调用本工厂；
 * 测试用 fastify.inject / injectWS + InMemory stores + 假 hostLink 直接驱动。
 * @doc docs/11-web-ui-api.md#112-后端-apirest
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { apiError, type ControlFs, type ControlPlaneDeps } from "./shared";
import { createOrchestrator, type Orchestrator } from "./orchestrator";
import { createWsHub, type WsHub, type WsSocketLike } from "./ws";
import type { RouteCtx } from "./routes/ctx";
import { registerPlayerRoutes } from "./routes/players";
import { registerKbRoutes } from "./routes/kb";
import { registerConfigRoutes } from "./routes/config";
import { registerSystemRoutes } from "./routes/system";
import { createWebAuth } from "./web-auth";

export interface ControlPlaneHandle {
  fastify: FastifyInstance;
  orchestrator: Orchestrator;
  hub: WsHub;
  /** 监听 config.control.bindHost:apiPort。 */
  start(): Promise<void>;
  stop(): Promise<void>;
}

const nodeFs: ControlFs = {
  mkdirp: (path) => {
    mkdirSync(path, { recursive: true });
  },
  rmrf: (path) => {
    rmSync(path, { recursive: true, force: true });
  },
  exists: (path) => existsSync(path),
};

const STATE_CHANNEL_RE = /^player:(.+):state$/;

export function createControlPlane(deps: ControlPlaneDeps): ControlPlaneHandle {
  const logger = deps.logger.child({ module: "control-plane" });
  const cfs = deps.fs ?? nodeFs;

  // hub 需要 orchestrator 提供 resync 快照，二者相互引用 → 先建 hub，用可变引用取快照
  const orchestratorRef: { current?: Orchestrator } = {};
  const hub = createWsHub({
    clock: deps.clock,
    logger,
    snapshotFor: (channel) => {
      const m = STATE_CHANNEL_RE.exec(channel);
      if (m !== null && m[1] !== undefined && orchestratorRef.current !== undefined) {
        return orchestratorRef.current.runtimeInfo(m[1]) ?? null;
      }
      return null;
    },
  });
  const orchestrator = createOrchestrator({
    config: deps.config,
    stores: deps.stores,
    gateway: deps.gateway,
    hostLink: deps.hostLink,
    hub,
    clock: deps.clock,
    idGen: deps.idGen,
    logger,
  });
  orchestratorRef.current = orchestrator;
  deps.hostLink.onMessage((raw) => {
    orchestrator.handleHostMessage(raw);
  });

  const ctx: RouteCtx = {
    config: deps.config,
    stores: deps.stores,
    gateway: deps.gateway,
    hostLink: deps.hostLink,
    knowledge: deps.knowledge,
    clock: deps.clock,
    idGen: deps.idGen,
    logger,
    cfs,
    hub,
    orchestrator,
    playerDir: (id) => join(deps.config.current().control.dataDir, "players", id),
    audit: async (entry) => {
      await deps.stores.audit.append({
        id: deps.idGen(),
        ...(entry.playerId !== undefined ? { playerId: entry.playerId } : {}),
        actor: "api",
        action: entry.action,
        detailJson: JSON.stringify(entry.detail),
        ts: deps.clock.now(),
      });
    },
  };

  const app = Fastify({ logger: false, trustProxy: deps.webAuth.trustProxy });
  void app.register(fastifyWebsocket);

  void app.register(
    async (api) => {
      const webAuth = createWebAuth(deps.webAuth, deps.clock);
      api.addHook("onRequest", (request, reply, done) => {
        if (!webAuth.authorizeMutation(request, reply)) done();
      });
      webAuth.registerRoutes(api);
      registerSystemRoutes(api, ctx);
      registerPlayerRoutes(api, ctx);
      registerKbRoutes(api, ctx);
      registerConfigRoutes(api, ctx);
      api.get("/ws", { websocket: true }, (socket) => {
        hub.attach(socket as unknown as WsSocketLike);
      });
    },
    { prefix: "/api/v1" },
  );

  if (deps.staticRoot !== undefined) {
    void app.register(fastifyStatic, { root: deps.staticRoot, prefix: "/" });
  }

  app.setNotFoundHandler((req, reply) => {
    // SPA fallback：非 API 的 GET 落到 index.html（仅在托管了 web-ui 构建产物时）
    if (deps.staticRoot !== undefined && req.method === "GET" && !req.url.startsWith("/api/")) {
      return reply.sendFile("index.html");
    }
    return apiError(reply, 404, "not-found", `route ${req.method} ${req.url} not found`);
  });

  app.setErrorHandler((error: unknown, req, reply) => {
    const e = error as { statusCode?: unknown; message?: unknown };
    const statusCode = typeof e.statusCode === "number" ? e.statusCode : 500;
    const message = typeof e.message === "string" ? e.message : String(error);
    if (statusCode >= 500) {
      logger.error("api.unhandled-error", { url: req.url, error: message });
    }
    return apiError(reply, statusCode, statusCode >= 500 ? "internal" : "bad-request", message);
  });

  return {
    fastify: app,
    orchestrator,
    hub,
    async start() {
      const cfg = deps.config.current();
      await app.listen({ host: cfg.control.bindHost, port: cfg.control.apiPort });
      logger.info("control-plane.listening", {
        host: cfg.control.bindHost,
        port: cfg.control.apiPort,
      });
    },
    async stop() {
      await app.close();
      logger.info("control-plane.stopped", {});
    },
  };
}
