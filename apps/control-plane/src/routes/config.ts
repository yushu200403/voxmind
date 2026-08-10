/**
 * /api/v1/config 与 /api/v1/model/routes：全局配置读写与模型路由热更。
 * GET /config 脱敏 [必须]：model.endpoints 各项只回 baseUrl、apiKeyEnv 名与协议能力，
 * headers（可能被塞密钥）与任何密钥值绝不回传（docs/11.6 / 12.5）。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "@voxmind/config";
import { apiError } from "../shared";
import type { RouteCtx } from "./ctx";

const RoutesPatchSchema = z.object({
  routes: z.record(z.string(), z.unknown()),
});

/** 端点脱敏：保留地址、密钥变量名和非敏感协议能力；删除自定义 headers。 */
export function sanitizeConfig(cfg: AppConfig): Record<string, unknown> {
  const endpoints: Record<
    string,
    {
      baseUrl: string;
      apiKeyEnv?: string;
      capabilities?: AppConfig["model"]["endpoints"][string]["capabilities"];
    }
  > = {};
  for (const [id, ep] of Object.entries(cfg.model.endpoints)) {
    endpoints[id] = {
      baseUrl: ep.baseUrl,
      ...(ep.apiKeyEnv !== undefined ? { apiKeyEnv: ep.apiKeyEnv } : {}),
      ...(ep.capabilities !== undefined ? { capabilities: ep.capabilities } : {}),
    };
  }
  return { ...cfg, model: { ...cfg.model, endpoints } };
}

export function registerConfigRoutes(app: FastifyInstance, ctx: RouteCtx): void {
  app.get("/config", async (_req, reply) => {
    return reply.send(sanitizeConfig(ctx.config.current()));
  });

  app.patch("/config", async (req, reply) => {
    const body = req.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return apiError(reply, 400, "bad-request", "config patch must be a JSON object");
    }
    const r = ctx.config.update(body);
    if (!r.ok) return apiError(reply, 400, r.error.code, r.error.message);
    const changedSections = Object.keys(body)
      .filter((key) => Object.hasOwn(r.value, key))
      .sort();
    await ctx.audit({ action: "config.update", detail: { changedSections } });
    return reply.send(sanitizeConfig(r.value));
  });

  app.patch("/model/routes", async (req, reply) => {
    const body = RoutesPatchSchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const r = ctx.config.update({ model: { routes: body.data.routes } });
    if (!r.ok) return apiError(reply, 400, r.error.code, r.error.message);
    await ctx.audit({
      action: "model.routes-update",
      detail: { routeKeys: Object.keys(body.data.routes) },
    });
    return reply.send({ routes: r.value.model.routes });
  });
}
