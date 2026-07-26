/**
 * /api/v1/kb：人工知识检索（docs/11.2）——docs.search + facts.exists 联合结果，
 * 便于部署者查证 AI 依据（调试幻觉）。/kb/status 报 KB 版本信息。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiError } from "../shared";
import type { RouteCtx } from "./ctx";

const KbSearchSchema = z.object({
  q: z.string().min(1),
  lang: z.enum(["zh", "en", "auto"]).optional(),
  topK: z.number().int().min(1).max(50).optional(),
});

export function registerKbRoutes(app: FastifyInstance, ctx: RouteCtx): void {
  app.post("/kb/search", async (req, reply) => {
    const body = KbSearchSchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const { q, lang, topK } = body.data;
    const hits = ctx.knowledge.docs.search(q, {
      topK: topK ?? 10,
      ...(lang !== undefined ? { lang } : {}),
    });
    const exists = ctx.knowledge.facts.exists(q);
    return reply.send({ query: q, exists, hits });
  });

  app.get("/kb/status", async (_req, reply) => {
    return reply.send(ctx.knowledge.status());
  });
}
