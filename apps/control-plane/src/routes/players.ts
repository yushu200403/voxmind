/**
 * /api/v1/players：CRUD + 生命周期（start/stop/restart 经 hostLink 发 HostCommand）
 * + command/chat 与世界连接/认知暂停恢复（RelayToPlayer 下发，须 running）
 * + traces/costs/stats 查询。docs/11.2 M1 子集。
 * 状态以 HostEvent 回执为准更新（start 只发 spawn，不直接改 running）。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { deepMerge } from "@voxmind/config";
import type { PlayerRow } from "@voxmind/persistence";
import {
  makeEnvelope,
  type ControlCommand,
  type HostCommand,
  type RelayToPlayer,
} from "@voxmind/protocol";
import { apiError, safeJsonParse } from "../shared";
import type { RouteCtx } from "./ctx";

const CreatePlayerSchema = z.object({
  name: z.string().min(1).max(64),
  serverHost: z.string().min(1),
  serverPort: z.number().int().min(1).max(65535),
  owners: z.array(z.string()).optional(),
  lang: z.string().min(2).optional(),
  personaStyle: z.string().optional(),
});

const UpdatePlayerSchema = z
  .object({
    serverHost: z.string().min(1).optional(),
    serverPort: z.number().int().min(1).max(65535).optional(),
    owners: z.array(z.string()).optional(),
    lang: z.string().min(2).optional(),
    personaStyle: z.string().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "at least one player setting is required",
  });

const TextBodySchema = z.object({ text: z.string().min(1) });

const TracesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  beforeSeq: z.coerce.number().int().min(1).optional(),
});

const CostsQuerySchema = z.object({
  windowSec: z.coerce.number().int().min(1).default(3600),
});

const TOKEN_USAGE_WINDOWS = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
} as const;

const DeleteQuerySchema = z.object({
  purge: z.enum(["true", "false"]).optional(),
});

function tokenUsageBreakdown(sum: {
  inTok: number;
  cachedTok: number;
  outTok: number;
}): {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
} {
  const inputTokens = Math.max(0, sum.inTok);
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, sum.cachedTok));
  return {
    cachedInputTokens,
    uncachedInputTokens: inputTokens - cachedInputTokens,
    outputTokens: Math.max(0, sum.outTok),
  };
}

export function registerPlayerRoutes(app: FastifyInstance, ctx: RouteCtx): void {
  const byIdOr404 = async (
    id: string,
  ): Promise<PlayerRow | null> => ctx.stores.players.byId(id);

  const enrich = async (row: PlayerRow): Promise<Record<string, unknown>> => {
    const rt = ctx.orchestrator.runtimeInfo(row.id);
    const cost = await ctx.stores.costs.sumSince(row.id, ctx.clock.now() - 3_600_000);
    return {
      ...row,
      runtime: {
        state: rt?.state ?? null,
        health: rt?.health ?? null,
        lastHeartbeatTs: rt?.lastHeartbeatTs ?? null,
        hostStatus: rt?.hostStatus ?? null,
        stats: rt?.stats ?? null,
      },
      costLastHour: cost,
    };
  };

  // ── 创建 ────────────────────────────────────────────
  app.post("/players", async (req, reply) => {
    const body = CreatePlayerSchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const b = body.data;

    const existing = await ctx.stores.players.list();
    if (existing.some((p) => p.name === b.name)) {
      return apiError(reply, 409, "player.name-conflict", `player name '${b.name}' already exists`);
    }

    const id = ctx.idGen();
    const persona = {
      name: b.name,
      ...(b.personaStyle !== undefined ? { style: b.personaStyle } : {}),
    };
    const overrides = {
      server: { host: b.serverHost, port: b.serverPort, username: b.name },
      player: {
        ...(b.owners !== undefined ? { owners: b.owners } : {}),
        ...(b.lang !== undefined ? { lang: b.lang } : {}),
        persona,
      },
    };
    const row: PlayerRow = {
      id,
      name: b.name,
      mode: "autonomous",
      serverRef: `${b.serverHost}:${b.serverPort}`,
      personaJson: JSON.stringify(persona),
      lang: b.lang ?? ctx.config.current().player.lang,
      configOverridesJson: JSON.stringify(overrides),
      status: "created",
      createdAt: ctx.clock.now(),
    };
    await ctx.stores.players.create(row);
    ctx.cfs.mkdirp(ctx.playerDir(id));
    await ctx.audit({
      playerId: id,
      action: "player.create",
      detail: { name: b.name, serverRef: row.serverRef },
    });
    return reply.status(201).send(row);
  });

  // ── 查询 ────────────────────────────────────────────
  app.get("/players", async (_req, reply) => {
    const rows = await ctx.stores.players.list();
    const items = await Promise.all(rows.map(enrich));
    return reply.send({ items });
  });

  app.get("/players/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    return reply.send(await enrich(row));
  });

  // ── 更新（停止态生效；保留玩家 ID、目录与历史）────────
  app.patch("/players/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = UpdatePlayerSchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    if (row.status === "running") {
      return apiError(reply, 409, "player.running", "stop the player before updating settings");
    }

    const parsedOverrides = safeJsonParse(row.configOverridesJson);
    const currentOverrides =
      parsedOverrides !== null &&
      typeof parsedOverrides === "object" &&
      !Array.isArray(parsedOverrides)
        ? (parsedOverrides as Record<string, unknown>)
        : {};
    const effective = deepMerge(ctx.config.current(), currentOverrides) as ReturnType<
      typeof ctx.config.current
    >;
    const b = body.data;
    const connectionChanged = b.serverHost !== undefined || b.serverPort !== undefined;
    const nextHost = b.serverHost ?? effective.server.host;
    const nextPort = b.serverPort ?? effective.server.port;

    const overridesPatch: Record<string, unknown> = {};
    if (connectionChanged) {
      overridesPatch["server"] = {
        ...(b.serverHost !== undefined ? { host: b.serverHost } : {}),
        ...(b.serverPort !== undefined ? { port: b.serverPort } : {}),
      };
    }
    const playerPatch: Record<string, unknown> = {};
    if (b.owners !== undefined) playerPatch["owners"] = b.owners;
    if (b.lang !== undefined) playerPatch["lang"] = b.lang;
    if (b.personaStyle !== undefined) playerPatch["persona"] = { style: b.personaStyle };
    if (Object.keys(playerPatch).length > 0) overridesPatch["player"] = playerPatch;

    let nextPersonaJson = row.personaJson;
    if (b.personaStyle !== undefined) {
      const parsedPersona = safeJsonParse(row.personaJson);
      const currentPersona =
        parsedPersona !== null &&
        typeof parsedPersona === "object" &&
        !Array.isArray(parsedPersona)
          ? (parsedPersona as Record<string, unknown>)
          : {};
      nextPersonaJson = JSON.stringify({
        ...currentPersona,
        name: row.name,
        style: b.personaStyle,
      });
    }

    const nextOverrides = deepMerge(currentOverrides, overridesPatch);
    await ctx.stores.players.updateSettings(id, {
      serverRef: `${nextHost}:${nextPort}`,
      personaJson: nextPersonaJson,
      lang: b.lang ?? row.lang,
      configOverridesJson: JSON.stringify(nextOverrides),
    });
    await ctx.audit({
      playerId: id,
      action: "player.update",
      detail: {
        ...(connectionChanged ? { serverRef: `${nextHost}:${nextPort}` } : {}),
        ...(b.owners !== undefined ? { owners: b.owners } : {}),
        ...(b.lang !== undefined ? { lang: b.lang } : {}),
        ...(b.personaStyle !== undefined ? { personaStyle: b.personaStyle } : {}),
      },
    });
    const updated = await byIdOr404(id);
    if (updated === null) {
      return apiError(reply, 404, "player.not-found", `player ${id} not found after update`);
    }
    return reply.send(await enrich(updated));
  });

  // ── 删除（须已停止；?purge=true 连数据目录一起删）────
  app.delete("/players/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = DeleteQuerySchema.safeParse(req.query);
    if (!q.success) return apiError(reply, 400, "bad-request", q.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    if (row.status === "running") {
      return apiError(reply, 409, "player.running", "stop the player before deleting it");
    }
    await ctx.stores.players.delete(id);
    const purge = q.data.purge === "true";
    if (purge) ctx.cfs.rmrf(ctx.playerDir(id));
    await ctx.audit({ playerId: id, action: "player.delete", detail: { purge } });
    return reply.status(204).send();
  });

  // ── 生命周期（发 HostCommand；状态以 HostEvent 回执为准）──
  app.post("/players/:id/start", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const overrides = safeJsonParse(row.configOverridesJson) ?? {};
    const merged = deepMerge(ctx.config.current(), overrides) as Record<string, unknown>;
    const cmd: HostCommand = {
      op: "host.spawn",
      playerId: row.id,
      playerDir: ctx.playerDir(row.id),
      config: merged,
    };
    ctx.hostLink.send(makeEnvelope("command", cmd, { clock: ctx.clock, idGen: ctx.idGen }));
    await ctx.audit({ playerId: id, action: "player.start", detail: { serverRef: row.serverRef } });
    return reply.status(202).send({ id: row.id, status: "starting" });
  });

  app.post("/players/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const cmd: HostCommand = { op: "host.stop", playerId: id };
    ctx.hostLink.send(makeEnvelope("command", cmd, { clock: ctx.clock, idGen: ctx.idGen }));
    await ctx.audit({ playerId: id, action: "player.stop", detail: {} });
    return reply.status(202).send({ id, status: "stopping" });
  });

  app.post("/players/:id/restart", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const cmd: HostCommand = { op: "host.restart", playerId: id };
    ctx.hostLink.send(makeEnvelope("command", cmd, { clock: ctx.clock, idGen: ctx.idGen }));
    await ctx.audit({ playerId: id, action: "player.restart", detail: {} });
    return reply.status(202).send({ id, status: "restarting" });
  });

  // ── 指令 / 对话（RelayToPlayer 包装下发）─────────────
  const relayControl = async (
    id: string,
    command: ControlCommand,
  ): Promise<string> => {
    const inner = makeEnvelope("command", command, { clock: ctx.clock, idGen: ctx.idGen });
    const relay: RelayToPlayer = {
      op: "relay",
      playerId: id,
      inner: inner as unknown as Record<string, unknown>,
    };
    ctx.hostLink.send(makeEnvelope("command", relay, { clock: ctx.clock, idGen: ctx.idGen }));
    return inner.id;
  };

  app.post("/players/:id/command", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = TextBodySchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const envelopeId = await relayControl(id, { op: "command", nl: body.data.text });
    await ctx.audit({ playerId: id, action: "player.command", detail: { text: body.data.text } });
    return reply.send({ ok: true, envelopeId });
  });

  app.post("/players/:id/chat", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = TextBodySchema.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad-request", body.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const envelopeId = await relayControl(id, { op: "chat", text: body.data.text });
    await ctx.audit({ playerId: id, action: "player.chat", detail: { text: body.data.text } });
    return reply.send({ ok: true, envelopeId });
  });

  // ── 世界连接 / 认知暂停恢复（须 running；relay ControlCommand + audit）──
  const registerRunningControl = (
    path: string,
    command: ControlCommand,
    action: string,
    auditAction: string,
  ): void => {
    app.post(path, async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = await byIdOr404(id);
      if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
      if (row.status !== "running") {
        return apiError(
          reply,
          409,
          "not-running",
          `player ${id} is not running (status=${row.status})`,
        );
      }
      const envelopeId = await relayControl(id, command);
      await ctx.audit({ playerId: id, action: auditAction, detail: { envelopeId } });
      return reply.status(202).send({ id, action });
    });
  };

  registerRunningControl(
    "/players/:id/world/disconnect",
    { op: "world", action: "disconnect" },
    "world.disconnect",
    "world.disconnect",
  );
  registerRunningControl(
    "/players/:id/world/connect",
    { op: "world", action: "connect" },
    "world.connect",
    "world.connect",
  );
  registerRunningControl(
    "/players/:id/pause",
    { op: "lifecycle", action: "pause" },
    "pause",
    "player.pause",
  );
  registerRunningControl(
    "/players/:id/resume",
    { op: "lifecycle", action: "resume" },
    "resume",
    "player.resume",
  );

  // ── 统计（orchestrator 内存缓存的最近一份；Runtime 尚未上报 → null）──
  app.get("/players/:id/stats", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    return reply.send({ stats: ctx.orchestrator.runtimeInfo(id)?.stats ?? null });
  });

  // ── 决策追踪 ────────────────────────────────────────
  app.get("/players/:id/traces", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = TracesQuerySchema.safeParse(req.query);
    if (!q.success) return apiError(reply, 400, "bad-request", q.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const rows = await ctx.stores.decisionTraces.listSummaries(id, {
      limit: q.data.limit,
      ...(q.data.beforeSeq !== undefined ? { beforeSeq: q.data.beforeSeq } : {}),
    });
    return reply.send({
      items: rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        ts: r.createdAt,
        summary: safeJsonParse(r.summaryJson),
        ...(r.corrId !== undefined ? { corrId: r.corrId } : {}),
      })),
    });
  });

  app.get("/players/:id/traces/:traceId", async (req, reply) => {
    const { id, traceId } = req.params as { id: string; traceId: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const d = await ctx.stores.decisionTraces.detail(id, traceId);
    if (d === null) return apiError(reply, 404, "trace.not-found", `trace ${traceId} not found`);
    return reply.send({
      id: d.id,
      seq: d.seq,
      ts: d.createdAt,
      summary: safeJsonParse(d.summaryJson),
      detail: safeJsonParse(d.detailJson),
      ...(d.corrId !== undefined ? { corrId: d.corrId } : {}),
    });
  });

  // ── 成本 ────────────────────────────────────────────
  app.get("/players/:id/costs", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = CostsQuerySchema.safeParse(req.query);
    if (!q.success) return apiError(reply, 400, "bad-request", q.error.message);
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const sum = await ctx.stores.costs.sumSince(id, ctx.clock.now() - q.data.windowSec * 1000);
    return reply.send({ windowSec: q.data.windowSec, ...sum });
  });

  app.get("/players/:id/token-usage", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await byIdOr404(id);
    if (row === null) return apiError(reply, 404, "player.not-found", `player ${id} not found`);
    const now = ctx.clock.now();
    const [hour, day, week, total] = await Promise.all([
      ctx.stores.costs.sumSince(id, now - TOKEN_USAGE_WINDOWS.hour),
      ctx.stores.costs.sumSince(id, now - TOKEN_USAGE_WINDOWS.day),
      ctx.stores.costs.sumSince(id, now - TOKEN_USAGE_WINDOWS.week),
      ctx.stores.costs.sumSince(id, 0),
    ]);
    return reply.send({
      windows: {
        hour: tokenUsageBreakdown(hour),
        day: tokenUsageBreakdown(day),
        week: tokenUsageBreakdown(week),
        total: tokenUsageBreakdown(total),
      },
    });
  });
}
