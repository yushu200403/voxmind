/**
 * Orchestrator 摄入：HostEvent → 状态映射落库；trace 摄入 200 条上限淘汰；
 * heartbeat/state 内存缓存；模型代理往返（假玩家 envelope → FakeProvider → response
 * 回到假链且 forId 正确）；meterSink → costs；非法消息丢弃不炸。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeEnvelope,
  parseEnvelope,
  parseModelProxyResponse,
  parseRelayToPlayer,
  type Envelope,
} from "@voxmind/protocol";
import {
  createPlayer,
  flushAsync,
  makeTestEnv,
  playerEnvelope,
  traceFromPlayer,
  unwrapOk,
  waitFor,
  waitForSent,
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

function hostStatusEvent(env2: TestEnv, playerId: string, status: string): Envelope {
  return makeEnvelope(
    "event",
    { op: "host.player-status", playerId, status },
    { clock: env2.clock, idGen: env2.idGen },
  );
}

describe("HostEvent → 玩家状态", () => {
  it("running/stopped/crashed/quarantined 映射落库；starting 为瞬态不落库", async () => {
    const row = await createPlayer(env);

    env.emitFromHost(hostStatusEvent(env, row.id, "starting"));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.hostStatus === "starting");
    expect((await env.stores.players.byId(row.id))?.status).toBe("created");

    env.emitFromHost(hostStatusEvent(env, row.id, "running"));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.hostStatus === "running");
    expect((await env.stores.players.byId(row.id))?.status).toBe("running");

    env.emitFromHost(hostStatusEvent(env, row.id, "crashed"));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.hostStatus === "crashed");
    expect((await env.stores.players.byId(row.id))?.status).toBe("stopped");

    env.emitFromHost(hostStatusEvent(env, row.id, "quarantined"));
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.hostStatus === "quarantined");
    expect((await env.stores.players.byId(row.id))?.status).toBe("quarantined");
  });
});

describe("遥测摄入", () => {
  it("trace 摄入落库：塞 205 条后只剩 200 条（同一玩家上限淘汰）", async () => {
    const row = await createPlayer(env);
    for (let i = 1; i <= 205; i++) env.emitFromHost(traceFromPlayer(env, row.id, i));
    await waitFor(() => env.cp.hub.channelSeq(`player:${row.id}:traces`) === 205);

    expect(await env.stores.decisionTraces.count(row.id)).toBe(200);
    const latest = await env.stores.decisionTraces.listSummaries(row.id, { limit: 1 });
    expect(latest[0]?.seq).toBe(205);
    // 最旧 5 条已被淘汰
    const oldest = await env.stores.decisionTraces.listSummaries(row.id, {
      limit: 1,
      beforeSeq: 7,
    });
    expect(oldest[0]?.seq).toBe(6);
  });

  it("heartbeat/state 进内存缓存并反映在 GET /players/:id 的 runtime 里", async () => {
    const row = await createPlayer(env);
    env.clock.advance(1234);
    env.emitFromHost(
      wrapFromPlayer(
        env,
        row.id,
        playerEnvelope(env, "telemetry", {
          op: "heartbeat",
          health: { liveness: true, readiness: true, state: "running" },
        }),
      ),
    );
    env.emitFromHost(
      wrapFromPlayer(
        env,
        row.id,
        playerEnvelope(env, "telemetry", {
          op: "state",
          snapshot: {
            playerId: row.id,
            connection: "connected",
            health: 20,
            currentGoal: "找铁矿",
          },
        }),
      ),
    );
    await waitFor(() => env.cp.orchestrator.runtimeInfo(row.id)?.state !== undefined);

    const res = await env.app.inject({ method: "GET", url: `/api/v1/players/${row.id}` });
    const body = res.json() as {
      runtime: {
        lastHeartbeatTs: number;
        health: { liveness: boolean };
        state: { connection: string; currentGoal: string };
      };
    };
    expect(body.runtime.lastHeartbeatTs).toBe(env.clock.now());
    expect(body.runtime.health.liveness).toBe(true);
    expect(body.runtime.state.connection).toBe("connected");
    expect(body.runtime.state.currentGoal).toBe("找铁矿");
  });

  it("非法消息（坏 envelope / 坏 telemetry）记日志丢弃，不影响后续处理", async () => {
    const row = await createPlayer(env);
    env.emitFromHost({ not: "an envelope" });
    env.emitFromHost("not json at all{{{");
    env.emitFromHost(
      wrapFromPlayer(env, row.id, playerEnvelope(env, "telemetry", { op: "nonsense" })),
    );
    // 之后正常 trace 仍被处理
    env.emitFromHost(traceFromPlayer(env, row.id, 1));
    await waitFor(() => env.cp.hub.channelSeq(`player:${row.id}:traces`) === 1);
    expect(await env.stores.decisionTraces.count(row.id)).toBe(1);
  });
});

describe("模型代理（集中 Gateway）", () => {
  it("请求往返：FakeProvider 出文本 → response 经 RelayToPlayer 回发且 forId 正确", async () => {
    const row = await createPlayer(env);
    const reqEnv = playerEnvelope(env, "request", {
      op: "model.chat",
      routeKey: "cognition.decision",
      playerId: row.id,
      chatReq: { messages: [{ role: "user", content: "现在做什么？" }] },
    });
    env.emitFromHost(wrapFromPlayer(env, row.id, reqEnv));

    const sent = await waitForSent(env, (e) => e.kind === "response");
    const relay = unwrapOk(parseRelayToPlayer(sent.payload));
    expect(relay.playerId).toBe(row.id);
    const inner = unwrapOk(parseEnvelope(relay.inner));
    expect(inner.kind).toBe("response");
    const resp = unwrapOk(parseModelProxyResponse(inner.payload));
    expect(resp.forId).toBe(reqEnv.id);
    expect(resp.ok).toBe(true);
    const outcome = resp.outcome as { response: { text: string }; used: { endpointId: string } };
    expect(outcome.response.text).toBe("hello from fake");
    expect(outcome.used.endpointId).toBe("fake-ep");

    // FakeProvider 真的收到了归一化请求
    expect(env.fake.calls).toHaveLength(1);
    expect(env.fake.calls[0]?.model).toBe("fake-model");
  });

  it("未知 routeKey：ok=false 带 error 回发（不悬挂请求方）", async () => {
    const row = await createPlayer(env);
    const reqEnv = playerEnvelope(env, "request", {
      op: "model.chat",
      routeKey: "no.such.route",
      playerId: row.id,
      chatReq: { messages: [{ role: "user", content: "hi" }] },
    });
    env.emitFromHost(wrapFromPlayer(env, row.id, reqEnv));
    const sent = await waitForSent(env, (e) => e.kind === "response");
    const resp = unwrapOk(
      parseModelProxyResponse(unwrapOk(parseEnvelope(unwrapOk(parseRelayToPlayer(sent.payload)).inner)).payload),
    );
    expect(resp.forId).toBe(reqEnv.id);
    expect(resp.ok).toBe(false);
    expect(resp.error).toBeTruthy();
  });

  it("Runtime 取消会中断控制面网关调用且不回送迟到结果", async () => {
    await env.close();
    env = await makeTestEnv({
      script: { steps: [{ kind: "hang", ms: 5000 }] },
    });
    const row = await createPlayer(env);
    const reqEnv = playerEnvelope(env, "request", {
      op: "model.chat",
      routeKey: "cognition.decision",
      playerId: row.id,
      chatReq: {
        messages: [{ role: "user", content: "继续等待" }],
        metadata: { agentId: "main-brain", correlationId: "corr-cancel", playerId: row.id },
      },
    });
    env.emitFromHost(wrapFromPlayer(env, row.id, reqEnv));
    await waitFor(() => env.cp.orchestrator.pendingProxyCalls() === 1 && env.fake.calls.length === 1);

    env.emitFromHost(
      wrapFromPlayer(
        env,
        row.id,
        playerEnvelope(env, "request", {
          op: "model.chat.cancel",
          forId: reqEnv.id,
        }),
      ),
    );

    await waitFor(() => env.cp.orchestrator.pendingProxyCalls() === 0);
    expect(env.sentToHost.filter((item) => item.kind === "response")).toHaveLength(0);
    expect((await env.stores.costs.sumSince(row.id, 0)).inTok).toBe(0);
  });

  it("meterSink → stores.costs：代理调用后成本落库并可经 REST 查询", async () => {
    const row = await createPlayer(env);
    const reqEnv = playerEnvelope(env, "request", {
      op: "model.chat",
      routeKey: "cognition.decision",
      playerId: row.id,
      chatReq: {
        messages: [{ role: "user", content: "hi" }],
        metadata: { agentId: "cognition.decision", correlationId: "corr-1", playerId: row.id },
      },
    });
    env.emitFromHost(wrapFromPlayer(env, row.id, reqEnv));
    await waitForSent(env, (e) => e.kind === "response");
    // 成本行在 router.chat 内同步计量、异步落库；冲刷挂起的微任务后可见
    await flushAsync();
    const sum = await env.stores.costs.sumSince(row.id, 0);
    expect(sum.inTok).toBe(10); // FakeProvider 默认 usage
    expect(sum.outTok).toBe(5);

    const res = await env.app.inject({
      method: "GET",
      url: `/api/v1/players/${row.id}/costs?windowSec=3600`,
    });
    expect((res.json() as { inTok: number }).inTok).toBe(10);
  });
});
