/**
 * web-ui ↔ control-plane 对齐契约测试：把 apps/web-ui/src/api.ts 实际发出的
 * 请求形状逐字重放（fastify.inject / injectWS），断言事实源 control-plane
 * 接受（2xx）且响应含 UI 归一化层依赖的字段路径。
 * api.ts 若改请求形状，本文件必须同步改——两边不一致即测试红。
 */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseControlCommand,
  parseEnvelope,
  parseRelayToPlayer,
  type Envelope,
} from "@voxmind/protocol";
import {
  TEST_DATA_DIR,
  makeTestEnv,
  playerEnvelope,
  sampleStats,
  statsFromPlayer,
  traceFromPlayer,
  unwrapOk,
  waitFor,
  wrapFromPlayer,
  type TestEnv,
} from "./helpers";

let env: TestEnv;
beforeEach(async () => {
  env = await makeTestEnv();
});
afterEach(async () => {
  await env.close();
});

const JSON_HEADERS = { "content-type": "application/json" };

/** 逐字对应 api.ts api.createPlayer 发出的请求（serverHost/serverPort 平铺、lang 字段名）。 */
async function createViaWebUiShape(name = "Alice"): Promise<{ id: string }> {
  const res = await env.app.inject({
    method: "POST",
    url: "/api/v1/players",
    headers: JSON_HEADERS,
    payload: JSON.stringify({
      name,
      serverHost: "127.0.0.1",
      serverPort: 25565,
      owners: ["Yushu"],
      lang: "zh-CN",
    }),
  });
  if (res.statusCode !== 201) throw new Error(`create failed: ${res.statusCode} ${res.body}`);
  return res.json() as { id: string };
}

/** GET /players 与 /players/:id 的实际响应形状（enrich 输出，UI normalizePlayer 的输入）。 */
interface EnrichedPlayer {
  id: string;
  name: string;
  status: string;
  runtime: {
    state: {
      connection?: string;
      health?: number;
      food?: number;
      currentGoal?: string;
      currentSkill?: string;
    } | null;
    health: unknown;
    lastHeartbeatTs: number | null;
    hostStatus: string | null;
  };
  costLastHour: { inTok: number; outTok: number; usd: number; usdKnown: boolean };
}

/** 给玩家喂一份 state 快照 + 心跳 + 一条成本记录（UI 卡片字段的数据源）。 */
async function seedRuntime(id: string): Promise<void> {
  env.emitFromHost(
    wrapFromPlayer(
      env,
      id,
      playerEnvelope(env, "telemetry", {
        op: "state",
        snapshot: {
          playerId: id,
          connection: "connected",
          health: 18,
          food: 12,
          position: { x: 1, y: 64, z: -3 },
          dimension: "overworld",
          currentGoal: "建一座木屋",
          currentSkill: "collect-wood",
        },
      }),
    ),
  );
  env.emitFromHost(
    wrapFromPlayer(
      env,
      id,
      playerEnvelope(env, "telemetry", {
        op: "heartbeat",
        health: { liveness: true, readiness: true, state: "running" },
      }),
    ),
  );
  await env.stores.costs.append({
    id: "cost-1",
    playerId: id,
    agent: "cognition.decision",
    adapter: "openai-chat-completions",
    endpointId: "fake-ep",
    model: "fake-model",
    inTok: 100,
    cachedTok: 0,
    outTok: 20,
    usd: 0.42,
    ts: env.clock.now(),
  });
}

describe("REST 对齐：web-ui api.ts 请求形状 ↔ control-plane 实际实现", () => {
  it("POST /players：createPlayer 请求体（name/serverHost/serverPort/owners/lang）→ 201 + id/name/status", async () => {
    const res = await env.app.inject({
      method: "POST",
      url: "/api/v1/players",
      headers: JSON_HEADERS,
      payload: JSON.stringify({
        name: "Alice",
        serverHost: "127.0.0.1",
        serverPort: 25565,
        owners: [],
        lang: "zh-CN",
      }),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; name: string; status: string };
    expect(body.id).toBeTruthy();
    expect(body.name).toBe("Alice");
    expect(body.status).toBe("created");
  });

  it("GET /players：{items} 包装；卡片依赖字段在实际路径可取（runtime.state.* / runtime.lastHeartbeatTs / costLastHour.usd）", async () => {
    const { id } = await createViaWebUiShape();
    await seedRuntime(id);

    const res = await env.app.inject({ method: "GET", url: "/api/v1/players" });
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: EnrichedPlayer[] }).items;
    expect(items).toHaveLength(1);
    const p = items[0];
    if (p === undefined) throw new Error("missing item");
    // UI 顶层字段
    expect(p.id).toBe(id);
    expect(p.name).toBe("Alice");
    expect(typeof p.status).toBe("string");
    // 生命/饥饿/目标：normalizePlayer 读 runtime.state
    expect(p.runtime.state?.health).toBe(18);
    expect(p.runtime.state?.food).toBe(12);
    expect(p.runtime.state?.connection).toBe("connected");
    expect(p.runtime.state?.currentGoal).toBe("建一座木屋");
    expect(p.runtime.state?.currentSkill).toBe("collect-wood");
    // 心跳：normalizePlayer 读 runtime.lastHeartbeatTs
    expect(p.runtime.lastHeartbeatTs).toBe(env.clock.now());
    // 每小时成本：normalizePlayer 读 costLastHour.usd（窗口即最近 1 小时）
    expect(p.costLastHour.usd).toBeCloseTo(0.42);
  });

  it("GET /players/:id：单对象无包装，形状与列表元素一致", async () => {
    const { id } = await createViaWebUiShape();
    await seedRuntime(id);
    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${id}` });
    expect(res.statusCode).toBe(200);
    const p = res.json() as EnrichedPlayer;
    expect(p.id).toBe(id);
    expect(p.runtime.state?.health).toBe(18);
    expect(p.costLastHour.usd).toBeCloseTo(0.42);
  });

  it("POST start/stop/restart：无 body → 202 {id,status}", async () => {
    const { id } = await createViaWebUiShape();
    const cases = [
      ["start", "starting"],
      ["stop", "stopping"],
      ["restart", "restarting"],
    ] as const;
    for (const [action, status] of cases) {
      const res = await env.app.inject({ method: "POST", url: `/api/v1/players/${id}/${action}` });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ id, status });
    }
  });

  it("POST command：字段名是 text（服务端转 ControlCommand.nl 下发）；{nl} 形状 → 400", async () => {
    const { id } = await createViaWebUiShape();
    const res = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${id}/command`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ text: "去挖 8 块铁矿" }),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; envelopeId: string };
    expect(body.ok).toBe(true);
    expect(typeof body.envelopeId).toBe("string");
    // 下发链路证明字段转换发生在服务端：relay.inner = ControlCommand{op:'command', nl}
    const relay = unwrapOk(parseRelayToPlayer((env.sentToHost[0] as Envelope).payload));
    const cc = unwrapOk(parseControlCommand(unwrapOk(parseEnvelope(relay.inner)).payload));
    expect(cc).toEqual({ op: "command", nl: "去挖 8 块铁矿" });

    // 旧 web-ui 曾发 {nl}：事实源必须拒绝，钉死字段名
    const bad = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${id}/command`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ nl: "去挖 8 块铁矿" }),
    });
    expect(bad.statusCode).toBe(400);
  });

  it("POST chat：{text} → {ok:true,envelopeId}", async () => {
    const { id } = await createViaWebUiShape();
    const res = await env.app.inject({
      method: "POST",
      url: `/api/v1/players/${id}/chat`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ text: "你好呀" }),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { ok: boolean }).ok).toBe(true);
  });

  it("DELETE /players/:id?purge=true：204 且数据目录一并删除（与 UI 弹窗文案一致）", async () => {
    const { id } = await createViaWebUiShape();
    const dir = join(TEST_DATA_DIR, "players", id);
    expect(env.dirs.has(dir)).toBe(true);
    const res = await env.app.inject({ method: "DELETE", url: `/api/v1/players/${id}?purge=true` });
    expect(res.statusCode).toBe(204);
    expect(env.dirs.has(dir)).toBe(false);
    expect(await env.stores.players.byId(id)).toBeNull();
  });

  it("POST world/disconnect|connect|pause|resume：Content-Type: application/json + body '{}' → 202 {id,action}（前端逐字请求形状）", async () => {
    const { id } = await createViaWebUiShape();
    await env.stores.players.updateStatus(id, "running");
    const cases = [
      ["world/disconnect", "world.disconnect"],
      ["world/connect", "world.connect"],
      ["pause", "pause"],
      ["resume", "resume"],
    ] as const;
    for (const [path, action] of cases) {
      // 逐字对应前端 fetch：POST + content-type: application/json + body '{}'
      const res = await env.app.inject({
        method: "POST",
        url: `/api/v1/players/${id}/${path}`,
        headers: JSON_HEADERS,
        payload: "{}",
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ id, action });
    }
    // 四次控制均已 relay ControlCommand 下发
    const ops = env.sentToHost.map((e) => {
      const relay = unwrapOk(parseRelayToPlayer(e.payload));
      return unwrapOk(parseControlCommand(unwrapOk(parseEnvelope(relay.inner)).payload));
    });
    expect(ops).toEqual([
      { op: "world", action: "disconnect" },
      { op: "world", action: "connect" },
      { op: "lifecycle", action: "pause" },
      { op: "lifecycle", action: "resume" },
    ]);
  });

  it("GET /players/:id/stats：未上报 {stats:null}；上报后 UI 依赖字段路径可取（deaths/playTimeMs/advancements/itemsGained）", async () => {
    const { id } = await createViaWebUiShape();
    const empty = await env.app.inject({ method: "GET", url: `/api/v1/players/${id}/stats` });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ stats: null });

    env.emitFromHost(statsFromPlayer(env, id, sampleStats(env)));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(id)?.stats !== undefined);
    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${id}/stats` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      stats: {
        since: number;
        deaths: number;
        lastDeath?: { ts: number; message?: string };
        advancements: Array<{ id: string; title: string; achievedAt: number }>;
        decisions: number;
        skillsSucceeded: number;
        skillsFailed: number;
        playTimeMs: number;
        distanceTraveled: number;
        itemsGained: Record<string, number>;
      };
    };
    expect(body.stats.deaths).toBe(2);
    expect(body.stats.lastDeath?.message).toBe("被苦力怕炸死");
    expect(body.stats.advancements[0]).toMatchObject({ title: "石器时代" });
    expect(body.stats.decisions).toBe(42);
    expect(body.stats.skillsSucceeded).toBe(17);
    expect(body.stats.skillsFailed).toBe(3);
    expect(body.stats.playTimeMs).toBe(55_000);
    expect(body.stats.distanceTraveled).toBeCloseTo(321.5);
    expect(body.stats.itemsGained["minecraft:oak_log"]).toBe(24);
  });

  it("GET traces：{items} 元素含 id/seq/ts/summary，summary 键（trigger/decision/nextAction）原样透传", async () => {
    const { id } = await createViaWebUiShape();
    env.emitFromHost(
      traceFromPlayer(env, id, 1, {
        trigger: "玩家指令",
        decision: "先撸树",
        nextAction: "collect-wood",
      }),
    );
    await waitFor(() => env.cp.hub.channelSeq(`player:${id}:traces`) === 1);

    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${id}/traces` });
    expect(res.statusCode).toBe(200);
    const items = (
      res.json() as { items: Array<{ id: string; seq: number; ts: number; summary: Record<string, unknown> }> }
    ).items;
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item === undefined) throw new Error("missing trace");
    expect(item.id).toBe(`trace-${id}-1`);
    expect(item.seq).toBe(1);
    expect(typeof item.ts).toBe("number");
    // PlayerDetail summaryText 按这些键取值展示
    expect(item.summary).toMatchObject({
      trigger: "玩家指令",
      decision: "先撸树",
      nextAction: "collect-wood",
    });
  });
});

// ── WS 对齐（injectWS 走真实升级路径）─────────────────────

interface ServerMsg {
  type: string;
  channel?: string;
  seq?: number;
  ts?: number;
  payload?: unknown;
  snapshot?: unknown;
  channels?: Array<{ channel: string; seq: number }>;
  replayed?: number;
}

interface TestWsClient {
  send(data: string): void;
  on(event: string, cb: (data: unknown) => void): void;
  close(): void;
}

async function openWs(): Promise<{ ws: TestWsClient; messages: ServerMsg[] }> {
  const ws = (await env.app.injectWS("/api/v1/ws")) as unknown as TestWsClient;
  const messages: ServerMsg[] = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(String(data)) as ServerMsg);
  });
  return { ws, messages };
}

describe("WS 对齐：web-ui WsClient 消息序列 ↔ control-plane ws.ts 协议", () => {
  it("首次订阅：{type:'subscribe',channels:[state,traces,events]}（PlayerDetail 序列）→ subscribed + event 推送形状", async () => {
    const { id } = await createViaWebUiShape();
    const channels = [`player:${id}:state`, `player:${id}:traces`, `player:${id}:events`];
    const { ws, messages } = await openWs();
    // 逐字对应 WsClient.sendSubscriptions 无 lastSeq 分支
    ws.send(JSON.stringify({ type: "subscribe", channels }));
    await waitFor(() => messages.some((m) => m.type === "subscribed"));

    await seedRuntime(id);
    await waitFor(() => messages.filter((m) => m.type === "event").length >= 2);
    const ev = messages.find((m) => m.type === "event" && m.channel === `player:${id}:state`);
    if (ev === undefined) throw new Error("missing state event");
    // WsClient.handleMessage 依赖的字段：channel/seq/ts/payload
    expect(typeof ev.seq).toBe("number");
    expect(typeof ev.ts).toBe("number");
    // state 频道 payload：{type:'state',snapshot}（normalizeStateSummary 读 snapshot 键）
    const payload = ev.payload as { type: string; snapshot: { health: number; food: number } };
    expect(payload.type).toBe("state");
    expect(payload.snapshot.health).toBe(18);
    expect(payload.snapshot.food).toBe(12);
    ws.close();
  });

  it("traces 频道 payload 键名是 traceSeq/corrId（normalizeTrace 的兼容键）", async () => {
    const { id } = await createViaWebUiShape();
    const ch = `player:${id}:traces`;
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "subscribe", channels: [ch] }));
    await waitFor(() => messages.some((m) => m.type === "subscribed"));

    env.emitFromHost(
      wrapFromPlayer(
        env,
        id,
        playerEnvelope(env, "telemetry", {
          op: "trace",
          item: {
            id: "t-1",
            seq: 1,
            ts: env.clock.now(),
            summary: { trigger: "milestone", decision: "探索", nextAction: "explore" },
            correlationId: "corr-1",
          },
        }),
      ),
    );
    await waitFor(() => messages.some((m) => m.type === "event" && m.channel === ch));
    const ev = messages.find((m) => m.type === "event" && m.channel === ch);
    const payload = ev?.payload as {
      id: string;
      traceSeq: number;
      corrId: string;
      summary: Record<string, unknown>;
    };
    expect(payload.id).toBe("t-1");
    expect(payload.traceSeq).toBe(1); // 不是 seq —— normalizeTrace 必须读 traceSeq
    expect(payload.corrId).toBe("corr-1"); // 不是 correlationId
    expect(payload.summary).toMatchObject({ trigger: "milestone" });
    ws.close();
  });

  it("stats 频道 player:<id>:stats：payload 形如 {op:'stats',stats}，多次上报 seq 递增", async () => {
    const { id } = await createViaWebUiShape();
    const ch = `player:${id}:stats`;
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "subscribe", channels: [ch] }));
    await waitFor(() => messages.some((m) => m.type === "subscribed"));

    env.emitFromHost(statsFromPlayer(env, id, sampleStats(env, { deaths: 1 })));
    env.emitFromHost(statsFromPlayer(env, id, sampleStats(env, { deaths: 2 })));
    await waitFor(() => messages.filter((m) => m.type === "event" && m.channel === ch).length === 2);

    const events = messages.filter((m) => m.type === "event" && m.channel === ch);
    // seq 每频道独立递增
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    // payload 契约：{op:'stats', stats}（UI 直接读 stats 键）
    const payloads = events.map((e) => e.payload as { op: string; stats: { deaths: number } });
    expect(payloads[0]?.op).toBe("stats");
    expect(payloads[0]?.stats.deaths).toBe(1);
    expect(payloads[1]?.stats.deaths).toBe(2);
    ws.close();
  });

  it("断线重连：逐频道 {type:'resume',channel,lastSeq}（WsClient.sendSubscriptions 有 lastSeq 分支）→ 补投 + resumed", async () => {
    const ch = "player:p1:traces";
    for (let i = 1; i <= 5; i++) env.cp.hub.publish(ch, { n: i });

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "resume", channel: ch, lastSeq: 3 }));
    await waitFor(() => messages.some((m) => m.type === "resumed"));

    const events = messages.filter((m) => m.type === "event");
    expect(events.map((e) => e.seq)).toEqual([4, 5]);
    expect(messages.find((m) => m.type === "resumed")?.replayed).toBe(2);
    // resume 同时完成订阅：后续新事件继续到达
    env.cp.hub.publish(ch, { n: 6 });
    await waitFor(() => messages.filter((m) => m.type === "event").length === 3);
    ws.close();
  });

  it("缺口过大：resume → resync_required，形状含 channel/snapshot（WsClient 读 snapshot 键）", async () => {
    const ch = "player:p2:traces";
    for (let i = 1; i <= 205; i++) env.cp.hub.publish(ch, { n: i });

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "resume", channel: ch, lastSeq: 2 }));
    await waitFor(() => messages.some((m) => m.type === "resync_required"));
    const resync = messages.find((m) => m.type === "resync_required");
    if (resync === undefined) throw new Error("missing resync");
    expect(resync.channel).toBe(ch);
    expect(resync.seq).toBe(205);
    expect("snapshot" in resync).toBe(true);
    // 不假装续传
    expect(messages.filter((m) => m.type === "event")).toHaveLength(0);
    ws.close();
  });

  it("服务端只认 subscribe/resume：unsubscribe 消息回 error 且连接不断（web-ui 因此只做本地退订）", async () => {
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "unsubscribe", channels: ["system:health"] }));
    await waitFor(() => messages.some((m) => m.type === "error"));

    // 连接仍可用：随后 subscribe 正常
    ws.send(JSON.stringify({ type: "subscribe", channels: ["system:health"] }));
    await waitFor(() => messages.some((m) => m.type === "subscribed"));
    ws.close();
  });
});
