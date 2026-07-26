/**
 * WS 实时频道（docs/11.3）：subscribe 推送 seq 递增；resume 环形缓存内补投；
 * 缓存已淘汰 → resync_required + 当前快照；state 频道快照来自 orchestrator 缓存。
 * 经 fastify.injectWS 走真实 WS 升级路径。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPlayer,
  makeTestEnv,
  playerEnvelope,
  traceFromPlayer,
  waitFor,
  wrapFromPlayer,
  type TestEnv,
} from "./helpers";

/** 最小 WS 客户端面（injectWS 返回的 ws socket 结构兼容）。 */
interface TestWsClient {
  send(data: string): void;
  on(event: string, cb: (data: unknown) => void): void;
  close(): void;
  terminate(): void;
}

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

let env: TestEnv;
beforeEach(async () => {
  env = await makeTestEnv();
});
afterEach(async () => {
  await env.close();
});

async function openWs(): Promise<{ ws: TestWsClient; messages: ServerMsg[] }> {
  const ws = (await env.app.injectWS("/api/v1/ws")) as unknown as TestWsClient;
  const messages: ServerMsg[] = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(String(data)) as ServerMsg);
  });
  return { ws, messages };
}

function subscribe(ws: TestWsClient, channels: string[]): void {
  ws.send(JSON.stringify({ type: "subscribe", channels }));
}

describe("WS subscribe / 推送", () => {
  it("订阅 traces 频道：trace 摄入后收到 event，seq 从 1 递增", async () => {
    const row = await createPlayer(env);
    const ch = `player:${row.id}:traces`;
    const { ws, messages } = await openWs();
    subscribe(ws, [ch]);
    await waitFor(() => messages.some((m) => m.type === "subscribed"));

    env.emitFromHost(traceFromPlayer(env, row.id, 1));
    env.emitFromHost(traceFromPlayer(env, row.id, 2));
    await waitFor(() => messages.filter((m) => m.type === "event").length === 2);

    const events = messages.filter((m) => m.type === "event");
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(events[0]?.channel).toBe(ch);
    const payload = events[0]?.payload as { id: string; summary: { n: number } };
    expect(payload.id).toBe(`trace-${row.id}-1`);
    expect(payload.summary.n).toBe(1);
    ws.close();
  });

  it("非法客户端消息回 error 不断连；未订阅频道不收推送", async () => {
    const row = await createPlayer(env);
    const { ws, messages } = await openWs();
    ws.send("not json{{{");
    await waitFor(() => messages.some((m) => m.type === "error"));

    subscribe(ws, ["system:health"]);
    await waitFor(() => messages.some((m) => m.type === "subscribed"));
    // 推到未订阅的频道 → 不应收到（首条 host 消息会触发已订阅的 system:health 推送，属预期）
    env.emitFromHost(traceFromPlayer(env, row.id, 1));
    await waitFor(() => env.cp.hub.channelSeq(`player:${row.id}:traces`) === 1);
    const traceEvents = messages.filter(
      (m) => m.type === "event" && m.channel === `player:${row.id}:traces`,
    );
    expect(traceEvents).toHaveLength(0);
    expect(
      messages.some((m) => m.type === "event" && m.channel === "system:health"),
    ).toBe(true);
    ws.close();
  });
});

describe("WS resume / resync", () => {
  it("resume 在缓存窗口内 → 无缝补投缺失事件", async () => {
    const ch = "player:p1:traces";
    // 直接经 hub 发布（resume 语义与来源无关）
    for (let i = 1; i <= 5; i++) env.cp.hub.publish(ch, { n: i });

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "resume", channel: ch, lastSeq: 3 }));
    await waitFor(() => messages.some((m) => m.type === "resumed"));

    const events = messages.filter((m) => m.type === "event");
    expect(events.map((e) => e.seq)).toEqual([4, 5]);
    expect(events.map((e) => (e.payload as { n: number }).n)).toEqual([4, 5]);
    const resumed = messages.find((m) => m.type === "resumed");
    expect(resumed?.replayed).toBe(2);
    // 续传后新事件继续到达
    env.cp.hub.publish(ch, { n: 6 });
    await waitFor(() => messages.filter((m) => m.type === "event").length === 3);
    ws.close();
  });

  it("缓存已淘汰（>200 条缺口）→ resync_required + 当前 seq", async () => {
    const ch = "player:p2:traces";
    for (let i = 1; i <= 205; i++) env.cp.hub.publish(ch, { n: i });

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "resume", channel: ch, lastSeq: 2 }));
    await waitFor(() => messages.some((m) => m.type === "resync_required"));

    const resync = messages.find((m) => m.type === "resync_required");
    expect(resync?.channel).toBe(ch);
    expect(resync?.seq).toBe(205);
    // 不允许假装续传：没有任何补投 event
    expect(messages.filter((m) => m.type === "event")).toHaveLength(0);
    ws.close();
  });

  it("state 频道 resync 快照来自 orchestrator 内存缓存", async () => {
    const row = await createPlayer(env);
    const ch = `player:${row.id}:state`;
    // 先积累 201+ 条 state 推送把缓存挤出窗口
    for (let i = 1; i <= 201; i++) {
      env.emitFromHost(
        wrapFromPlayer(
          env,
          row.id,
          playerEnvelope(env, "telemetry", {
            op: "state",
            snapshot: { playerId: row.id, connection: "connected", health: i % 20 },
          }),
        ),
      );
    }
    await waitFor(() => env.cp.hub.channelSeq(ch) === 201);

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: "resume", channel: ch, lastSeq: 0 }));
    await waitFor(() => messages.some((m) => m.type === "resync_required"));
    const resync = messages.find((m) => m.type === "resync_required");
    const snapshot = resync?.snapshot as { state: { connection: string } };
    expect(snapshot.state.connection).toBe("connected");
    ws.close();
  });
});
