/**
 * Player Runtime 装配（docs/02 · 2.5 分层 / docs/09 · 9.9 有序启动与优雅关闭）。
 * createPlayerRuntime 全注入可测：parentLink / adapter / stores / config / clock / rng /
 * idGen / logger / promptsDir 全部由调用方给（生产 main.ts，测试 FakeAdapter + 假链路 +
 * InMemory stores + ManualClock）。
 *
 * 启动序列（9.9）：握手首发 → 感知启动 → 载检查点恢复（goalStack.restore + recovery 唤醒）
 * → 连 MC（重试退避；仍失败报遥测后保持进程活着等指令，不崩溃）→ 仅在连接成功后启动 cognition
 * → 定时器（clock 到期列表 + tick()：heartbeat / state / checkpoint / system.timer.tick）。
 * 优雅关闭（9.9）：cognition.stop → 技能中止 → 写最终检查点（含统计落库）→ 断开 MC → 遥测最后一拍。
 * 统计追踪（./stats-tracker）：kv 'stats.v1' 持久化；30s 脏检查发 Telemetry{op:'stats'}，
 * 死亡/成就即时发。世界连接控制（world.disconnect/connect）与 pause/resume 见对应 handler——
 * 决策挂起期间 state/heartbeat/stats 遥测照发，主动断开不自动重连。
 * 模型调用经 ./proxy-router 转发控制面集中 Gateway（8.3.1）；本进程不持有 API Key。
 * @doc docs/02-architecture.md#25-单个-player-runtime-内部分层
 * @doc docs/09-reliability.md#99-优雅关闭与启动
 */
import type {
  Clock,
  EntityObs,
  IdGenerator,
  IEventBus,
  ILogger,
  ItemReq,
  Rng,
  Sleeper,
  WorldStateBatch,
} from "@voxmind/core";
import { createEventBus, realSleeper, VOXMIND_VERSION, withRetryResult } from "@voxmind/core";
import type { AppConfig, IConfigStore } from "@voxmind/config";
import {
  createCognition,
  type CognitionHandle,
  type SkillCtxBase,
} from "@voxmind/cognition";
import { createGameData } from "@voxmind/game-data";
import { createKnowledgeBase, type IKnowledgeBase } from "@voxmind/knowledge";
import type { McAdapter, McServerConfig } from "@voxmind/mc-adapter";
import { createLongTermMemory, createWorkingMemory } from "@voxmind/memory";
import { createPerception, type LandmarkRef } from "@voxmind/perception";
import { isGoalSuccessPredicate, type GoalNodeRow, type PlayerStores } from "@voxmind/persistence";
import type {
  Envelope,
  EnvelopeKind,
  StateSummary,
  Telemetry,
  WorldView,
} from "@voxmind/protocol";
import { makeEnvelope, parseControlCommand, parseEnvelope, PROTOCOL_VERSION } from "@voxmind/protocol";
import { CHECKPOINT_SCHEMA_VERSION, createCheckpointStore, type Checkpoint } from "@voxmind/reliability";
import {
  createSkillEngine,
  createSkillRegistry,
  registerBuiltinSkills,
  type ISkillEngine,
  type SkillKbView,
} from "@voxmind/skills";
import {
  calculateProxyRequestBudgetMs,
  createProxyRouter,
  type IpcProxyRouter,
} from "./proxy-router";
import { createStatsTracker, type StatsTrackerHandle } from "./stats-tracker";

const STATE_INTERVAL_MS = 5000;
const STATS_INTERVAL_MS = 30_000;
const CONNECT_MAX_ATTEMPTS = 3;
const CONNECT_MAX_BACKOFF_MS = 8000;
const CONNECTION_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const;
const CONNECTION_ERROR_LIMIT = 512;
const WORLD_VIEW_ENTITY_LIMIT = 32;
const PENDING_OWNER_COMMAND_LIMIT = 32;

const ENTITY_CATEGORY_ORDER: Readonly<Record<EntityObs["category"], number>> = {
  hostile: 0,
  player: 1,
  neutral: 2,
  passive: 3,
  other: 4,
  unknown: 5,
};

// ── 注入契约 ──────────────────────────────────────────

/** 与父进程（runtime-host）的消息链路。生产 = process.send / process.on('message') 包装。 */
export interface RuntimeParentLink {
  send(envelope: Envelope): void;
  onMessage(cb: (raw: unknown) => void): void;
}

export interface PlayerRuntimeDeps {
  playerId: string;
  parentLink: RuntimeParentLink;
  adapter: McAdapter;
  stores: PlayerStores;
  config: IConfigStore;
  clock: Clock;
  rng: Rng;
  idGen: IdGenerator;
  logger: ILogger;
  /** 提示词资产目录（prompts/*.md）。 */
  promptsDir: string;
  /** 可选注入（测试轻量化/复用）；缺省用真 game-data 构建。 */
  knowledge?: IKnowledgeBase;
  /** connect 重试退避睡眠（测试注 immediateSleeper）。 */
  sleeper?: Sleeper;
  /** connect 退避基线 ms（默认 1000）。 */
  connectBackoffMs?: number;
  /** 玩家数据目录（microsoft 令牌缓存等；可省略）。 */
  playerDir?: string;
  /**
   * 收到控制面 lifecycle.stop 时请求进程入口执行完整退出收尾。
   * 未注入时（单测/嵌入运行）由 Runtime 自己完成业务层优雅关闭。
   */
  requestProcessShutdown?: (reason: string) => void;
}

export interface PlayerRuntimeHandle {
  /** 有序启动（9.9）；连接失败不 reject——报遥测后保持存活等指令。幂等（重复调用 no-op）。 */
  start(): Promise<void>;
  /** 到期定时任务 + 代理超时扫描（main.ts 真 setInterval 驱动；测试手动调用）。 */
  tick(): void;
  /** 优雅关闭（9.9）；幂等（并发调用共享同一次关闭）。 */
  gracefulShutdown(reason?: string): Promise<void>;
  status(): {
    started: boolean;
    connected: boolean;
    shuttingDown: boolean;
    /** lifecycle pause 挂起思考中（在线挂机）。 */
    paused: boolean;
    /** world.disconnect 主动离线中（决策挂起、不自动重连）。 */
    deliberateOffline: boolean;
    /** 非主动离线的持续恢复状态；正常在线或主动下线时为 null。 */
    connectionRecovery: NonNullable<StateSummary["connectionRecovery"]> | null;
  };
  // ── 观测面（测试/诊断；不构成对外行为契约）──
  readonly bus: IEventBus;
  readonly cognition: CognitionHandle;
  readonly skillEngine: ISkillEngine;
  readonly router: IpcProxyRouter;
  readonly stats: StatsTrackerHandle;
}

// ── 检查点恢复的形状守卫（旧/坏数据不炸，降级为冷启动）─────────────

const GOAL_KINDS: ReadonlySet<string> = new Set(["goal", "milestone", "task", "step"]);
const GOAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "active",
  "completed",
  "abandoned",
  "failed",
]);
const LANDMARK_KINDS: ReadonlySet<string> = new Set([
  "spawn",
  "bed",
  "home",
  "chest",
  "crafting_table",
  "furnace",
  "ore_vein",
  "village",
  "portal",
  "custom",
]);

function isGoalNodeRow(v: unknown): v is GoalNodeRow {
  if (typeof v !== "object" || v === null) return false;
  const n = v as Record<string, unknown>;
  return (
    typeof n["id"] === "string" &&
    (n["parentId"] === null || typeof n["parentId"] === "string") &&
    typeof n["kind"] === "string" &&
    GOAL_KINDS.has(n["kind"]) &&
    typeof n["desc"] === "string" &&
    (n["successPredicate"] === undefined || isGoalSuccessPredicate(n["successPredicate"])) &&
    typeof n["status"] === "string" &&
    GOAL_STATUSES.has(n["status"]) &&
    typeof n["attempts"] === "number" &&
    typeof n["ord"] === "number" &&
    typeof n["ts"] === "number"
  );
}

function isLandmarkRef(v: unknown): v is LandmarkRef {
  if (typeof v !== "object" || v === null) return false;
  const l = v as Record<string, unknown>;
  const p = l["position"];
  if (typeof p !== "object" || p === null) return false;
  const pos = p as Record<string, unknown>;
  return (
    typeof l["kind"] === "string" &&
    LANDMARK_KINDS.has(l["kind"]) &&
    typeof l["dimension"] === "string" &&
    typeof l["observedAt"] === "number" &&
    typeof pos["x"] === "number" &&
    typeof pos["y"] === "number" &&
    typeof pos["z"] === "number"
  );
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function buildWorldView(batch: WorldStateBatch): WorldView {
  const self = batch.self;
  const env = batch.env;
  const entities = batch.entities;
  return {
    observedAt: batch.ts,
    worldVersion: batch.seq,
    ...(self !== undefined
      ? {
          self: {
            yaw: self.yaw,
            pitch: self.pitch,
            velocity: { ...self.velocity },
            air: self.air,
            onGround: self.onGround,
            inWater: self.inWater,
            inLava: self.inLava,
            gameMode: self.gameMode,
          },
        }
      : {}),
    ...(env !== undefined
      ? {
          env: {
            timeOfDay: env.timeOfDay,
            phase: env.phase,
            weather: env.weather,
            dimension: env.dimension,
            ...(env.biome !== undefined ? { biome: env.biome } : {}),
            ...(env.lightLevel !== undefined ? { lightLevel: env.lightLevel } : {}),
          },
        }
      : {}),
    ...(entities !== undefined
      ? {
          nearbyEntities: [...entities]
            .sort(
              (a, b) =>
                ENTITY_CATEGORY_ORDER[a.category] - ENTITY_CATEGORY_ORDER[b.category] ||
                a.distance - b.distance ||
                a.id - b.id,
            )
            .slice(0, WORLD_VIEW_ENTITY_LIMIT)
            .map((entity) => ({
              id: entity.id,
              kind: entity.kind,
              category: entity.category,
              position: { ...entity.position },
              distance: entity.distance,
              ...(entity.health !== undefined ? { health: entity.health } : {}),
              ...(entity.username !== undefined ? { username: entity.username } : {}),
              ...(entity.aimingAtMe !== undefined ? { aimingAtMe: entity.aimingAtMe } : {}),
            })),
        }
      : {}),
  };
}

// ── 装配 ──────────────────────────────────────────────

export function createPlayerRuntime(deps: PlayerRuntimeDeps): PlayerRuntimeHandle {
  const { playerId, parentLink, adapter, stores, clock, rng, idGen } = deps;
  const logger = deps.logger.child({ module: "player-runtime", playerId });
  const cfg = (): AppConfig => deps.config.current();
  const sleeper = deps.sleeper ?? realSleeper;

  let started = false;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let connectPromise: Promise<void> | null = null;
  let connectionOfflineSince: number | null = null;
  let connectionRetryAttempt = 0;
  let connectionNextRetryAt: number | null = null;
  let connectionLastError: string | undefined;
  let connectionLifecycleUnsubs: Array<() => void> = [];
  let traceSeq = 0;
  /** world.disconnect 主动离线标记（决策挂起；期间 state/heartbeat/stats 照发）。 */
  let deliberateOffline = false;
  /** lifecycle pause 挂起标记（在线挂机）。 */
  let paused = false;
  /** 正在等待 cognition.stop() 完成；用于串行化快速 pause→resume。 */
  let pausePromise: Promise<void> | null = null;
  /** 意外断线后正在挂起认知；连接先恢复时由完成回调统一重启。 */
  let connectionSuspendPromise: Promise<void> | null = null;
  /** 最近一次完整采集时刻对应的真实局部态势；离线或连接代际变化时立即失效。 */
  let latestWorldView: WorldView | null = null;
  let worldViewCaptureUnsubs: Array<() => void> = [];

  const clearWorldView = (): void => {
    latestWorldView = null;
  };
  const startWorldViewCapture = (): void => {
    if (worldViewCaptureUnsubs.length > 0) return;
    worldViewCaptureUnsubs = [
      adapter.world.onState((batch) => {
        if (deliberateOffline || shuttingDown) return;
        latestWorldView = buildWorldView(batch);
      }),
      adapter.lifecycle.onConnected(clearWorldView),
      adapter.lifecycle.onKicked(clearWorldView),
      adapter.lifecycle.onEnd(clearWorldView),
    ];
  };
  const stopWorldViewCapture = (): void => {
    for (const unsub of worldViewCaptureUnsubs.splice(0)) {
      try {
        unsub();
      } catch (e) {
        logger.warn("world-view.unsubscribe-failed", { error: errText(e) });
      }
    }
    clearWorldView();
  };

  // ── 出站信封 ──
  const sendEnvelope = (kind: EnvelopeKind, payload: unknown, correlationId?: string): void => {
    try {
      parentLink.send(
        makeEnvelope(kind, payload, {
          clock,
          idGen,
          ...(correlationId !== undefined ? { correlationId } : {}),
        }),
      );
    } catch (e) {
      logger.warn("runtime.send-failed", { kind, error: errText(e) });
    }
  };
  const sendTelemetry = (t: Telemetry, correlationId?: string): void => {
    sendEnvelope("telemetry", t, correlationId);
  };

  // ── L0 总线 / 模型代理 ──
  const bus = createEventBus({
    clock,
    idGen,
    onHandlerError: (e, ev) => logger.error("bus.handler-error", { type: ev.type, error: errText(e) }),
  });
  const proxyRouter = createProxyRouter({
    send: (env) => parentLink.send(env),
    playerId,
    clock,
    idGen,
    logger,
    resolveRoute: (routeKey) => cfg().model.routes[routeKey] ?? null,
    requestBudgetMs: (routeKey) => {
      const model = cfg().model;
      return calculateProxyRequestBudgetMs(model.defaults, model.routes[routeKey]);
    },
  });

  // ── L4 感知 / L5 知识 ──
  const perception = createPerception({
    source: adapter.world,
    bus,
    clock,
    logger,
    owners: cfg().player.owners,
    selfUsername: cfg().server.username, // 成就广播归属判定
    tuning: {
      hostileNearRadius: cfg().gatekeeper.hostileObserveRadius,
      hostileDangerRadius: cfg().gatekeeper.hostileDangerRadius,
      hostileUrgentRadius: cfg().gatekeeper.hostileUrgentRadius,
      hostileLeaveRadius: cfg().gatekeeper.hostileLeaveRadius,
      hostileDistanceHysteresis: cfg().gatekeeper.hostileDistanceHysteresis,
      drowningAirThreshold: cfg().gatekeeper.drowningAirThreshold,
    },
  });
  const knowledge = deps.knowledge ?? createKnowledgeBase({ gameData: createGameData() });

  // ── 统计追踪（形状 = protocol PlayerStatsSchema；kv 'stats.v1' 持久化续算）──
  const statsTracker = createStatsTracker({
    bus,
    stores,
    clock,
    logger,
    perception: { query: perception.query },
    // 死亡/成就即时上报；周期上报走 30s 脏检查定时器
    onImmediateChange: (stats) => sendTelemetry({ op: "stats", stats }),
  });

  // ── L2 技能（kb 包成 SkillKbView：requirementsFor 取树根首分支原料，对照背包出 missing）──
  const skillKbView: SkillKbView = {
    exists: (name) => knowledge.facts.exists(name).exists,
    getBlock: (name) => knowledge.facts.getBlock(name),
    getRecipe: (item) => knowledge.facts.getRecipe(item),
    getSmelting: (item) => knowledge.facts.getSmelting(item),
    requirementsFor: (item, count = 1) => {
      const tree = knowledge.facts.requirementsFor(item, count);
      if (tree === null) return null;
      const first = tree.recipes[0];
      const needed: ItemReq[] =
        first !== undefined ? first.ingredients.map((i) => ({ name: i.name, count: i.count })) : [];
      const missing = perception.query.hasItems(needed).missing;
      return { needed, missing };
    },
  };
  const ctxBase: SkillCtxBase = {
    world: perception.query,
    act: adapter.act,
    caps: adapter.caps,
    kb: skillKbView,
    log: logger.child({ module: "skills" }),
    registerLandmark: (lm) => perception.registerLandmark(lm),
  };
  const skillRegistry = createSkillRegistry();
  registerBuiltinSkills(skillRegistry);
  const skillEngine = createSkillEngine({
    registry: skillRegistry,
    ctxBase,
    bus,
    clock,
    idGen,
    logger,
    journal: (entry) => {
      stores.skillJournal
        .append({
          id: idGen(),
          skill: entry.skill,
          argsJson: entry.argsJson,
          status: entry.status,
          ...(entry.reasonJson !== undefined ? { reasonJson: entry.reasonJson } : {}),
          ...(entry.corrId !== undefined ? { corrId: entry.corrId } : {}),
          ts: clock.now(),
        })
        .catch((e: unknown) => logger.warn("skill-journal.append-failed", { error: errText(e) }));
    },
  });

  // ── L6 记忆 / 检查点 ──
  const memory = createLongTermMemory({
    repo: stores.memories,
    clock,
    idGen,
    logger,
    router: proxyRouter,
    playerId,
  });
  const workingMemory = createWorkingMemory({
    clock,
    memory,
    router: proxyRouter,
    playerId,
    idGen,
    logger,
    kv: stores.kv,
    persistenceKey: `working-memory.v1:${playerId}`,
    recentHistoryLimit: cfg().memory.recentHistoryLimit,
  });
  const checkpointStore = createCheckpointStore({ repo: stores.checkpoints, clock, idGen, logger });

  // ── L7 认知 ──
  const cognition = createCognition({
    bus,
    perceptionQuery: perception.query,
    projector: perception.projector,
    skillEngine,
    skillRegistry,
    memory,
    workingMemory,
    knowledge,
    router: proxyRouter,
    goalRepo: stores.goals,
    config: cfg,
    clock,
    rng,
    idGen,
    logger,
    traceSink: (t) => {
      traceSeq += 1;
      const nextAction = t.detail.decision?.nextAction;
      sendTelemetry(
        {
          op: "trace",
          item: {
            id: t.id,
            seq: traceSeq,
            ts: t.ts,
            summary: {
              ...t.summary,
              trigger: t.trigger,
              ...(t.triggerDetail !== undefined ? { triggerDetail: t.triggerDetail } : {}),
              ...(nextAction !== undefined ? { nextActionDetail: nextAction } : {}),
            } as unknown as Record<string, unknown>,
            detail: t.detail as unknown as Record<string, unknown>,
            correlationId: t.correlationId,
          },
        },
        t.correlationId,
      );
    },
    playerId,
    say: async (text) => {
      const r = await adapter.chat.say(text);
      if (!r.ok) throw new Error(`say failed: ${r.error.reason.kind}`);
    },
    serverCommand: async (text) => {
      if (!cfg().cognition.allowServerCommands) {
        throw new Error("服务器命令已由 cognition.allowServerCommands 配置禁用");
      }
      const r = await adapter.chat.command(text);
      if (!r.ok) {
        throw new Error(
          `server command failed: ${r.error.reason.kind}${r.error.observations !== undefined ? ` (${r.error.observations})` : ""}`,
        );
      }
      return r.value.echoed ?? "（服务器无回执）";
    },
    audit: (action, detail) => {
      sendTelemetry({
        op: "event",
        milestone: { type: "audit", ts: clock.now(), detail: { action, ...detail } },
      });
    },
    promptsDir: deps.promptsDir,
    skillCtxBase: ctxBase,
  });
  let cognitionActive = false;
  /** 是否曾成功启动认知；用于区分首次晚连接与真实掉线恢复。 */
  let cognitionEverActivated = false;
  const pendingOwnerCommands: Array<{ text: string; correlationId?: string }> = [];

  const publishOwnerCommand = (command: { text: string; correlationId?: string }): void => {
    bus.publish(
      "player-runtime",
      "control.command",
      { text: command.text, origin: "ui" },
      command.correlationId === undefined ? {} : { correlationId: command.correlationId },
    );
  };

  const flushPendingOwnerCommands = (): void => {
    if (!cognitionActive || pendingOwnerCommands.length === 0) return;
    const pending = pendingOwnerCommands.splice(0);
    for (const command of pending) {
      publishOwnerCommand(command);
    }
    logger.info("runtime.owner-commands.replayed", { count: pending.length });
  };

  const activateCognition = (): void => {
    if (!cognitionActive) {
      cognition.start();
      cognitionActive = true;
      cognitionEverActivated = true;
    }
    flushPendingOwnerCommands();
  };

  const acceptOwnerCommand = (text: string, correlationId: string | undefined): void => {
    if (shuttingDown) {
      logger.warn("runtime.owner-command.ignored", { reason: "shutting-down" });
      return;
    }
    if (paused || pausePromise !== null || deliberateOffline || !cognitionActive) {
      if (pendingOwnerCommands.length >= PENDING_OWNER_COMMAND_LIMIT) {
        pendingOwnerCommands.shift();
        logger.warn("runtime.owner-command.queue-overflow", {
          limit: PENDING_OWNER_COMMAND_LIMIT,
        });
      }
      pendingOwnerCommands.push({
        text,
        ...(correlationId === undefined ? {} : { correlationId }),
      });
      logger.info("runtime.owner-command.queued", { count: pendingOwnerCommands.length });
      return;
    }
    publishOwnerCommand({
      text,
      ...(correlationId === undefined ? {} : { correlationId }),
    });
  };

  bus.subscribe("perception.connection.restored", () => {
    if (!started || paused || deliberateOffline || shuttingDown) return;
    if (connectionSuspendPromise !== null) return;
    const recoveredAfterActiveSession = cognitionEverActivated;
    activateCognition();
    if (recoveredAfterActiveSession) {
      cognition.wake({ kind: "recovery", note: "世界连接已恢复" });
    }
  });

  // ── 遥测发射 ──
  const connState = (): StateSummary["connection"] => {
    const s = adapter.lifecycle.status();
    return s === "idle" ? "disconnected" : s;
  };

  function connectionRecoverySnapshot(): NonNullable<StateSummary["connectionRecovery"]> | null {
    if (connectionOfflineSince === null || connectionNextRetryAt === null || connectionRetryAttempt < 1) {
      return null;
    }
    return {
      offlineSince: connectionOfflineSince,
      attempt: connectionRetryAttempt,
      nextRetryAt: connectionNextRetryAt,
      ...(connectionLastError !== undefined ? { lastError: connectionLastError } : {}),
    };
  }

  function cancelConnectionSupervisor(clearOffline: boolean): void {
    connectionNextRetryAt = null;
    connectionRetryAttempt = 0;
    connectionLastError = undefined;
    if (clearOffline) connectionOfflineSince = null;
  }

  function scheduleConnectionRetry(error?: string): void {
    if (deliberateOffline || shuttingDown || adapter.lifecycle.status() === "connected") return;
    if (connectionOfflineSince === null) connectionOfflineSince = clock.now();
    if (error !== undefined && error !== "") {
      connectionLastError = error.slice(0, CONNECTION_ERROR_LIMIT);
    }
    if (connectionNextRetryAt !== null) return;
    const delay = CONNECTION_RETRY_DELAYS_MS[
      Math.min(connectionRetryAttempt, CONNECTION_RETRY_DELAYS_MS.length - 1)
    ]!;
    connectionRetryAttempt += 1;
    connectionNextRetryAt = clock.now() + delay;
    logger.info("runtime.connection-retry.scheduled", {
      attempt: connectionRetryAttempt,
      delayMs: delay,
      nextRetryAt: connectionNextRetryAt,
      ...(connectionLastError !== undefined ? { error: connectionLastError } : {}),
    });
    sendTelemetry({
      op: "event",
      milestone: {
        type: "connection-retry-scheduled",
        ts: clock.now(),
        detail: {
          attempt: connectionRetryAttempt,
          nextRetryAt: connectionNextRetryAt,
          offlineSince: connectionOfflineSince,
          ...(connectionLastError !== undefined ? { lastError: connectionLastError } : {}),
        },
      },
    });
  }

  function suspendCognitionForConnectionLoss(): void {
    if (!started || !cognitionActive || connectionSuspendPromise !== null) return;
    cognitionActive = false;
    logger.info("runtime.cognition.suspending", { reason: "world-connection-lost" });
    const current = cognition.stop().catch((e: unknown) => {
      logger.warn("connection-lost.cognition-stop-failed", { error: errText(e) });
    });
    const wrapped = current.finally(() => {
      if (connectionSuspendPromise === wrapped) connectionSuspendPromise = null;
      if (
        adapter.lifecycle.status() === "connected" &&
        !paused &&
        !deliberateOffline &&
        !shuttingDown
      ) {
        activateCognition();
        cognition.wake({ kind: "recovery", note: "世界连接已恢复" });
      }
    });
    connectionSuspendPromise = wrapped;
  }

  function noteConnectionLost(error?: string): void {
    if (deliberateOffline || shuttingDown || adapter.lifecycle.status() === "connected") return;
    scheduleConnectionRetry(error);
    suspendCognitionForConnectionLoss();
  }

  function noteConnectionRestored(): void {
    const offlineSince = connectionOfflineSince;
    cancelConnectionSupervisor(true);
    if (offlineSince === null || !started) return;
    const offlineMs = Math.max(0, clock.now() - offlineSince);
    logger.info("runtime.connection-restored", { offlineMs });
    sendTelemetry({
      op: "event",
      milestone: { type: "connection-restored", ts: clock.now(), detail: { offlineMs } },
    });
  }

  function startConnectionLifecycleCapture(): void {
    if (connectionLifecycleUnsubs.length > 0) return;
    connectionLifecycleUnsubs = [
      adapter.lifecycle.onConnected(noteConnectionRestored),
      adapter.lifecycle.onEnd((reason) => noteConnectionLost(reason ?? "连接已结束")),
      adapter.lifecycle.onKicked((reason) => noteConnectionLost(reason)),
      adapter.lifecycle.onError((error) => noteConnectionLost(error.message)),
    ];
  }

  function stopConnectionLifecycleCapture(): void {
    for (const unsub of connectionLifecycleUnsubs.splice(0)) {
      try {
        unsub();
      } catch (e) {
        logger.warn("connection-lifecycle.unsubscribe-failed", { error: errText(e) });
      }
    }
  }

  function tickConnectionSupervisor(): void {
    if (deliberateOffline || shuttingDown) return;
    if (adapter.lifecycle.status() === "connected") {
      noteConnectionRestored();
      return;
    }
    if (connectionNextRetryAt === null) {
      if (connectPromise === null) scheduleConnectionRetry("世界连接不可用");
      return;
    }
    if (connectPromise !== null || clock.now() < connectionNextRetryAt) return;
    const attempt = connectionRetryAttempt;
    connectionNextRetryAt = null;
    logger.info("runtime.connection-retry.attempt", { attempt });
    void connectWithRetry();
  }

  const emitHeartbeat = (): void => {
    sendTelemetry({
      op: "heartbeat",
      health: {
        liveness: true,
        readiness: adapter.lifecycle.status() === "connected" && !shuttingDown,
        state: shuttingDown ? "stopping" : adapter.lifecycle.status(),
      },
    });
  };

  const emitState = async (): Promise<void> => {
    try {
      const self = perception.query.self();
      const path = await cognition.goalStack.activePath();
      const leaf = path[path.length - 1];
      const running = skillEngine.current();
      const worldView =
        adapter.lifecycle.status() === "connected" ? latestWorldView : null;
      const connectionRecovery = connectionRecoverySnapshot();
      sendTelemetry({
        op: "state",
        snapshot: {
          playerId,
          connection: connState(),
          ...(connectionRecovery !== null ? { connectionRecovery } : {}),
          ...(self !== null
            ? {
                health: self.health,
                food: self.food,
                position: { ...self.position },
                dimension: self.dimension,
              }
            : {}),
          ...(leaf !== undefined ? { currentGoal: leaf.desc } : {}),
          ...(running !== null ? { currentSkill: running.name } : {}),
          ...(worldView !== null ? { worldView } : {}),
        },
      });
    } catch (e) {
      logger.warn("state.emit-failed", { error: errText(e) });
    }
  };

  // ── 检查点（9.8：目标树 + 地标信念 + 人设）──
  const writeCheckpoint = async (reason: string): Promise<void> => {
    try {
      const tree = await cognition.goalStack.tree();
      const cp: Checkpoint = {
        schemaVersion: CHECKPOINT_SCHEMA_VERSION,
        playerId,
        goalStack: tree,
        standingOrders: [],
        beliefsDigest: { landmarks: perception.worldModel.landmarks() },
        memoryCursor: null,
        persona: cfg().player.persona,
        inFlight: skillEngine.current(),
        ts: clock.now(),
      };
      const r = await checkpointStore.save(cp);
      if (r.ok) {
        bus.publish("player-runtime", "system.checkpoint.saved", { checkpointId: r.value });
        logger.debug("checkpoint.saved", { reason, checkpointId: r.value });
      } else {
        logger.warn("checkpoint.save-failed", { reason, error: r.error.message });
      }
    } catch (e) {
      logger.error("checkpoint.write-error", { reason, error: errText(e) });
    }
  };

  // ── 定时器（clock 到期列表 + tick()；main.ts 真 setInterval 驱动）──
  interface PeriodicTimer {
    key: string;
    nextDue: number;
    periodMs: () => number;
    run: () => void;
  }
  const timers: PeriodicTimer[] = [];
  const armTimers = (): void => {
    const now = clock.now();
    const hbMs = (): number => cfg().reliability.heartbeatIntervalMs;
    const cpMs = (): number => cfg().reliability.checkpointEverySec * 1000;
    timers.push(
      { key: "heartbeat", nextDue: now + hbMs(), periodMs: hbMs, run: emitHeartbeat },
      {
        key: "state",
        nextDue: now + STATE_INTERVAL_MS,
        periodMs: () => STATE_INTERVAL_MS,
        run: () => {
          void emitState();
        },
      },
      {
        key: "checkpoint",
        nextDue: now + cpMs(),
        periodMs: cpMs,
        run: () => {
          void writeCheckpoint("periodic");
        },
      },
      {
        key: "bus-tick",
        nextDue: now + cfg().gatekeeper.schedulerTickMs,
        periodMs: () => cfg().gatekeeper.schedulerTickMs,
        run: () => {
          bus.publish("player-runtime", "system.timer.tick", {
            tickMs: cfg().gatekeeper.schedulerTickMs,
          });
        },
      },
      {
        key: "stats",
        nextDue: now + STATS_INTERVAL_MS,
        periodMs: () => STATS_INTERVAL_MS,
        run: () => {
          // 30s 脏检查：有变化才发遥测；持久化同节拍（死亡/成就的即时上报在 tracker 钩子里）
          if (statsTracker.consumeEmitDirty()) {
            sendTelemetry({ op: "stats", stats: statsTracker.current() });
          }
          void statsTracker.save();
        },
      },
    );
  };

  const tick = (): void => {
    proxyRouter.tick();
    if (!started || shuttingDown) return;
    tickConnectionSupervisor();
    statsTracker.onTick(adapter.lifecycle.status() === "connected"); // playTime/距离计时
    const now = clock.now();
    for (const t of timers) {
      if (t.nextDue > now) continue;
      t.nextDue = now + t.periodMs();
      try {
        t.run();
      } catch (e) {
        logger.error("timer.run-error", { key: t.key, error: errText(e) });
      }
    }
  };

  // ── 消息处理（全部 parseEnvelope 校验；非法丢弃）──
  const handleCommand = (env: Envelope): void => {
    const cmd = parseControlCommand(env.payload);
    if (!cmd.ok) {
      logger.warn("runtime.command.invalid", { code: cmd.error.code });
      return;
    }
    const c = cmd.value;
    const pubOpts = env.correlationId !== undefined ? { correlationId: env.correlationId } : {};
    switch (c.op) {
      case "lifecycle":
        if (c.action === "stop") {
          if (deps.requestProcessShutdown !== undefined) {
            deps.requestProcessShutdown("control-stop");
          } else {
            void gracefulShutdown("control-stop");
          }
        } else if (c.action === "pause") {
          void handlePause();
        } else {
          handleResume();
        }
        return;
      case "world":
        if (c.action === "disconnect") void handleWorldDisconnect();
        else void handleWorldConnect();
        return;
      case "command":
        acceptOwnerCommand(c.nl, env.correlationId);
        return;
      case "chat":
        bus.publish("player-runtime", "control.chat", { text: c.text }, pubOpts);
        adapter.chat
          .say(c.text)
          .then((r) => {
            if (!r.ok) logger.warn("runtime.chat.say-failed", { reason: r.error.reason.kind });
          })
          .catch((e: unknown) => logger.warn("runtime.chat.say-threw", { error: errText(e) }));
        return;
      case "config.update": {
        const r = deps.config.update(c.patch);
        if (r.ok) logger.info("runtime.config.updated", { keys: Object.keys(c.patch) });
        else logger.warn("runtime.config.update-rejected", { error: r.error.message });
        return;
      }
      case "route.update": {
        // 路由表真身在控制面；本地仅同步进配置层供观测/超时基线等派生使用。
        const r = deps.config.update({ model: { routes: c.routes } });
        if (r.ok) logger.info("runtime.routes.updated", { keys: Object.keys(c.routes) });
        else logger.warn("runtime.route.update-rejected", { error: r.error.message });
        return;
      }
    }
  };

  const onParentMessage = (raw: unknown): void => {
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      logger.warn("runtime.message.invalid", { code: parsed.error.code });
      return;
    }
    const env = parsed.value;
    switch (env.kind) {
      case "response":
        proxyRouter.handleResponse(env.payload);
        return;
      case "command":
        handleCommand(env);
        return;
      default:
        logger.debug("runtime.message.ignored", { kind: env.kind });
    }
  };

  // ── 恢复（9.8/06.5.2：载入后交主决策以恢复上下文重评估）──
  const restoreAndWake = async (): Promise<void> => {
    let cp: Checkpoint | null = null;
    try {
      cp = await checkpointStore.latest();
    } catch (e) {
      logger.warn("restore.latest-failed", { error: errText(e) });
    }
    if (cp === null) {
      logger.info("restore.cold-start", {});
      cognition.wake({ kind: "recovery", note: "新玩家首次启动" });
      return;
    }
    const nodes = Array.isArray(cp.goalStack) ? cp.goalStack.filter(isGoalNodeRow) : [];
    if (nodes.length > 0) {
      try {
        await cognition.goalStack.restore(nodes);
      } catch (e) {
        logger.error("restore.goals-failed", { error: errText(e) });
      }
    }
    const bd = cp.beliefsDigest as { landmarks?: unknown } | null;
    if (bd !== null && typeof bd === "object" && Array.isArray(bd.landmarks)) {
      for (const lm of bd.landmarks) {
        if (isLandmarkRef(lm)) perception.registerLandmark(lm);
      }
    }
    logger.info("restore.from-checkpoint", { goals: nodes.length, checkpointTs: cp.ts });
    cognition.wake({ kind: "recovery", note: "进程重启恢复" });
  };

  // ── 连接（失败重试退避；仍失败报遥测后保持进程活着等指令）──
  async function runConnectWithRetry(): Promise<void> {
    const server = cfg().server;
    const serverCfg: McServerConfig = {
      host: server.host,
      port: server.port,
      username: server.username,
      auth: server.auth,
      version: server.version,
      ...(deps.playerDir !== undefined ? { profilesFolder: `${deps.playerDir}/mc-profiles` } : {}),
    };
    const r = await withRetryResult(() => adapter.lifecycle.connect(serverCfg), {
      policy: {
        maxAttempts: CONNECT_MAX_ATTEMPTS,
        baseDelayMs: deps.connectBackoffMs ?? 1000,
        maxDelayMs: CONNECT_MAX_BACKOFF_MS,
      },
      isRetryable: () => true,
      sleeper,
      rng,
      onRetry: (e, attempt, delayMs) =>
        logger.warn("runtime.connect.retry", { attempt, delayMs, error: e.message }),
    });
    if (!r.ok) {
      // 适配器可能在本次通用重试期间完成后台自动重连；以最终生命周期状态为准，
      // 不把随后收到的 mc-already-connected 误报为启动失败。
      const lifecycleStatus = adapter.lifecycle.status();
      const backgroundConnectError =
        r.error.code === "mc-already-connected" || r.error.code === "mc-reconnect-in-progress";
      if (
        backgroundConnectError &&
        (lifecycleStatus === "connected" || lifecycleStatus === "connecting")
      ) {
        logger.info("runtime.connect.pending", {
          status: lifecycleStatus,
          code: r.error.code,
          error: r.error.message,
        });
        if (lifecycleStatus === "connected") noteConnectionRestored();
        else scheduleConnectionRetry(r.error.message);
        return;
      }
      logger.error("runtime.connect.failed", { code: r.error.code, error: r.error.message });
      sendTelemetry({
        op: "event",
        milestone: {
          type: "connect-failed",
          ts: clock.now(),
          detail: { code: r.error.code, message: r.error.message, attempts: CONNECT_MAX_ATTEMPTS },
        },
      });
      scheduleConnectionRetry(r.error.message);
      return;
    }
    noteConnectionRestored();
  }

  function connectWithRetry(): Promise<void> {
    if (connectPromise !== null) return connectPromise;
    const current = runConnectWithRetry();
    const wrapped = current.finally(() => {
      if (connectPromise === wrapped) connectPromise = null;
    });
    connectPromise = wrapped;
    return wrapped;
  }

  // ── 世界连接控制与暂停/恢复（重复命令幂等）──────────────────
  // 断开=下线 MC 但进程存活：决策挂起，state（如实 disconnected）/heartbeat/stats 遥测照发。
  // mineflayer 适配器主动 disconnect() 置 manualDisconnect=true，不会触发自动重连（已核实）。
  async function handleWorldDisconnect(): Promise<void> {
    if (deliberateOffline) {
      logger.info("runtime.world.disconnect.ignored", { reason: "already-offline" });
      return;
    }
    deliberateOffline = true;
    cancelConnectionSupervisor(true);
    clearWorldView();
    logger.info("runtime.world.disconnect", {});
    try {
      await cognition.stop(); // 挂起思考（等在途决策落定）
    } catch (e) {
      logger.warn("world.disconnect.cognition-stop-failed", { error: errText(e) });
    } finally {
      cognitionActive = false;
    }
    try {
      await adapter.lifecycle.disconnect();
    } catch (e) {
      logger.warn("world.disconnect.adapter-failed", { error: errText(e) });
    }
    sendTelemetry({
      op: "event",
      milestone: { type: "world.disconnected", ts: clock.now() },
    });
  }

  async function handleWorldConnect(): Promise<void> {
    if (!deliberateOffline && adapter.lifecycle.status() === "connected") {
      logger.info("runtime.world.connect.ignored", { reason: "already-connected" });
      return;
    }
    deliberateOffline = false;
    connectionOfflineSince = clock.now();
    cancelConnectionSupervisor(false);
    clearWorldView();
    await connectWithRetry(); // 既有退避重试；失败已报 connect-failed 遥测
    if (adapter.lifecycle.status() === "connected") {
      paused = false;
      activateCognition();
      cognition.wake({ kind: "recovery", note: "重新连接世界" });
      sendTelemetry({
        op: "event",
        milestone: { type: "world.connected", ts: clock.now() },
      });
    }
  }

  async function handlePause(): Promise<void> {
    if (paused || pausePromise !== null) {
      logger.info("runtime.pause.ignored", { reason: "pause-in-progress" });
      return;
    }
    paused = true;
    const currentPause = (async (): Promise<void> => {
      try {
        await cognition.stop(); // 保持在线挂机，仅停思考
      } catch (e) {
        logger.warn("pause.cognition-stop-failed", { error: errText(e) });
      } finally {
        cognitionActive = false;
      }
      if (!paused && !deliberateOffline && !shuttingDown) {
        activateCognition();
        cognition.wake({ kind: "recovery", note: "恢复运行" });
        logger.info("runtime.resumed", { deferredBy: "pause-in-progress" });
      } else {
        logger.info("runtime.paused", {});
      }
    })();
    pausePromise = currentPause;
    try {
      await currentPause;
    } finally {
      if (pausePromise === currentPause) {
        pausePromise = null;
      }
    }
  }

  function handleResume(): void {
    if (!paused && pausePromise === null) {
      logger.info("runtime.resume.ignored", { reason: "not-paused" });
      return;
    }
    paused = false;
    if (deliberateOffline) {
      logger.info("runtime.resume.deferred", { reason: "world-offline" }); // 重连时统一恢复
      return;
    }
    if (pausePromise !== null) {
      logger.info("runtime.resume.deferred", { reason: "pause-in-progress" });
      return;
    }
    activateCognition();
    cognition.wake({ kind: "recovery", note: "恢复运行" });
    logger.info("runtime.resumed", {});
  }

  // ── 优雅关闭（9.9）──
  function gracefulShutdown(reason = "stop"): Promise<void> {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      shuttingDown = true;
      cancelConnectionSupervisor(true);
      stopConnectionLifecycleCapture();
      logger.info("runtime.shutdown.begin", { reason });
      try {
        await cognition.stop();
      } catch (e) {
        logger.warn("shutdown.cognition-stop-failed", { error: errText(e) });
      } finally {
        cognitionActive = false;
      }
      try {
        await skillEngine.abortCurrent("cancelled");
      } catch (e) {
        logger.warn("shutdown.skill-abort-failed", { error: errText(e) });
      }
      await writeCheckpoint("shutdown");
      await statsTracker.save(); // 统计落库兜底（内部脏检查 + 自兜错）
      try {
        await adapter.lifecycle.disconnect();
      } catch (e) {
        logger.warn("shutdown.disconnect-failed", { error: errText(e) });
      }
      statsTracker.stop();
      perception.stop();
      stopWorldViewCapture();
      // 遥测最后一拍：告知控制面本进程按序收尾完成
      sendTelemetry({
        op: "heartbeat",
        health: { liveness: true, readiness: false, state: "stopped", detail: { reason } },
      });
      logger.info("runtime.shutdown.done", { reason });
    })();
    return shutdownPromise;
  }

  // ── 有序启动（9.9）──
  let startPromise: Promise<void> | null = null;
  const start = (): Promise<void> => {
    if (startPromise !== null) return startPromise;
    startPromise = (async () => {
      parentLink.onMessage(onParentMessage);
      // 首条消息：握手（host 以此/首个心跳判 running）
      sendEnvelope("handshake", {
        op: "handshake",
        v: PROTOCOL_VERSION,
        role: "player-runtime",
        appVersion: VOXMIND_VERSION,
        playerId,
      });
      startConnectionLifecycleCapture();
      startWorldViewCapture();
      perception.start();
      await statsTracker.start(); // kv 载入续算（since 保留首次）+ 订阅计数事件
      await restoreAndWake();
      await connectWithRetry();
      if (adapter.lifecycle.status() === "connected") {
        activateCognition();
      } else {
        logger.info("runtime.cognition.deferred", {
          reason: "world-not-connected",
          status: adapter.lifecycle.status(),
        });
      }
      armTimers();
      started = true;
      logger.info("runtime.started", { connected: adapter.lifecycle.status() === "connected" });
    })();
    return startPromise;
  };

  return {
    start,
    tick,
    gracefulShutdown,
    status: () => ({
      started,
      connected: adapter.lifecycle.status() === "connected",
      shuttingDown,
      paused,
      deliberateOffline,
      connectionRecovery: connectionRecoverySnapshot(),
    }),
    bus,
    cognition,
    skillEngine,
    router: proxyRouter,
    stats: statsTracker,
  };
}
