/**
 * 玩家 CRUD 全流程 + 生命周期命令 + command/chat relay 与 audit 落库 +
 * traces/costs REST 查询（docs/11.2 M1 子集）。
 */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseHostCommand,
  parseRelayToPlayer,
  parseControlCommand,
  parseEnvelope,
  type Envelope,
} from "@voxmind/protocol";
import {
  TEST_DATA_DIR,
  createPlayer,
  makeTestEnv,
  sampleStats,
  statsFromPlayer,
  traceFromPlayer,
  unwrapOk,
  waitFor,
  type TestEnv,
} from "./helpers";

let env: TestEnv;
beforeEach(async () => {
  env = await makeTestEnv();
});
afterEach(async () => {
  await env.close();
});

describe("玩家 CRUD", () => {
  it("POST /players 201：落库、建数据目录、configOverridesJson 含 server 覆盖", async () => {
    const row = await createPlayer(env, {
      name: "Bob",
      serverHost: "mc.example",
      serverPort: 25566,
      owners: ["Yushu"],
      lang: "zh-CN",
      personaStyle: "谨慎",
    });
    expect(row.id).toBeTruthy();
    expect(row.name).toBe("Bob");
    expect(row.status).toBe("created");
    expect(row.serverRef).toBe("mc.example:25566");

    const stored = await env.stores.players.byId(row.id);
    expect(stored?.name).toBe("Bob");
    const overrides = JSON.parse(row.configOverridesJson) as {
      server: { host: string; port: number; username: string };
      player: { owners: string[]; persona: { name: string; style: string } };
    };
    expect(overrides.server).toEqual({ host: "mc.example", port: 25566, username: "Bob" });
    expect(overrides.player.owners).toEqual(["Yushu"]);
    expect(overrides.player.persona.style).toBe("谨慎");

    // 玩家数据目录已建（假文件系统）
    expect(env.dirs.has(join(TEST_DATA_DIR, "players", row.id))).toBe(true);

    // 审计落库
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "player.create")).toBe(true);
  });

  it("POST /players 名称重复 → 409", async () => {
    await createPlayer(env, { name: "Dup" });
    const res = await env.app.inject({
      method: "POST",
      url: "/api/v1/players",
      payload: { name: "Dup", serverHost: "h", serverPort: 1 },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe("player.name-conflict");
  });

  it("POST /players 非法请求体 → 400 统一错误形状", async () => {
    const res = await env.app.inject({
      method: "POST",
      url: "/api/v1/players",
      payload: { name: "", serverHost: "h", serverPort: 0 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("bad-request");
    expect(body.error.message).toBeTruthy();
  });

  it("GET /players 列表带 runtime 与 costLastHour；GET /players/:id 详情；未知 id 404", async () => {
    const row = await createPlayer(env);
    const list = await env.app.inject({ method: "GET", url: "/api/v1/players" });
    expect(list.statusCode).toBe(200);
    const items = (list.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: row.id, name: "Alice" });
    expect(items[0]).toHaveProperty("runtime");
    expect(items[0]).toHaveProperty("costLastHour");

    const detail = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}` });
    expect(detail.statusCode).toBe(200);

    const missing = await env.app.inject({ method: "GET", url: "/api/v1/players/nope" });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe("player.not-found");
  });

  it("PATCH /players/:id：停止态原子更新设置，保留身份并让下次启动使用新地址", async () => {
    const row = await createPlayer(env, {
      name: "Mover",
      serverHost: "old.example",
      serverPort: 25565,
      owners: ["OldOwner"],
      personaStyle: "谨慎",
    });
    await env.stores.players.updateStatus(row.id, "stopped");

    const res = await env.app.inject({
      method: "PATCH",
      url: `/api/v1/players/${row.id}`,
      payload: {
        serverHost: "new.example",
        serverPort: 25570,
        owners: ["Yushu"],
        lang: "en-US",
        personaStyle: "沉稳",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: row.id,
      name: "Mover",
      serverRef: "new.example:25570",
      lang: "en-US",
      status: "stopped",
    });

    const stored = await env.stores.players.byId(row.id);
    expect(stored).toMatchObject({
      id: row.id,
      serverRef: "new.example:25570",
      lang: "en-US",
    });
    expect(JSON.parse(stored?.personaJson ?? "{}")).toMatchObject({
      name: "Mover",
      style: "沉稳",
    });
    expect(JSON.parse(stored?.configOverridesJson ?? "{}")).toMatchObject({
      server: { host: "new.example", port: 25570, username: "Mover" },
      player: {
        owners: ["Yushu"],
        lang: "en-US",
        persona: { name: "Mover", style: "沉稳" },
      },
    });
    expect(env.dirs.has(join(TEST_DATA_DIR, "players", row.id))).toBe(true);

    const start = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/start`,
    });
    expect(start.statusCode).toBe(202);
    const sent = env.sentToHost.at(-1) as Envelope;
    const cmd = unwrapOk(parseHostCommand(sent.payload));
    if (cmd.op !== "host.spawn") throw new Error(`expected host.spawn, got ${cmd.op}`);
    const config = cmd.config as { server: { host: string; port: number } };
    expect(config.server).toMatchObject({ host: "new.example", port: 25570 });

    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((audit) => audit.action === "player.update")).toBe(true);
  });

  it("PATCH /players/:id：运行态拒绝更新，空请求与未知玩家返回统一错误", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const denied = await env.app.inject({
      method: "PATCH",
      url: `/api/v1/players/${row.id}`,
      payload: { serverHost: "new.example" },
    });
    expect(denied.statusCode).toBe(409);
    expect((denied.json() as { error: { code: string } }).error.code).toBe("player.running");
    expect((await env.stores.players.byId(row.id))?.serverRef).toBe(row.serverRef);

    const empty = await env.app.inject({
      method: "PATCH",
      url: `/api/v1/players/${row.id}`,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    expect((empty.json() as { error: { code: string } }).error.code).toBe("bad-request");

    const missing = await env.app.inject({
      method: "PATCH",
      url: "/api/v1/players/nope",
      payload: { lang: "zh-CN" },
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe("player.not-found");
  });

  it("DELETE：running 拒绝 409；stopped 可删；?purge=true 删数据目录", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const denied = await env.app.inject({ method: "DELETE", url: `/api/v1/players/${row.id}` });
    expect(denied.statusCode).toBe(409);

    await env.stores.players.updateStatus(row.id, "stopped");
    const dir = join(TEST_DATA_DIR, "players", row.id);
    expect(env.dirs.has(dir)).toBe(true);
    const okRes = await env.app.inject({
      method: "DELETE",
      url: `/api/v1/players/${row.id}?purge=true`,
    });
    expect(okRes.statusCode).toBe(204);
    expect(await env.stores.players.byId(row.id)).toBeNull();
    expect(env.dirs.has(dir)).toBe(false);

    const missing = await env.app.inject({ method: "DELETE", url: `/api/v1/players/${row.id}` });
    expect(missing.statusCode).toBe(404);
  });
});

describe("生命周期与指令下发", () => {
  it("start 发出 host.spawn：config 合并含玩家 server host/port，playerDir 正确", async () => {
    const row = await createPlayer(env, { name: "Neo", serverHost: "mc.example", serverPort: 25570 });
    const res = await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/start` });
    expect(res.statusCode).toBe(202);

    expect(env.sentToHost).toHaveLength(1);
    const sent = env.sentToHost[0] as Envelope;
    expect(sent.kind).toBe("command");
    const cmd = unwrapOk(parseHostCommand(sent.payload));
    if (cmd.op !== "host.spawn") throw new Error(`expected host.spawn, got ${cmd.op}`);
    expect(cmd.playerId).toBe(row.id);
    expect(cmd.playerDir).toBe(join(TEST_DATA_DIR, "players", row.id));
    const mergedServer = (cmd.config as { server: { host: string; port: number; username: string } })
      .server;
    expect(mergedServer.host).toBe("mc.example");
    expect(mergedServer.port).toBe(25570);
    expect(mergedServer.username).toBe("Neo");
    // 全局配置也在合并结果里（reliability 默认心跳间隔）
    const rel = (cmd.config as { reliability: { heartbeatIntervalMs: number } }).reliability;
    expect(rel.heartbeatIntervalMs).toBe(5000);

    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "player.start")).toBe(true);
  });

  it("stop/restart 发出对应 HostCommand；未知玩家 start → 404", async () => {
    const row = await createPlayer(env);
    await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/stop` });
    await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/restart` });
    const ops = env.sentToHost.map((e) => (e.payload as { op: string }).op);
    expect(ops).toEqual(["host.stop", "host.restart"]);

    const missing = await env.app.inject({ method: "POST", url: "/api/v1/players/ghost/start" });
    expect(missing.statusCode).toBe(404);
  });

  it("command/chat：RelayToPlayer 包裹 ControlCommand 下发 + audit 落库", async () => {
    const row = await createPlayer(env);
    const r1 = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/command`,
      payload: { text: "去挖铁矿" },
    });
    expect(r1.statusCode).toBe(200);
    const r2 = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/chat`,
      payload: { text: "你好呀" },
    });
    expect(r2.statusCode).toBe(200);

    expect(env.sentToHost).toHaveLength(2);
    const relay1 = unwrapOk(parseRelayToPlayer((env.sentToHost[0] as Envelope).payload));
    expect(relay1.playerId).toBe(row.id);
    const inner1 = unwrapOk(parseEnvelope(relay1.inner));
    expect(inner1.kind).toBe("command");
    const cc1 = unwrapOk(parseControlCommand(inner1.payload));
    expect(cc1).toEqual({ op: "command", nl: "去挖铁矿" });

    const relay2 = unwrapOk(parseRelayToPlayer((env.sentToHost[1] as Envelope).payload));
    const cc2 = unwrapOk(parseControlCommand(unwrapOk(parseEnvelope(relay2.inner)).payload));
    expect(cc2).toEqual({ op: "chat", text: "你好呀" });

    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    const actions = audits.map((a) => a.action);
    expect(actions).toContain("player.command");
    expect(actions).toContain("player.chat");
    // 指令原文进审计 detail
    const cmdAudit = audits.find((a) => a.action === "player.command");
    expect(cmdAudit?.detailJson).toContain("去挖铁矿");

    // command 缺 text → 400
    const bad = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/command`,
      payload: {},
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("世界连接 / 暂停恢复控制端点（须 running）", () => {
  /** relay 链路断言：sentToHost[i] = RelayToPlayer{inner: Envelope<command, ControlCommand>}。 */
  function sentControlCommand(index: number, playerId: string): unknown {
    const sent = env.sentToHost[index];
    if (sent === undefined) throw new Error(`no envelope at index ${index}`);
    const relay = unwrapOk(parseRelayToPlayer(sent.payload));
    expect(relay.playerId).toBe(playerId);
    const inner = unwrapOk(parseEnvelope(relay.inner));
    expect(inner.kind).toBe("command");
    return unwrapOk(parseControlCommand(inner.payload));
  }

  it("world/disconnect：202 {id,action:'world.disconnect'} + relay {op:'world',action:'disconnect'} + audit", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const res = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/world/disconnect`,
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ id: row.id, action: "world.disconnect" });
    expect(sentControlCommand(0, row.id)).toEqual({ op: "world", action: "disconnect" });
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "world.disconnect")).toBe(true);
  });

  it("world/connect：202 {id,action:'world.connect'} + relay {op:'world',action:'connect'} + audit", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const res = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/world/connect`,
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ id: row.id, action: "world.connect" });
    expect(sentControlCommand(0, row.id)).toEqual({ op: "world", action: "connect" });
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "world.connect")).toBe(true);
  });

  it("pause：202 {id,action:'pause'} + relay {op:'lifecycle',action:'pause'} + audit player.pause", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const res = await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/pause` });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ id: row.id, action: "pause" });
    expect(sentControlCommand(0, row.id)).toEqual({ op: "lifecycle", action: "pause" });
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "player.pause")).toBe(true);
  });

  it("resume：202 {id,action:'resume'} + relay {op:'lifecycle',action:'resume'} + audit player.resume", async () => {
    const row = await createPlayer(env);
    await env.stores.players.updateStatus(row.id, "running");
    const res = await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/resume` });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ id: row.id, action: "resume" });
    expect(sentControlCommand(0, row.id)).toEqual({ op: "lifecycle", action: "resume" });
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 10 });
    expect(audits.some((a) => a.action === "player.resume")).toBe(true);
  });

  it("非 running（created/stopped）→ 409 {error:{code:'not-running'}}，不下发不审计", async () => {
    const row = await createPlayer(env); // status=created
    const paths = ["world/disconnect", "world/connect", "pause", "resume"];
    for (const p of paths) {
      const res = await env.app.inject({ method: "POST", url: `/api/v1/players/${row.id}/${p}` });
      expect(res.statusCode).toBe(409);
      expect((res.json() as { error: { code: string } }).error.code).toBe("not-running");
    }
    await env.stores.players.updateStatus(row.id, "stopped");
    const res2 = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${row.id}/world/connect`,
    });
    expect(res2.statusCode).toBe(409);
    expect(env.sentToHost).toHaveLength(0);
    const audits = await env.stores.audit.list({ playerId: row.id, limit: 20 });
    expect(audits.map((a) => a.action)).toEqual(["player.create"]);
  });

  it("未知玩家 → 四个端点均 404", async () => {
    const paths = ["world/disconnect", "world/connect", "pause", "resume"];
    for (const p of paths) {
      const res = await env.app.inject({ method: "POST", url: `/api/v1/players/ghost/${p}` });
      expect(res.statusCode).toBe(404);
      expect((res.json() as { error: { code: string } }).error.code).toBe("player.not-found");
    }
    expect(env.sentToHost).toHaveLength(0);
  });
});

describe("stats 遥测摄入与查询", () => {
  it("stats 遥测 → GET /stats 返回同形状；GET /players/:id 的 runtime.stats 同步可见", async () => {
    const row = await createPlayer(env);
    const stats = sampleStats(env);
    env.emitFromHost(statsFromPlayer(env, row.id, stats));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.stats !== undefined);

    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}/stats` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ stats });

    const detail = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}` });
    expect((detail.json() as { runtime: { stats: unknown } }).runtime.stats).toEqual(stats);
  });

  it("Runtime 尚未上报 → {stats:null}；未知玩家 → 404", async () => {
    const row = await createPlayer(env);
    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}/stats` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ stats: null });

    const missing = await env.app.inject({ method: "GET", url: "/api/v1/players/ghost/stats" });
    expect(missing.statusCode).toBe(404);
  });

  it("WS 频道 player:<id>:stats：每次上报 seq 递增，缓存保留最新一份", async () => {
    const row = await createPlayer(env);
    const ch = `player:${row.id}:stats`;
    env.emitFromHost(statsFromPlayer(env, row.id, sampleStats(env, { deaths: 0 })));
    await waitFor(() => env.cp.hub.channelSeq(ch) === 1);
    env.emitFromHost(statsFromPlayer(env, row.id, sampleStats(env, { deaths: 5, decisions: 99 })));
    await waitFor(() => env.cp.hub.channelSeq(ch) === 2);

    const latest = env.cp.orchestrator.runtimeInfo(row.id)?.stats;
    expect(latest?.deaths).toBe(5);
    expect(latest?.decisions).toBe(99);
    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}/stats` });
    expect((res.json() as { stats: { deaths: number } }).stats.deaths).toBe(5);
  });

  it("无效 stats 载荷（缺字段/类型错）被 parse 拒绝丢弃不炸，后续合法上报照常", async () => {
    const row = await createPlayer(env);
    const ch = `player:${row.id}:stats`;
    // 缺 deaths/advancements 等必填字段
    env.emitFromHost(statsFromPlayer(env, row.id, { since: env.clock.now() }));
    // deaths 类型错
    env.emitFromHost(statsFromPlayer(env, row.id, sampleStats(env, { deaths: -1 })));
    // 完全不是对象
    env.emitFromHost(statsFromPlayer(env, row.id, "nonsense"));
    // 三条都应被丢弃：频道无推送、缓存为空
    const good = sampleStats(env);
    env.emitFromHost(statsFromPlayer(env, row.id, good));
    await waitFor(() => env.cp.hub.channelSeq(ch) === 1);
    expect(env.cp.orchestrator.runtimeInfo(row.id)?.stats).toEqual(good);
    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}/stats` });
    expect(res.json()).toEqual({ stats: good });
  });
});

describe("traces / costs REST", () => {
  it("GET traces 分页（limit/beforeSeq）与单条 detail；未知 trace 404", async () => {
    const row = await createPlayer(env);
    for (let i = 1; i <= 5; i++) env.emitFromHost(traceFromPlayer(env, row.id, i));
    await waitFor(() => env.cp.hub.channelSeq(`player:${row.id}:traces`) === 5);

    const page = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/traces?limit=3`,
    });
    expect(page.statusCode).toBe(200);
    const items = (page.json() as { items: Array<{ seq: number; summary: { n: number } }> }).items;
    expect(items.map((t) => t.seq)).toEqual([5, 4, 3]);
    expect(items[0]?.summary.n).toBe(5);

    const older = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/traces?limit=50&beforeSeq=3`,
    });
    expect(
      (older.json() as { items: Array<{ seq: number }> }).items.map((t) => t.seq),
    ).toEqual([2, 1]);

    const detail = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/traces/trace-${row.id}-2`,
    });
    expect(detail.statusCode).toBe(200);
    const d = detail.json() as { detail: { full: string }; summary: { n: number } };
    expect(d.detail.full).toBe("detail-2");
    expect(d.summary.n).toBe(2);

    const missing = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/traces/ghost`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("GET costs 与 token-usage 按窗口聚合", async () => {
    const row = await createPlayer(env);
    const now = env.clock.now();
    await env.stores.costs.append({
      id: "c1",
      playerId: row.id,
      agent: "cognition.decision",
      adapter: "openai-chat-completions",
      endpointId: "fake-ep",
      model: "fake-model",
      inTok: 100,
      cachedTok: 40,
      outTok: 20,
      usd: 0.01,
      ts: now - 10_000,
    });
    await env.stores.costs.append({
      id: "c2",
      playerId: row.id,
      agent: "cognition.decision",
      adapter: "openai-chat-completions",
      endpointId: "fake-ep",
      model: "fake-model",
      inTok: 50,
      cachedTok: 10,
      outTok: 10,
      usd: 0.005,
      ts: now - 7_200_000, // 2 小时前，超出窗口
    });
    const res = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/costs?windowSec=3600`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      windowSec: number;
      inTok: number;
      cachedTok: number;
      outTok: number;
      usd: number;
      usdKnown: boolean;
    };
    expect(body).toMatchObject({
      windowSec: 3600,
      inTok: 100,
      cachedTok: 40,
      outTok: 20,
      usdKnown: true,
    });
    expect(body.usd).toBeCloseTo(0.01);

    const usageRes = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/token-usage`,
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json()).toEqual({
      windows: {
        hour: { cachedInputTokens: 40, uncachedInputTokens: 60, outputTokens: 20 },
        day: { cachedInputTokens: 50, uncachedInputTokens: 100, outputTokens: 30 },
        week: { cachedInputTokens: 50, uncachedInputTokens: 100, outputTokens: 30 },
        total: { cachedInputTokens: 50, uncachedInputTokens: 100, outputTokens: 30 },
      },
    });
  });
});
