/**
 * /api/v1/health 与 /api/v1/ready：部署探针（docs/13）。
 * ready 以 runtime-host 链路建立（收到过合法 envelope）为准。
 */
import type { FastifyInstance } from "fastify";
import { apiError } from "../shared";
import type { RouteCtx } from "./ctx";

export function registerSystemRoutes(app: FastifyInstance, ctx: RouteCtx): void {
  app.get("/health", async (_req, reply) => {
    return reply.send({ ok: true });
  });

  app.get("/ready", async (_req, reply) => {
    if (!ctx.orchestrator.isHostReady()) {
      return apiError(reply, 503, "not-ready", "runtime-host link not established");
    }
    return reply.send({ ok: true, hostReady: true });
  });
}
