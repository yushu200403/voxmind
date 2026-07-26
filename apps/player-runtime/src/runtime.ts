/**
 * Player Runtime 装配（docs/02 · 2.5 分层 / docs/09 · 9.9 有序启动与优雅关闭）。
 * createPlayerRuntime 全注入可测：parentLink / adapter / stores / config / clock / rng /
 * idGen / logger / promptsDir 全部由调用方给（生产 main.ts，测试 FakeAdapter + 假链路 +
 * InMemory stores + ManualClock）。
 *
 * 启动序列（9.9）：握手首发 → 感知启动 → 载检查点恢复（goalStack.restore + recovery 唤醒）
 * → 连 MC（重试退避；仍失败报遥测后保持进程活着等指令，不崩溃）→ cognition.start()
 * → 定时器（clock 到期列表 + tick()：heartbeat / state / checkpoint / system.timer.tick）。
 * 优雅关闭（9.9）：cognition.stop → 技能中止 → 写最终检查点 → 断开 MC → 遥测最后一拍。
 * 模型调用经 ./proxy-router 转发控制面集中 Gateway（8.3.1）；本进程不持有 API Key。
 * @doc docs/02-architecture.md#25-单个-player-runtime-内部分层
 * @doc docs/09-reliability.md#99-优雅关闭与启动
 */
import type {
  Clock,
  IdGenerator,
  IEventBus,
  ILogger,
  ItemReq,
  Rng,
  Sleeper,
} from "@voxmind/core";
import { createEventBus, realSleeper, withRetryResult } from "@voxmind/core";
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
import type { GoalNodeRow, PlayerStores } from "@voxmind/persistence";
import type { Envelope, EnvelopeKind, StateSummary, Telemetry } from "@voxmind/protocol";
import { makeEnvelope, parseControlCommand, parseEnvelope, PROTOCOL_VERSION } from "@voxmind/protocol";
import { CHECKPOINT_SCHEMA_VERSION, createCheckpointStore, type Checkpoint } from "@voxmind/reliability";
import {
  createSkillEngine,
  createSkillRegistry,
  registerBuiltinSkills,
  type ISkillEngine,
  type SkillKbView,
} from "@voxmind/skills";
import { createProxyRouter, type IpcProxyRouter } from "./proxy-router";

const STATE_INTERVAL_MS = 5000;
const BUS_TICK_INTERVAL_MS = 5000;
const CONNECT_MAX_ATTEMPTS = 3;
const CONNECT_MAX_BACKOFF_MS = 8000;
const APP_VERSION = "0.1.0";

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
}

export interface PlayerRuntimeHandle {
  /** 有序启动（9.9）；连接失败不 reject——报遥测后保持存活等指令。幂等（重复调用 no-op）。 */
  start(): Promise<void>;
  /** 到期定时任务 + 代理超时扫描（main.ts 真 setInterval 驱动；测试手动调用）。 */
  tick(): void;
  /** 优雅关闭（9.9）；幂等（并发调用共享同一次关闭）。 */
  gracefulShutdown(reason?: string): Promise<void>;
  status(): { started: boolean; connected: boolean; shuttingDown: boolean };
  // ── 观测面（测试/诊断；不构成对外行为契约）──
  readonly bus: IEventBus;
  readonly cognition: CognitionHandle;
  readonly skillEngine: ISkillEngine;
  readonly router: IpcProxyRouter;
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

// ── 装配 ──────────────────────────────────────────────

export function createPlayerRuntime(deps: PlayerRuntimeDeps): PlayerRuntimeHandle {
  const { playerId, parentLink, adapter, stores, clock, rng, idGen } = deps;
  const logger = deps.logger.child({ module: "player-runtime", playerId });
  const cfg = (): AppConfig => deps.config.current();
  const sleeper = deps.sleeper ?? realSleeper;

  let started = false;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let traceSeq = 0;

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
    baseTimeoutMs: () => cfg().model.defaults.timeoutMs,
  });

  // ── L4 感知 / L5 知识 ──
  const perception = createPerception({
    source: adapter.world,
    bus,
    clock,
    logger,
    owners: cfg().player.owners,
  });
  const knowledge = deps.knowledge ?? createKnowledgeBase({ gameData: createGameData() });

  // ── L2 技能（kb 包成 SkillKbView：requirementsFor 取树根首分支原料，对照背包出 missing）──
  const skillKbView: SkillKbView = {
    exists: (name) => knowledge.facts.exists(name).exists,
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
  const workingMemory = createWorkingMemory({ clock, memory });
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
      sendTelemetry(
        {
          op: "trace",
          item: {
            id: t.id,
            seq: traceSeq,
            ts: t.ts,
            summary: t.summary as unknown as Record<string, unknown>,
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

  // ── 遥测发射 ──
  const connState = (): StateSummary["connection"] => {
    const s = adapter.lifecycle.status();
    return s === "idle" ? "disconnected" : s;
  };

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
      sendTelemetry({
        op: "state",
        snapshot: {
          playerId,
          connection: connState(),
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
        nextDue: now + BUS_TICK_INTERVAL_MS,
        periodMs: () => BUS_TICK_INTERVAL_MS,
        run: () => {
          bus.publish("player-runtime", "system.timer.tick", { tickMs: BUS_TICK_INTERVAL_MS });
        },
      },
    );
  };

  const tick = (): void => {
    proxyRouter.tick();
    if (!started || shuttingDown) return;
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
          void gracefulShutdown("control-stop");
        } else {
          logger.info("runtime.lifecycle.unsupported", { action: c.action });
        }
        return;
      case "command":
        bus.publish("player-runtime", "control.command", { text: c.nl, origin: "ui" }, pubOpts);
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
  const connectWithRetry = async (): Promise<void> => {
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
      logger.error("runtime.connect.failed", { code: r.error.code, error: r.error.message });
      sendTelemetry({
        op: "event",
        milestone: {
          type: "connect-failed",
          ts: clock.now(),
          detail: { code: r.error.code, message: r.error.message, attempts: CONNECT_MAX_ATTEMPTS },
        },
      });
    }
  };

  // ── 优雅关闭（9.9）──
  function gracefulShutdown(reason = "stop"): Promise<void> {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      shuttingDown = true;
      logger.info("runtime.shutdown.begin", { reason });
      try {
        await cognition.stop();
      } catch (e) {
        logger.warn("shutdown.cognition-stop-failed", { error: errText(e) });
      }
      try {
        await skillEngine.abortCurrent("cancelled");
      } catch (e) {
        logger.warn("shutdown.skill-abort-failed", { error: errText(e) });
      }
      await writeCheckpoint("shutdown");
      try {
        await adapter.lifecycle.disconnect();
      } catch (e) {
        logger.warn("shutdown.disconnect-failed", { error: errText(e) });
      }
      perception.stop();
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
        appVersion: APP_VERSION,
        playerId,
      });
      perception.start();
      await restoreAndWake();
      await connectWithRetry();
      cognition.start();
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
    }),
    bus,
    cognition,
    skillEngine,
    router: proxyRouter,
  };
}
