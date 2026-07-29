/**
 * Orchestrator（docs/11.1）：runtime-host 上行消息的唯一入口。
 *  - HostEvent(host.player-status) → players.updateStatus 映射 + WS events 推送；
 *  - FromPlayer{inner}：telemetry trace 落库（每玩家 200 条上限）+ WS 推送；
 *    heartbeat/state/stats 内存缓存 + WS state/stats 推送；log/event(milestone)/cost 只推 WS（M1 不落库）；
 *  - kind 'request' + ModelProxyRequest → gateway.router.chat → ModelProxyResponse
 *    经 RelayToPlayer 回发（forId=请求 envelope id），并发处理不串行阻塞。
 * 收发两端全部经 protocol parse* 校验，非法消息记日志丢弃。
 * @doc docs/08-model-layer.md#831-集中式-model-gateway
 */
import type { Clock, IdGenerator, ILogger } from "@voxmind/core";
import type { IConfigStore } from "@voxmind/config";
import type { ControlStores, PlayerRow } from "@voxmind/persistence";
import type { ChatRequest, MeterRecord, ModelGatewayHandle } from "@voxmind/model-gateway";
import {
  makeEnvelope,
  parseEnvelope,
  parseFromPlayer,
  parseHandshake,
  parseHostEvent,
  parseModelProxyCancel,
  parseModelProxyRequest,
  parseTelemetry,
  type Envelope,
  type HealthStatus,
  type HostEvent,
  type ModelProxyCancel,
  type ModelProxyRequest,
  type ModelProxyResponse,
  type PlayerStats,
  type RelayToPlayer,
  type StateSummary,
  type Telemetry,
} from "@voxmind/protocol";
import type { HostLink } from "./shared";
import type { WsHub } from "./ws";

/** 每玩家运行期内存快照（GET /players 与 WS resync 快照来源）。 */
export interface PlayerRuntimeInfo {
  state?: StateSummary;
  health?: HealthStatus;
  lastHeartbeatTs?: number;
  /** host 报的最近生命周期状态（含 starting/restarting 等瞬态）。 */
  hostStatus?: string;
  /** Runtime 周期上报的最近累计统计（GET /players/:id/stats 的数据源）。 */
  stats?: PlayerStats;
}

export interface Orchestrator {
  /** hostLink.onMessage 回调（同步入口；模型代理内部异步并发）。 */
  handleHostMessage(raw: unknown): void;
  runtimeInfo(playerId: string): PlayerRuntimeInfo | undefined;
  /** host 链路是否已建立（收到过任一合法 envelope）。 */
  isHostReady(): boolean;
  /** 在途模型代理调用数（测试/优雅关闭观测用）。 */
  pendingProxyCalls(): number;
}

export interface OrchestratorDeps {
  config: IConfigStore;
  stores: ControlStores;
  gateway: ModelGatewayHandle;
  hostLink: HostLink;
  hub: WsHub;
  clock: Clock;
  idGen: IdGenerator;
  logger: ILogger;
}

/** HostEvent.status → PlayerRow.status（瞬态 starting/restarting 不落库）。 */
function mapHostStatus(status: HostEvent["status"]): PlayerRow["status"] | null {
  switch (status) {
    case "running":
      return "running";
    case "stopped":
      return "stopped";
    case "crashed":
      return "stopped";
    case "quarantined":
      return "quarantined";
    case "starting":
    case "restarting":
      return null;
  }
}

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const logger = deps.logger.child({ module: "orchestrator" });
  const runtime = new Map<string, PlayerRuntimeInfo>();
  const proxyControllers = new Map<string, AbortController>();
  let hostReady = false;
  let pending = 0;

  const proxyKey = (playerId: string, requestId: string): string => `${playerId}\u0000${requestId}`;

  const info = (playerId: string): PlayerRuntimeInfo => {
    let r = runtime.get(playerId);
    if (r === undefined) {
      r = {};
      runtime.set(playerId, r);
    }
    return r;
  };

  const sendToPlayer = (playerId: string, inner: Envelope): void => {
    const relay: RelayToPlayer = {
      op: "relay",
      playerId,
      inner: inner as unknown as Record<string, unknown>,
    };
    deps.hostLink.send(
      makeEnvelope(inner.kind, relay, { clock: deps.clock, idGen: deps.idGen }),
    );
  };

  const handleHostEvent = (ev: HostEvent): void => {
    info(ev.playerId).hostStatus = ev.status;
    const mapped = mapHostStatus(ev.status);
    if (mapped !== null) {
      void deps.stores.players.updateStatus(ev.playerId, mapped).catch((e: unknown) => {
        logger.error("orchestrator.update-status-failed", {
          playerId: ev.playerId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
    deps.hub.publish(`player:${ev.playerId}:events`, {
      type: "host-status",
      status: ev.status,
      ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
    });
  };

  const handleTelemetry = (playerId: string, t: Telemetry): void => {
    switch (t.op) {
      case "heartbeat": {
        const r = info(playerId);
        r.lastHeartbeatTs = deps.clock.now();
        r.health = t.health;
        deps.hub.publish(`player:${playerId}:state`, { type: "heartbeat", health: t.health });
        return;
      }
      case "state": {
        info(playerId).state = t.snapshot;
        deps.hub.publish(`player:${playerId}:state`, { type: "state", snapshot: t.snapshot });
        return;
      }
      case "trace": {
        const item = t.item;
        const limit = deps.config.current().telemetry.decisionTraceLimitPerPlayer;
        void deps.stores.decisionTraces
          .append(
            {
              id: item.id,
              playerId,
              summaryJson: JSON.stringify(item.summary),
              detailJson: JSON.stringify(item.detail ?? {}),
              ...(item.correlationId !== undefined ? { corrId: item.correlationId } : {}),
              createdAt: item.ts,
            },
            limit,
          )
          .then((seq) => {
            deps.hub.publish(`player:${playerId}:traces`, {
              id: item.id,
              traceSeq: seq,
              ts: item.ts,
              summary: item.summary,
              ...(item.correlationId !== undefined ? { corrId: item.correlationId } : {}),
            });
          })
          .catch((e: unknown) => {
            logger.error("orchestrator.trace-append-failed", {
              playerId,
              traceId: item.id,
              error: e instanceof Error ? e.message : String(e),
            });
          });
        return;
      }
      case "log": {
        deps.hub.publish(`player:${playerId}:logs`, t.entry);
        return;
      }
      case "event": {
        deps.hub.publish(`player:${playerId}:events`, { type: "milestone", milestone: t.milestone });
        return;
      }
      case "cost": {
        // 成本落库由集中 gateway meterSink 负责；玩家侧 cost 遥测只透传给 UI
        deps.hub.publish(`player:${playerId}:cost`, t.usage);
        return;
      }
      case "stats": {
        // 最近一份累计统计进内存缓存（GET /stats 与 runtime 字段的数据源）+ WS 推送
        info(playerId).stats = t.stats;
        deps.hub.publish(`player:${playerId}:stats`, { op: "stats", stats: t.stats });
        return;
      }
    }
  };

  const handleModelProxy = async (
    playerId: string,
    requestEnv: Envelope,
    req: ModelProxyRequest,
  ): Promise<void> => {
    const key = proxyKey(playerId, requestEnv.id);
    const controller = new AbortController();
    proxyControllers.set(key, controller);
    pending += 1;
    try {
      let payload: ModelProxyResponse;
      try {
        const outcome = await deps.gateway.router.chat(
          req.routeKey,
          req.chatReq as unknown as ChatRequest,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) {
          logger.debug("orchestrator.model-proxy-cancelled", {
            playerId,
            routeKey: req.routeKey,
            forId: requestEnv.id,
          });
          return;
        }
        payload = outcome.ok
          ? {
              op: "model.chat.result",
              forId: requestEnv.id,
              ok: true,
              outcome: outcome.value as unknown as Record<string, unknown>,
            }
          : {
              op: "model.chat.result",
              forId: requestEnv.id,
              ok: false,
              error: outcome.error as unknown as Record<string, unknown>,
            };
        if (!outcome.ok) {
          const rawMessages = (req.chatReq as { messages?: unknown }).messages;
          const messageRoles = Array.isArray(rawMessages)
            ? rawMessages.map((m) =>
                typeof m === "object" && m !== null && "role" in m
                  ? String((m as { role?: unknown }).role)
                  : "invalid",
              )
            : [];
          logger.warn("orchestrator.model-proxy-failed", {
            playerId,
            routeKey: req.routeKey,
            error: outcome.error.kind,
            messageCount: messageRoles.length,
            messageRoles,
            ...(typeof outcome.error === "object" && "detail" in outcome.error
              ? { detail: String(outcome.error.detail).slice(0, 500) }
              : {}),
          });
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        logger.error("orchestrator.model-proxy-crashed", {
          playerId,
          routeKey: req.routeKey,
          error: e instanceof Error ? e.message : String(e),
        });
        payload = {
          op: "model.chat.result",
          forId: requestEnv.id,
          ok: false,
          error: { kind: "provider-unavailable" },
        };
      }
      if (controller.signal.aborted) return;
      sendToPlayer(
        playerId,
        makeEnvelope("response", payload, {
          clock: deps.clock,
          idGen: deps.idGen,
          ...(requestEnv.correlationId !== undefined
            ? { correlationId: requestEnv.correlationId }
            : {}),
        }),
      );
    } finally {
      if (proxyControllers.get(key) === controller) proxyControllers.delete(key);
      pending -= 1;
    }
  };

  const handleModelProxyCancel = (playerId: string, cancel: ModelProxyCancel): void => {
    const controller = proxyControllers.get(proxyKey(playerId, cancel.forId));
    if (controller === undefined) {
      logger.debug("orchestrator.model-proxy-cancel-orphan", {
        playerId,
        forId: cancel.forId,
      });
      return;
    }
    controller.abort("runtime-cancelled");
  };

  const handleFromPlayer = (playerId: string, innerRaw: unknown): void => {
    const innerParsed = parseEnvelope(innerRaw);
    if (!innerParsed.ok) {
      logger.warn("orchestrator.bad-inner-envelope", { playerId, error: innerParsed.error.code });
      return;
    }
    const inner = innerParsed.value;
    switch (inner.kind) {
      case "telemetry": {
        const t = parseTelemetry(inner.payload);
        if (!t.ok) {
          logger.warn("orchestrator.bad-telemetry", { playerId, error: t.error.code });
          return;
        }
        handleTelemetry(playerId, t.value);
        return;
      }
      case "request": {
        const cancel = parseModelProxyCancel(inner.payload);
        if (cancel.ok) {
          handleModelProxyCancel(playerId, cancel.value);
          return;
        }
        const r = parseModelProxyRequest(inner.payload);
        if (!r.ok) {
          logger.warn("orchestrator.bad-model-proxy-request", {
            playerId,
            requestError: r.error.code,
            cancelError: cancel.error.code,
          });
          return;
        }
        // 并发处理：不 await，多个玩家/多次调用互不阻塞
        void handleModelProxy(playerId, inner, r.value);
        return;
      }
      case "handshake": {
        const h = parseHandshake(inner.payload);
        logger.info("orchestrator.player-handshake", {
          playerId,
          ok: h.ok,
          ...(h.ok ? { v: h.value.v } : {}),
        });
        return;
      }
      default:
        logger.debug("orchestrator.inner-ignored", { playerId, kind: inner.kind });
    }
  };

  return {
    handleHostMessage(raw) {
      const parsed = parseEnvelope(raw);
      if (!parsed.ok) {
        logger.warn("orchestrator.bad-envelope", { error: parsed.error.code });
        return;
      }
      const env = parsed.value;
      if (!hostReady) {
        hostReady = true;
        deps.hub.publish("system:health", { hostReady: true, ts: deps.clock.now() });
      }
      if (env.kind === "handshake") {
        const h = parseHandshake(env.payload);
        logger.info("orchestrator.host-handshake", {
          ok: h.ok,
          ...(h.ok ? { v: h.value.v, role: h.value.role } : {}),
        });
        return;
      }
      const payload = env.payload;
      const op =
        typeof payload === "object" && payload !== null
          ? (payload as { op?: unknown }).op
          : undefined;
      if (op === "host.player-status") {
        const ev = parseHostEvent(payload);
        if (!ev.ok) {
          logger.warn("orchestrator.bad-host-event", { error: ev.error.code });
          return;
        }
        handleHostEvent(ev.value);
        return;
      }
      if (op === "from-player") {
        const fp = parseFromPlayer(payload);
        if (!fp.ok) {
          logger.warn("orchestrator.bad-from-player", { error: fp.error.code });
          return;
        }
        handleFromPlayer(fp.value.playerId, fp.value.inner);
        return;
      }
      if (env.kind === "ack" || env.kind === "error") {
        logger.debug("orchestrator.host-ack-or-error", { kind: env.kind });
        return;
      }
      logger.warn("orchestrator.host-message-ignored", { kind: env.kind });
    },
    runtimeInfo: (playerId) => runtime.get(playerId),
    isHostReady: () => hostReady,
    pendingProxyCalls: () => pending,
  };
}

/**
 * gateway meterSink → stores.costs.append（usd 可无）。
 * main.ts 与测试共用同一组装逻辑。
 */
export function createCostMeterSink(deps: {
  stores: ControlStores;
  idGen: IdGenerator;
  logger: ILogger;
}): (r: MeterRecord) => void {
  return (r) => {
    void deps.stores.costs
      .append({
        id: deps.idGen(),
        playerId: r.playerId,
        agent: r.agentId,
        adapter: r.adapter,
        endpointId: r.endpointId,
        model: r.model,
        inTok: r.usage.inputTokens,
        cachedTok: r.usage.cachedInputTokens ?? 0,
        outTok: r.usage.outputTokens,
        ...(r.usd !== undefined ? { usd: r.usd } : {}),
        ts: r.ts,
      })
      .catch((e: unknown) => {
        deps.logger.error("cost.append-failed", {
          playerId: r.playerId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
  };
}
