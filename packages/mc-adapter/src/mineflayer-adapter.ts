/**
 * Mineflayer 真实适配器（ACL 实现）。契约见 ./contracts.ts；不改动契约签名。
 *
 * 全仓唯一 import mineflayer / mineflayer-pathfinder / mineflayer-collectblock 的文件（依赖铁律 docs/10.1）。
 * 编写基线：mineflayer 4.37.1 / mineflayer-pathfinder 2.4.5 / mineflayer-collectblock 1.6.0 的声明与源码
 * （node_modules 实读核对，事件签名与 pathfinder 字段名均来自声明文件，非记忆）。
 *
 * 无真实服务器可连的环境下完成：编译级正确 + 逻辑按文档实现；
 * 所有需要真机确认的行为点标注 [M0-VERIFY]，由 M0 探针阶段验证。
 *
 * 关键设计：
 * - 状态批：spawn 就绪时先同步发布首个完整批，随后由定时器（默认 250ms）全量采样
 *   （seq 递增）；连接成功不会先于首个可决策快照暴露，原始高频事件不外泄；
 * - pathfinder 预算（docs/10.3.1）：thinkTimeout=5000ms（单次规划）、tickTimeout=40ms（单 tick），
 *   字段名经 index.d.ts 与 index.js 双重核对（bot.pathfinder.thinkTimeout / tickTimeout）；
 * - 每个动作 withTimeout 包裹 + AbortSignal 合并；超时/中断后 stopAll 尽力撤销在途控制
 *   （不承诺服务器端已发生的副作用被回滚——docs/10.3）；
 * - 错误一律归一化 ActFailure；中断与 FakeAdapter 同约定：{ kind: "unknown", detail: "aborted" }；
 * - 自动重连：end 后指数退避（backoffDelay），attempt 上限可配；手动 disconnect 不重连。
 */
import { createBot } from "mineflayer";
import type { Bot, BotOptions } from "mineflayer";
// mineflayer-pathfinder 是 CJS，其 `goals: require('./lib/goals')` 写法无法被
// cjs-module-lexer 识别为命名导出——真实 Node ESM（tsx 直跑）下命名导入 goals 会抛
// SyntaxError（vitest 的 Vite interop 掩盖了该问题，M0 探针实测暴露）。
// 必须 default 导入整个 module.exports 再解构；类型经 import type 引用。
import pathfinderPkg from "mineflayer-pathfinder";
import type { goals as PfGoals } from "mineflayer-pathfinder";
import collectBlockPkg from "mineflayer-collectblock";

const { Movements, goals, pathfinder: pathfinderPlugin } = pathfinderPkg;
const { plugin: collectBlockPlugin } = collectBlockPkg;
import { Vec3 as MfVec3 } from "vec3";
import {
  CancelledError,
  TimeoutError,
  backoffDelay,
  domainError,
  err,
  fmtVec,
  noopLogger,
  ok,
  realSleeper,
  systemClock,
  systemRng,
  toDomainError,
  withTimeout,
} from "@voxmind/core";
import type {
  ActFailure,
  ActResult,
  BlockObs,
  Clock,
  DayPhase,
  Dimension,
  DomainError,
  EntityCategory,
  EntityObs,
  EnvState,
  ILogger,
  InventoryState,
  InspectionTargetKind,
  ItemStack,
  NormalizedMcEvent,
  ObservationCertainty,
  Result,
  Rng,
  SelfState,
  Sleeper,
  StatusEffect,
  Unsub,
  Vec3,
  WorldStateBatch,
} from "@voxmind/core";
import type {
  ActOpts,
  ConnStatus,
  ContainerHandle,
  EquipDest,
  McAdapter,
  McServerConfig,
  NavGoal,
  WorldSourceView,
} from "./contracts";
import {
  inspectTargetWithSampler,
  observeSpatialContext,
  type SpatialCell,
} from "./spatial-observation";
import supportMatrix from "../support-matrix.json";

// ── 选项 ─────────────────────────────────────────────

export interface MineflayerAdapterOpts {
  /** 状态批发布间隔 ms（默认 250）。 */
  stateIntervalMs?: number;
  logger?: ILogger;
  /** Mineflayer bot 工厂；缺省使用官方 createBot。 */
  botFactory?: (options: BotOptions) => Bot;
  clock?: Clock;
  rng?: Rng;
  sleeper?: Sleeper;
  /** 实体关注半径（默认 48 格）。 */
  entityRadius?: number;
  /** 普通动作默认超时 ms（默认 10_000）。 */
  defaultActTimeoutMs?: number;
  /** moveTo 默认超时 ms（默认 60_000）。 */
  moveTimeoutMs?: number;
  /** 自动重连（默认启用；指数退避 + 抖动，docs/10.8）。 */
  reconnect?: {
    enabled?: boolean;
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
  };
}

// ── 常量（docs/10.3.1 计算预算）──────────────────────

const PATHFINDER_THINK_TIMEOUT_MS = 5000;
const PATHFINDER_TICK_TIMEOUT_MS = 40;
const COLLECT_BLOCK_CANCEL_TIMEOUT_MS = 1000;
const TARGET_MC_VERSION = "1.21.1";
const MINEFLAYER_MAX_OXYGEN_LEVEL = 20;
const MINECRAFT_AIR_TICKS_PER_LEVEL = 15;
const MINECRAFT_MAX_AIR_TICKS =
  MINEFLAYER_MAX_OXYGEN_LEVEL * MINECRAFT_AIR_TICKS_PER_LEVEL;

/**
 * mineflayer-pathfinder 的 stop() 只置 stopPathing 标志；必须紧接 setGoal(null)
 * 触发 resetPath 消费标志，否则 path_stop 会迟到并取消下一次导航。
 */
export function stopPathfinderNow(pathfinder: {
  stop(): void;
  setGoal(goal: null): void;
}): void {
  pathfinder.stop();
  pathfinder.setGoal(null);
}

/**
 * Mineflayer 使用 0–20 个气泡表示氧气，核心契约统一使用 0–300 air ticks。
 * 协议元数据偶尔会短暂上报超范围值；按满氧限界，避免由异常值造成假溺水反射。
 */
export function normalizeMineflayerAir(oxygenLevel: number): number {
  if (!Number.isFinite(oxygenLevel)) return MINECRAFT_MAX_AIR_TICKS;
  const boundedLevel = Math.min(
    MINEFLAYER_MAX_OXYGEN_LEVEL,
    Math.max(0, oxygenLevel),
  );
  return Math.round(boundedLevel * MINECRAFT_AIR_TICKS_PER_LEVEL);
}

// mineflayer 派生类型（不直接依赖 prismarine-*，避免额外声明依赖）
type MfBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
type MfEntity = Bot["entity"];
type MfItem = NonNullable<Bot["heldItem"]>;
type MfContainer = Awaited<ReturnType<Bot["openContainer"]>>;

// ── 失败构造 ─────────────────────────────────────────

class ActError extends Error {
  constructor(readonly failure: ActFailure) {
    super(`act failure: ${failure.reason.kind}`);
    this.name = "ActError";
  }
}

const precondition = (missing: string): ActFailure => ({
  reason: { kind: "precondition", missing },
  recoverable: true,
});

const blockedFailure = (detail: string): ActFailure => ({
  reason: { kind: "blocked", detail },
  recoverable: true,
});

const notConnected = (): ActFailure => ({
  reason: { kind: "precondition", missing: "connection" },
  recoverable: false,
});

const abortedFailure = (): ActFailure => ({
  reason: { kind: "unknown", detail: "aborted" },
  recoverable: true,
  observations: "action aborted (AbortSignal or stopAll)",
});

/** 上游异常 → 结构化 ActFailure（pathfinder goto 的错误名来自 lib/goto.js 实读）。 */
const normalizeActError = (e: unknown): ActFailure => {
  if (e instanceof ActError) return e.failure;
  if (e instanceof TimeoutError) return { reason: { kind: "timeout" }, recoverable: true };
  if (e instanceof CancelledError) return abortedFailure();
  if (e instanceof Error) {
    switch (e.name) {
      case "NoPath":
        return { reason: { kind: "unreachable" }, recoverable: true, observations: e.message };
      case "Timeout": // pathfinder 规划超时
        return { reason: { kind: "timeout" }, recoverable: true, observations: e.message };
      case "GoalChanged":
      case "PathStopped":
        return abortedFailure();
      case "UnresolvedDependency":
        return { reason: { kind: "unsupported", detail: e.message }, recoverable: true };
      case "NoItem":
        return precondition("harvest-tool");
      case "NoChests":
        return { reason: { kind: "inventory-full" }, recoverable: true, observations: e.message };
      default:
        return {
          reason: { kind: "adapter-error", detail: `${e.name}: ${e.message}` },
          recoverable: true,
        };
    }
  }
  return { reason: { kind: "unknown", detail: String(e) }, recoverable: false };
};

// ── 采样归一化 ───────────────────────────────────────

const toMf = (v: Vec3): MfVec3 => new MfVec3(v.x, v.y, v.z);

const toItemStack = (it: MfItem): ItemStack => ({
  name: it.name,
  count: it.count,
  ...(typeof it.slot === "number" ? { slot: it.slot } : {}),
  ...(typeof it.maxDurability === "number" &&
  it.maxDurability > 0 &&
  Number.isFinite(it.durabilityUsed)
    ? { durabilityLeft: Math.max(0, 1 - it.durabilityUsed / it.maxDurability) }
    : {}),
});

/** [M0-VERIFY] bot.game.dimension 实测值可能带 "minecraft:" 前缀，按包含关系归一。 */
const normalizeDimension = (d: string): Dimension => {
  if (d.includes("nether")) return "the_nether";
  if (d.includes("end")) return "the_end";
  return "overworld";
};

const phaseOf = (timeOfDay: number): DayPhase => {
  if (timeOfDay < 12000) return "day";
  if (timeOfDay < 13800) return "dusk";
  if (timeOfDay < 22300) return "night";
  return "dawn";
};

/** minecraft-data entity.type → 我们的分类（1.21.1 取值经 node 探针实测，见包 README）。 */
const CATEGORY_BY_TYPE: Record<string, EntityCategory> = {
  player: "player",
  hostile: "hostile",
  animal: "passive",
  passive: "passive",
  water_creature: "passive",
  ambient: "passive",
  mob: "neutral",
  living: "neutral",
};

// ── 工厂 ─────────────────────────────────────────────

export function createMineflayerAdapter(opts?: MineflayerAdapterOpts): McAdapter {
  const log = (opts?.logger ?? noopLogger).child({ module: "mc-adapter" });
  const botFactory = opts?.botFactory ?? createBot;
  const clock = opts?.clock ?? systemClock;
  const rng = opts?.rng ?? systemRng();
  const sleeper = opts?.sleeper ?? realSleeper;
  const stateIntervalMs = opts?.stateIntervalMs ?? 250;
  const entityRadius = opts?.entityRadius ?? 48;
  const defaultActTimeoutMs = opts?.defaultActTimeoutMs ?? 10_000;
  const moveTimeoutMs = opts?.moveTimeoutMs ?? 60_000;
  const reconnectEnabled = opts?.reconnect?.enabled ?? true;
  const reconnectPolicy = {
    maxAttempts: opts?.reconnect?.maxAttempts ?? 6,
    baseDelayMs: opts?.reconnect?.baseDelayMs ?? 1000,
    maxDelayMs: opts?.reconnect?.maxDelayMs ?? 30_000,
    jitterRatio: 0.2,
  };

  let bot: Bot | null = null;
  let status: ConnStatus = "idle";
  let savedCfg: McServerConfig | null = null;
  let manualDisconnect = false;
  let reconnecting = false;
  let reconnectGeneration = 0;
  let pathfinderLoaded = false;
  let collectBlockLoaded = false;
  let seq = 0;
  let stateTimer: ReturnType<typeof setInterval> | undefined;

  const stateCbs = new Set<(b: WorldStateBatch) => void>();
  const eventCbs = new Set<(e: NormalizedMcEvent) => void>();
  const chatCbs = new Set<(m: { username: string; text: string; ts: number }) => void>();
  const connectedCbs = new Set<() => void>();
  const kickedCbs = new Set<(reason: string) => void>();
  const endCbs = new Set<(reason?: string) => void>();
  const errorCbs = new Set<(e: DomainError) => void>();

  const safeCb = (fn: () => void, label: string): void => {
    try {
      fn();
    } catch (e) {
      log.warn("mc.callback_error", { label, error: String(e) });
    }
  };

  const emitEvent = (e: NormalizedMcEvent): void => {
    for (const cb of [...eventCbs]) safeCb(() => cb(e), `event:${e.kind}`);
  };

  // —— 采样 ——

  const mapEffects = (b: Bot, ent: MfEntity): StatusEffect[] => {
    const raw: unknown = ent.effects;
    if (raw == null) return [];
    // [M0-VERIFY] prismarine-entity 声明 effects: Effect[]；运行时曾观察到按 id 键控对象，两种都兼容
    const list: unknown[] = Array.isArray(raw) ? raw : Object.values(raw);
    const out: StatusEffect[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const ef = item as { id?: unknown; amplifier?: unknown; duration?: unknown };
      if (typeof ef.id !== "number") continue;
      out.push({
        name: b.registry.effects[ef.id]?.name ?? String(ef.id),
        amplifier: typeof ef.amplifier === "number" ? ef.amplifier : 0,
        durationTicks: typeof ef.duration === "number" ? ef.duration : 0,
      });
    }
    return out;
  };

  const sampleSelf = (b: Bot): SelfState | null => {
    const ent = b.entity;
    if (ent == null) return null;
    const feetBlock = b.blockAt(ent.position);
    return {
      position: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
      velocity: { x: ent.velocity.x, y: ent.velocity.y, z: ent.velocity.z },
      yaw: ent.yaw,
      pitch: ent.pitch,
      health: b.health,
      food: b.food,
      saturation: b.foodSaturation,
      air: normalizeMineflayerAir(b.oxygenLevel),
      xpLevel: b.experience.level,
      onGround: ent.onGround,
      inWater: feetBlock?.name === "water",
      inLava: feetBlock?.name === "lava",
      effects: mapEffects(b, ent),
      gameMode: b.game.gameMode,
      isSleeping: b.isSleeping,
      dimension: normalizeDimension(b.game.dimension),
    };
  };

  const classify = (b: Bot, ent: MfEntity): EntityCategory => {
    if (ent.type === "player" || ent.username !== undefined) return "player";
    if (ent.name === undefined) return "unknown";
    const info = b.registry.entitiesByName[ent.name];
    if (info === undefined) return "unknown";
    return CATEGORY_BY_TYPE[info.type] ?? "other";
  };

  const sampleEntities = (b: Bot): EntityObs[] => {
    const selfEnt = b.entity;
    const out: EntityObs[] = [];
    if (selfEnt == null) return out;
    for (const ent of Object.values(b.entities)) {
      if (ent == null || ent.id === selfEnt.id) continue;
      const d = selfEnt.position.distanceTo(ent.position);
      if (d > entityRadius) continue;
      out.push({
        id: ent.id,
        kind: ent.name ?? "unknown",
        category: classify(b, ent),
        position: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
        distance: d,
        ...(typeof ent.health === "number" ? { health: ent.health } : {}),
        ...(ent.username !== undefined ? { username: ent.username } : {}),
        aimingAtMe: "unknown", // 数据不足不伪装（docs/04）；姿态推断留给感知层
      });
    }
    return out;
  };

  const armorItem = (b: Bot, dest: "head" | "torso" | "legs" | "feet"): ItemStack | undefined => {
    const idx = b.getEquipmentDestSlot(dest); // [M0-VERIFY] 槽位名映射
    const it = b.inventory.slots[idx];
    return it != null ? toItemStack(it) : undefined;
  };

  const sampleInventory = (b: Bot): InventoryState => {
    const held = b.heldItem;
    const head = armorItem(b, "head");
    const chest = armorItem(b, "torso");
    const legs = armorItem(b, "legs");
    const feet = armorItem(b, "feet");
    return {
      items: b.inventory.items().map(toItemStack),
      freeSlots: b.inventory.emptySlotCount(),
      ...(held != null ? { heldItem: toItemStack(held) } : {}),
      armor: {
        ...(head !== undefined ? { head } : {}),
        ...(chest !== undefined ? { chest } : {}),
        ...(legs !== undefined ? { legs } : {}),
        ...(feet !== undefined ? { feet } : {}),
      },
    };
  };

  // biome/lightLevel 暂缺（无法离线核实稳定取法，契约允许省略、禁止默认值伪装）[M0-VERIFY]
  const sampleEnv = (b: Bot): EnvState => ({
    timeOfDay: b.time.timeOfDay,
    phase: phaseOf(b.time.timeOfDay),
    weather: b.thunderState > 0 ? "thunder" : b.isRaining ? "rain" : "clear",
    dimension: normalizeDimension(b.game.dimension),
  });

  const publishState = (): void => {
    const b = bot;
    if (b == null || status !== "connected") return;
    try {
      const self = sampleSelf(b);
      if (self == null) return;
      seq += 1;
      const batch: WorldStateBatch = {
        seq,
        ts: clock.now(),
        self,
        entities: sampleEntities(b),
        inventory: sampleInventory(b),
        env: sampleEnv(b),
      };
      for (const cb of [...stateCbs]) safeCb(() => cb(batch), "onState");
    } catch (e) {
      // 单次采样异常不能击穿 setInterval 或连接生命周期；下个批次仍可恢复。
      log.warn("mc.state_publish_failed", { error: String(e) });
    }
  };

  const startStateTimer = (): void => {
    stopStateTimer();
    stateTimer = setInterval(publishState, stateIntervalMs);
  };
  const stopStateTimer = (): void => {
    if (stateTimer !== undefined) {
      clearInterval(stateTimer);
      stateTimer = undefined;
    }
  };

  // —— 连接生命周期 ——

  const reconnectCancelled = (message = "自动重连已取消"): Result<void, DomainError> =>
    err(domainError("mc-reconnect-cancelled", message));

  const isReconnectCurrent = (generation: number): boolean =>
    generation === reconnectGeneration && !manualDisconnect && savedCfg !== null;

  const reconnectLoop = async (
    cfg: McServerConfig,
    generation: number,
  ): Promise<Result<void, DomainError>> => {
    let last: Result<void, DomainError> = err(
      domainError("mc-reconnect-failed", "自动重连未成功", { retryable: true }),
    );
    let connectedAtLeastOnce = false;
    try {
      for (let attempt = 1; attempt <= reconnectPolicy.maxAttempts; attempt++) {
        if (!isReconnectCurrent(generation)) return reconnectCancelled();
        const delay = backoffDelay(reconnectPolicy, attempt, rng);
        log.info("mc.reconnect_wait", { attempt, delayMs: delay });
        await sleeper(delay);
        if (!isReconnectCurrent(generation)) return reconnectCancelled();
        try {
          last = await connectOnce(cfg);
        } catch (e) {
          last = err(toDomainError(e, "mc-connect"));
        }
        if (!isReconnectCurrent(generation)) return reconnectCancelled();
        if (last.ok) {
          connectedAtLeastOnce = true;
          log.info("mc.reconnect_ok", { attempt });
          return last;
        }
        log.warn("mc.reconnect_fail", { attempt, error: last.error.message });
      }
      log.error("mc.reconnect_giveup", { attempts: reconnectPolicy.maxAttempts });
      return last;
    } catch (e) {
      const failure = err(toDomainError(e, "mc-reconnect"));
      log.error("mc.reconnect.error", { error: failure.error.message });
      return failure;
    } finally {
      if (generation === reconnectGeneration) {
        reconnecting = false;
        // 连接刚恢复又立即断开时，启动下一轮退避；单纯连续失败则遵守本轮上限。
        if (
          connectedAtLeastOnce &&
          !manualDisconnect &&
          savedCfg !== null &&
          status !== "connected"
        ) {
          scheduleReconnect();
        }
      }
    }
  };

  function scheduleReconnect(): void {
    if (!reconnectEnabled || manualDisconnect || savedCfg === null || reconnecting) return;
    const cfg = savedCfg;
    const generation = ++reconnectGeneration;
    reconnecting = true;
    const p = reconnectLoop(cfg, generation);
    void p.catch((e: unknown) => {
      log.error("mc.reconnect.unhandled", { error: String(e) });
    });
  }

  const handleEnd = (b: Bot, reason?: string): void => {
    if (bot !== b) return;
    stopStateTimer();
    pathfinderLoaded = false;
    collectBlockLoaded = false;
    if (status !== "kicked") status = "disconnected";
    for (const cb of [...endCbs]) safeCb(() => cb(reason), "onEnd");
    emitEvent({
      kind: "disconnected",
      ...(reason !== undefined ? { reason } : {}),
      ts: clock.now(),
    });
    scheduleReconnect();
  };

  const wireBot = (b: Bot): void => {
    b.on("chat", (username, message) => {
      if (bot !== b) return;
      if (username === b.username) return;
      const ts = clock.now();
      emitEvent({ kind: "chat", username, text: message, ts });
      for (const cb of [...chatCbs]) safeCb(() => cb({ username, text: message, ts }), "onMessage");
    });
    b.on("health", () => {
      if (bot !== b) return;
      emitEvent({ kind: "health", health: b.health, food: b.food, ts: clock.now() });
    });
    b.on("death", () => {
      if (bot !== b) return;
      const pos = b.entity?.position;
      emitEvent({
        kind: "death",
        ts: clock.now(),
        ...(pos != null ? { deathPosition: { x: pos.x, y: pos.y, z: pos.z } } : {}),
      });
    });
    b.on("respawn", () => {
      if (bot !== b) return;
      emitEvent({ kind: "respawn", ts: clock.now() });
    });
    b.on("kicked", (reason) => {
      if (bot !== b) return;
      status = "kicked";
      for (const cb of [...kickedCbs]) safeCb(() => cb(reason), "onKicked");
      emitEvent({ kind: "kicked", reason, ts: clock.now() });
      scheduleReconnect();
    });
    b.on("end", (reason) => handleEnd(b, reason));
    b.on("error", (e) => {
      if (bot !== b) return;
      const de = toDomainError(e, "mc-runtime");
      log.warn("mc.bot_error", { error: de.message });
      for (const cb of [...errorCbs]) safeCb(() => cb(de), "onError");
    });
    b.on("playerCollect", (collector, collected) => {
      if (bot !== b) return;
      if (collector.id !== b.entity?.id) return;
      const dropped = collected.getDroppedItem(); // [M0-VERIFY] 掉落物实体解析
      if (dropped != null) {
        emitEvent({ kind: "itemPickup", item: toItemStack(dropped), ts: clock.now() });
      }
    });
    b.on("messagestr", (message, position) => {
      if (bot !== b) return;
      if (position === "system" || position === "game_info") {
        emitEvent({ kind: "serverMessage", text: message, ts: clock.now() });
      }
    });
  };

  const onBotReady = (b: Bot): void => {
    if (bot !== b || manualDisconnect) {
      try {
        b.quit();
      } catch (e) {
        log.debug("mc.stale_bot_quit_failed", { error: String(e) });
      }
      return;
    }
    status = "connected";
    pathfinderLoaded = false;
    collectBlockLoaded = false;
    try {
      b.loadPlugin(pathfinderPlugin);
      b.pathfinder.setMovements(new Movements(b));
      // docs/10.3.1 计算预算：字段名经 pathfinder index.js 实读核对
      b.pathfinder.thinkTimeout = PATHFINDER_THINK_TIMEOUT_MS;
      b.pathfinder.tickTimeout = PATHFINDER_TICK_TIMEOUT_MS;
      pathfinderLoaded = true;
    } catch (e) {
      log.error("mc.pathfinder_load_failed", { error: String(e) });
    }
    try {
      b.loadPlugin(collectBlockPlugin);
      if (b.collectBlock != null) {
        // 上游默认会把 dontMineUnderFallingBlock/dontCreateFlow 改为 false；
        // 禁用其独立 Movements，统一复用 Adapter 已配置的安全 pathfinder 策略。
        delete b.collectBlock.movements;
        collectBlockLoaded = true;
      } else {
        log.warn("mc.collectblock_load_failed", { error: "plugin did not attach bot.collectBlock" });
      }
    } catch (e) {
      log.warn("mc.collectblock_load_failed", { error: String(e) });
    }
    wireBot(b);
    // spawn 已保证实体、背包与维度就绪。必须先发布完整世界批，再对外宣告 connected；
    // 否则 runtime 的恢复决策可能把“尚未采样”误当成空背包并错过目标验收。
    publishState();
    startStateTimer();
    for (const cb of [...connectedCbs]) safeCb(cb, "onConnected");
    emitEvent({ kind: "connected", ts: clock.now() });
  };

  const connectOnce = (cfg: McServerConfig): Promise<Result<void, DomainError>> =>
    new Promise((resolve) => {
      status = "connecting";
      const botOpts: BotOptions = {
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        auth: cfg.auth,
        version: cfg.version,
        hideErrors: true, // 错误经我们的 error 事件归一化，不让 mineflayer 裸打印
        ...(cfg.profilesFolder !== undefined ? { profilesFolder: cfg.profilesFolder } : {}),
      };
      let b: Bot;
      try {
        b = botFactory(botOpts);
      } catch (e) {
        status = "disconnected";
        resolve(err(toDomainError(e, "mc-connect")));
        return;
      }
      bot = b;
      let settled = false;
      const settle = (r: Result<void, DomainError>): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      b.once("spawn", () => {
        if (bot !== b || manualDisconnect) {
          if (bot === b) status = "disconnected";
          try {
            b.quit();
          } catch (e) {
            log.debug("mc.cancelled_bot_quit_failed", { error: String(e) });
          }
          settle(reconnectCancelled());
          return;
        }
        onBotReady(b);
        settle(ok(undefined));
      });
      b.once("error", (e) => {
        if (!settled) {
          if (bot === b) status = "disconnected";
          settle(err(toDomainError(e, "mc-connect")));
        }
      });
      b.once("kicked", (reason) => {
        if (!settled) {
          if (bot === b) status = "kicked";
          settle(err(domainError("mc-kicked", reason, { retryable: true })));
        }
      });
      b.once("end", (reason) => {
        if (!settled) {
          if (bot === b) status = "disconnected";
          settle(err(domainError("mc-connect-end", reason, { retryable: true })));
        }
      });
    });

  // —— 动作管线 ——

  const raceAbort = <T,>(p: Promise<T>, signal: AbortSignal): Promise<T> => {
    if (signal.aborted) return Promise.reject(new CancelledError("aborted"));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new CancelledError("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  };

  const collectBlockReady = (b: Bot): boolean =>
    collectBlockLoaded &&
    pathfinderLoaded &&
    b.collectBlock != null &&
    (b as Bot & { tool?: unknown }).tool != null;

  const safeStopAll = async (): Promise<void> => {
    const b = bot;
    if (b == null) return;
    if (collectBlockReady(b)) {
      try {
        await withTimeout(
          async () => await b.collectBlock.cancelTask(),
          COLLECT_BLOCK_CANCEL_TIMEOUT_MS,
          "collectBlock.cancelTask",
        );
      } catch (e) {
        log.warn("mc.collectblock_cancel_failed", { error: String(e) });
      }
    }
    try {
      if (pathfinderLoaded) {
        stopPathfinderNow(b.pathfinder);
      }
      b.stopDigging();
      b.clearControlStates();
      b.deactivateItem();
    } catch (e) {
      log.warn("mc.stop_all_error", { error: String(e) });
    }
  };

  const runAct = async (
    label: string,
    o: ActOpts | undefined,
    defaultTimeout: number,
    work: (b: Bot, signal: AbortSignal) => Promise<void>,
  ): Promise<ActResult> => {
    const b = bot;
    if (b == null || status !== "connected") return err(notConnected());
    const timeoutMs = o?.timeoutMs ?? defaultTimeout;
    try {
      await withTimeout(
        async (timeoutSignal) => {
          const signal =
            o?.signal !== undefined ? AbortSignal.any([timeoutSignal, o.signal]) : timeoutSignal;
          await raceAbort(work(b, signal), signal);
        },
        timeoutMs,
        label,
      );
      return ok({});
    } catch (e) {
      const failure = normalizeActError(e);
      if (
        failure.reason.kind === "timeout" ||
        (failure.reason.kind === "unknown" && failure.reason.detail === "aborted")
      ) {
        // 尽力撤销在途控制；服务器端已发生的副作用无法谎称回滚（docs/10.3）
        await safeStopAll();
      }
      log.debug("mc.act_failed", { label, reason: failure.reason.kind });
      return err(failure);
    }
  };

  const findItem = (b: Bot, name: string): MfItem => {
    const it = b.inventory.items().find((i) => i.name === name);
    if (it === undefined) throw new ActError(precondition(name));
    return it;
  };

  const buildGoal = (b: Bot, goal: NavGoal): PfGoals.Goal => {
    if (goal.kind === "pos") {
      return new goals.GoalNear(goal.pos.x, goal.pos.y, goal.pos.z, goal.range ?? 1);
    }
    if (goal.kind === "block-reach") {
      return new goals.GoalLookAtBlock(toMf(goal.pos), b.world, {
        reach: goal.reach ?? 5,
        entityHeight: 1.65,
      });
    }
    if (goal.kind === "follow") {
      const ent = b.entities[goal.entityId];
      if (ent == null) throw new ActError(precondition(`entity:${goal.entityId}`));
      return new goals.GoalFollow(ent, goal.range ?? 2);
    }
    // flee：GoalInvert(GoalNear(from, distance)) —— 离开 from 至少 distance
    return new goals.GoalInvert(new goals.GoalNear(goal.from.x, goal.from.y, goal.from.z, goal.distance));
  };

  const DEST_MAP: Record<EquipDest, "hand" | "head" | "torso" | "legs" | "feet" | "off-hand"> = {
    hand: "hand",
    "off-hand": "off-hand",
    head: "head",
    chest: "torso",
    legs: "legs",
    feet: "feet",
  };

  const requireBlockAt = (b: Bot, pos: Vec3, label: string): MfBlock => {
    const block = b.blockAt(toMf(pos));
    if (block == null) throw new ActError(precondition(`${label}@${fmtVec(pos)}`));
    return block;
  };

  const act: McAdapter["act"] = {
    moveTo: (goal, o) =>
      runAct("moveTo", o, moveTimeoutMs, async (b) => {
        const g = buildGoal(b, goal);
        await b.pathfinder.goto(g);
      }),

    surface: (o) =>
      runAct("surface", o, 15_000, async (b, signal) => {
        const startedOxygen = b.oxygenLevel;
        if (startedOxygen >= MINEFLAYER_MAX_OXYGEN_LEVEL) return;
        let previousOxygen = startedOxygen;
        await safeStopAll();
        b.setControlState("jump", true);
        try {
          for (;;) {
            if (signal.aborted) throw new CancelledError("surface aborted");
            await raceAbort(b.waitForTicks(2), signal);
            const currentOxygen = b.oxygenLevel;
            if (currentOxygen > previousOxygen) return;
            previousOxygen = currentOxygen;
          }
        } finally {
          b.setControlState("jump", false);
        }
      }),

    collectBlock: (pos, o) =>
      runAct("collectBlock", o, moveTimeoutMs, async (b) => {
        if (!collectBlockReady(b)) {
          throw new ActError({
            reason: { kind: "unsupported", detail: "mineflayer-collectblock 未就绪" },
            recoverable: true,
          });
        }
        const block = requireBlockAt(b, pos, "block");
        await b.collectBlock.collect(block);
      }),

    dig: (pos, o) =>
      runAct("dig", o, 30_000, async (b) => {
        const block = requireBlockAt(b, pos, "block");
        if (!b.canDigBlock(block)) throw new ActError(blockedFailure(`cannot dig ${block.name}`));
        await b.dig(block);
      }),

    placeBlock: (refPos, face, itemName, o) =>
      runAct("placeBlock", o, defaultActTimeoutMs, async (b) => {
        const ref = requireBlockAt(b, refPos, "block");
        const item = findItem(b, itemName);
        await b.equip(item, "hand");
        await b.placeBlock(ref, toMf(face));
      }),

    attack: (entityId, o) =>
      runAct("attack", o, defaultActTimeoutMs, (b) => {
        const ent = b.entities[entityId];
        if (ent == null) {
          throw new ActError({
            reason: { kind: "target-missing", target: `entity:${entityId}` },
            recoverable: true,
          });
        }
        b.attack(ent);
        return Promise.resolve();
      }),

    activateEntity: (entityId, o) =>
      runAct("activateEntity", o, defaultActTimeoutMs, (b) => {
        const ent = b.entities[entityId];
        if (ent == null) {
          throw new ActError({
            reason: { kind: "target-missing", target: `entity:${entityId}` },
            recoverable: true,
          });
        }
        b.activateEntity(ent);
        return Promise.resolve();
      }),

    useItem: (o) =>
      runAct("useItem", o, defaultActTimeoutMs, (b) => {
        b.activateItem(o?.hand === "off-hand");
        return Promise.resolve();
      }),

    consume: (itemName, o) =>
      runAct("consume", o, defaultActTimeoutMs, async (b) => {
        if (b.heldItem?.name !== itemName) {
          const item = findItem(b, itemName);
          await b.equip(item, "hand");
        }
        await b.consume();
      }),

    equip: (itemName, dest, o) =>
      runAct("equip", o, defaultActTimeoutMs, async (b) => {
        const item = findItem(b, itemName);
        await b.equip(item, DEST_MAP[dest]);
      }),

    craft: (itemName, crafts, o) =>
      runAct("craft", o, 30_000, async (b) => {
        const itemInfo = b.registry.itemsByName[itemName];
        if (itemInfo === undefined) throw new ActError(precondition(`item:${itemName}`));
        let table: MfBlock | null = null;
        if (o?.craftingTable !== undefined) {
          table = requireBlockAt(b, o.craftingTable, "crafting_table");
        }
        const recipe = b.recipesFor(itemInfo.id, null, 1, table)[0];
        if (recipe === undefined) throw new ActError(precondition(`recipe:${itemName}`));
        await b.craft(recipe, crafts, table ?? undefined);
      }),

    smelt: (inputItem, count, furnacePos, fuelItem, o) =>
      runAct("smelt", o, count * 15_000 + 15_000, async (b, signal) => {
        const inputInfo = b.registry.itemsByName[inputItem];
        if (inputInfo === undefined) throw new ActError(precondition(`item:${inputItem}`));
        const fuelInfo = b.registry.itemsByName[fuelItem];
        if (fuelInfo === undefined) throw new ActError(precondition(`item:${fuelItem}`));
        const furnaceBlock = requireBlockAt(b, furnacePos, "furnace");
        if (!furnaceBlock.name.includes("furnace")) {
          throw new ActError(precondition(`furnace@${fmtVec(furnacePos)}`));
        }
        const furnace = await b.openFurnace(furnaceBlock);
        try {
          const fuelCount = Math.max(1, Math.ceil(count / 8)); // 煤类 1 个 ≈ 8 次熔炼 [M0-VERIFY]
          await furnace.putFuel(fuelInfo.id, null, fuelCount);
          await furnace.putInput(inputInfo.id, null, count);
          let taken = 0;
          while (taken < count) {
            if (signal.aborted) throw new CancelledError("smelt aborted");
            await b.waitForTicks(20); // 每秒轮询产出 [M0-VERIFY] furnace update 事件驱动更优
            const out: MfItem | null = furnace.outputItem();
            if (out != null && out.count > 0) {
              await furnace.takeOutput();
              taken += out.count;
            }
          }
        } finally {
          furnace.close();
        }
      }),

    openContainer: async (pos, o): Promise<Result<ContainerHandle, ActFailure>> => {
      const b = bot;
      if (b == null || status !== "connected") return err(notConnected());
      const timeoutMs = o?.timeoutMs ?? defaultActTimeoutMs;
      try {
        const handle = await withTimeout(
          async () => {
            const block = requireBlockAt(b, pos, "container");
            const win = await b.openContainer(block);
            return makeContainerHandle(b, win);
          },
          timeoutMs,
          "openContainer",
        );
        return ok(handle);
      } catch (e) {
        return err(normalizeActError(e));
      }
    },

    dropItem: (itemName, count, o) =>
      runAct("dropItem", o, defaultActTimeoutMs, async (b) => {
        const item = findItem(b, itemName);
        if (count === undefined) await b.tossStack(item);
        else await b.toss(item.type, null, count);
      }),

    sleep: (bedPos, o) =>
      runAct("sleep", o, defaultActTimeoutMs, async (b) => {
        const block = requireBlockAt(b, bedPos, "bed");
        if (!b.isABed(block)) throw new ActError(precondition(`bed@${fmtVec(bedPos)}`));
        await b.sleep(block);
      }),

    wake: (o) =>
      runAct("wake", o, defaultActTimeoutMs, async (b) => {
        await b.wake();
      }),

    lookAt: (pos, o) =>
      runAct("lookAt", o, defaultActTimeoutMs, async (b) => {
        await b.lookAt(toMf(pos));
      }),

    activateBlock: (pos, o) =>
      runAct("activateBlock", o, defaultActTimeoutMs, async (b) => {
        const block = requireBlockAt(b, pos, "block");
        await b.activateBlock(block);
      }),

    stopAll: () => safeStopAll(),
  };

  const makeContainerHandle = (b: Bot, win: MfContainer): ContainerHandle => ({
    list: () => win.containerItems().map(toItemStack),
    deposit: async (itemName, count): Promise<ActResult> => {
      const info = b.registry.itemsByName[itemName];
      if (info === undefined) return err(precondition(`item:${itemName}`));
      try {
        await win.deposit(info.id, null, count);
        return ok({});
      } catch (e) {
        return err(normalizeActError(e));
      }
    },
    withdraw: async (itemName, count): Promise<ActResult> => {
      const info = b.registry.itemsByName[itemName];
      if (info === undefined) return err(precondition(`item:${itemName}`));
      try {
        await win.withdraw(info.id, null, count);
        return ok({});
      } catch (e) {
        return err(normalizeActError(e));
      }
    },
    close: () => {
      win.close();
      return Promise.resolve();
    },
  });

  // —— IWorldSource ——

  const toBlockObs = (block: MfBlock): BlockObs => ({
    name: block.name,
    position: {
      x: block.position.x,
      y: block.position.y,
      z: block.position.z,
    },
  });

  const sampleSpatialCell = (b: Bot, position: Vec3): SpatialCell => {
    const block = b.blockAt(
      new MfVec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)),
    );
    if (block === null) return { loaded: false, block: null, passable: false };
    const name = block.name;
    const liquid = name.includes("lava")
      ? ("lava" as const)
      : name.includes("water")
        ? ("water" as const)
        : undefined;
    return {
      loaded: true,
      block: toBlockObs(block),
      passable: block.shapes.length === 0,
      ...(block.shapes.length > 0
        ? { collisionTop: Math.max(...block.shapes.map((shape) => shape[4] ?? 0)) }
        : {}),
      ...(liquid !== undefined ? { liquid } : {}),
    };
  };

  const inspectLiveTarget = (
    b: Bot,
    target: Vec3,
    kind: InspectionTargetKind,
    entityId?: number,
  ): ReturnType<WorldSourceView["inspectTarget"]> => {
    const self = sampleSelf(b);
    if (self === null) return null;
    const targetEntity = kind === "entity" && entityId !== undefined
      ? b.entities[entityId]
      : undefined;
    const resolvedTarget = targetEntity === undefined
      ? target
      : {
          x: targetEntity.position.x,
          y: targetEntity.position.y,
          z: targetEntity.position.z,
        };
    const targetPos = new MfVec3(
      Math.floor(resolvedTarget.x),
      Math.floor(resolvedTarget.y),
      Math.floor(resolvedTarget.z),
    );
    const rawTargetBlock = b.blockAt(targetPos);
    const loaded = rawTargetBlock !== null;
    const blockExists =
      rawTargetBlock !== null &&
      rawTargetBlock.name !== "air" &&
      !rawTargetBlock.name.endsWith("_air");
    const targetExists: ObservationCertainty =
      kind === "entity"
        ? entityId === undefined
          ? "unknown"
          : targetEntity === undefined
            ? loaded
              ? "no"
              : "unknown"
            : "yes"
        : !loaded
          ? "unknown"
          : kind === "block"
          ? blockExists
            ? "yes"
            : "no"
          : "unknown";
    const eyeHeight = Math.max(0.4, Math.min(1.62, b.entity.height * 0.9));
    const inspected = inspectTargetWithSampler({
      self,
      target: resolvedTarget,
      kind,
      targetExists,
      ...(kind === "block" && blockExists && rawTargetBlock !== null
        ? { targetBlock: toBlockObs(rawTargetBlock) }
        : {}),
      sample: (position) => sampleSpatialCell(b, position),
      eyeHeight,
    });
    if (!loaded || inspected.distance > 64) return inspected;

    try {
      const lineOfSight: "clear" | "blocked" | "unknown" =
        kind === "block" && rawTargetBlock !== null && blockExists
          ? b.canSeeBlock(rawTargetBlock)
            ? "clear"
            : "blocked"
          : inspected.lineOfSight;
      const interactableNow: ObservationCertainty =
        inspected.targetExists === "no" ||
        inspected.withinReach === "no" ||
        lineOfSight === "blocked"
          ? "no"
          : inspected.targetExists === "unknown" || lineOfSight === "unknown"
            ? "unknown"
            : "yes";
      return {
        ...inspected,
        lineOfSight,
        interactableNow,
      };
    } catch (e) {
      log.warn("mc.target_inspection_error", { error: String(e) });
      return { ...inspected, lineOfSight: "unknown", interactableNow: "unknown" };
    }
  };

  const view: WorldSourceView = {
    self: () => {
      const b = bot;
      return b != null && status === "connected" ? sampleSelf(b) : null;
    },
    inventory: () => {
      const b = bot;
      return b != null && status === "connected" ? sampleInventory(b) : null;
    },
    env: () => {
      const b = bot;
      return b != null && status === "connected" ? sampleEnv(b) : null;
    },
    entities: () => {
      const b = bot;
      return b != null && status === "connected" ? sampleEntities(b) : [];
    },
    blockAt: (pos) => {
      const b = bot;
      // 未完成握手的 bot 尚未注入完整插件方法（e2e 冒烟实测）：必须判连接状态
      if (b == null || status !== "connected") return null;
      const block = b.blockAt(toMf(pos));
      return block != null
        ? { name: block.name, position: { x: block.position.x, y: block.position.y, z: block.position.z } }
        : null;
    },
    findBlocks: (names, o) => {
      const b = bot;
      // 断线/未握手时诚实返回空（否则 b.findBlocks 未注入会抛错，冒烟实测缺陷）
      if (b == null || status !== "connected") return [];
      const ids: number[] = [];
      for (const n of names) {
        const info = b.registry.blocksByName[n];
        if (info !== undefined) ids.push(info.id);
      }
      if (ids.length === 0) return [];
      const positions = b.findBlocks({ matching: ids, maxDistance: o.maxDist, count: o.count });
      const out: BlockObs[] = [];
      for (const p of positions) {
        const block = b.blockAt(p);
        if (block != null) out.push({ name: block.name, position: { x: p.x, y: p.y, z: p.z } });
      }
      return out;
    },
    // blockAt 为 null ⇔ 区块未加载：诚实代理，不猜测
    isChunkLoaded: (pos) => {
      const b = bot;
      return b != null && status === "connected" && b.blockAt(toMf(pos)) !== null;
    },
    // 10.3.1：按 tickTimeout 分片推进生成器，并在分片之间让出事件循环；
    // getPathTo 只取首个分片，长于 40ms 的路径会被误报 unknown，不能用于接地判断。
    pathProbe: async (to, budgetMs) => {
      const b = bot;
      if (b == null || !pathfinderLoaded || status !== "connected") {
        return "unknown" as const;
      }
      // 目标区块尚未同步时 A* 的 noPath 只代表客户端缺数据，不能升级为“不可达”。
      if (b.blockAt(toMf(to)) === null) return "unknown" as const;
      try {
        const goal = new goals.GoalNear(to.x, to.y, to.z, 1);
        const generator = b.pathfinder.getPathFromTo(
          b.pathfinder.movements,
          b.entity.position,
          goal,
          {
            timeout: Math.max(1, budgetMs),
            tickTimeout: Math.min(PATHFINDER_TICK_TIMEOUT_MS, Math.max(1, budgetMs)),
          },
        );
        for (;;) {
          const next = generator.next();
          if (next.done) return "unknown" as const;
          const result = next.value.result;
          if (result.status === "success") return "reachable" as const;
          if (result.status === "noPath") return "unreachable" as const;
          if (result.status === "timeout") return "unknown" as const;
          if (bot !== b || status !== "connected") return "unknown" as const;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } catch (e) {
        log.warn("mc.path_probe_error", { error: String(e) });
        return "unknown" as const;
      }
    },
    spatialContext: (radius = 2) => {
      const b = bot;
      if (b == null || status !== "connected") return null;
      const self = sampleSelf(b);
      return self === null
        ? null
        : observeSpatialContext(self, (position) => sampleSpatialCell(b, position), radius);
    },
    inspectTarget: (target, kind, entityId) => {
      const b = bot;
      return b == null || status !== "connected"
        ? null
        : inspectLiveTarget(b, target, kind, entityId);
    },
  };

  const world: McAdapter["world"] = {
    onState: (cb): Unsub => {
      stateCbs.add(cb);
      return () => stateCbs.delete(cb);
    },
    onEvent: (cb): Unsub => {
      eventCbs.add(cb);
      return () => eventCbs.delete(cb);
    },
    view: () => view,
  };

  // —— IChatIO ——

  const sendChat = (text: string): Promise<Result<{ echoed?: string }, ActFailure>> => {
    const b = bot;
    if (b == null || status !== "connected") return Promise.resolve(err(notConnected()));
    try {
      b.chat(text);
      return Promise.resolve(ok({}));
    } catch (e) {
      return Promise.resolve(err(normalizeActError(e)));
    }
  };

  const chat: McAdapter["chat"] = {
    say: (text) => sendChat(text),
    command: (text) => sendChat(text),
    onMessage: (cb): Unsub => {
      chatCbs.add(cb);
      return () => chatCbs.delete(cb);
    },
  };

  // —— ILifecycle ——

  const lifecycle: McAdapter["lifecycle"] = {
    connect: (cfg) => {
      if (status === "connected" || status === "connecting") {
        return Promise.resolve(err(domainError("mc-already-connected", `status=${status}`)));
      }
      if (reconnecting) {
        return Promise.resolve(
          err(domainError("mc-reconnect-in-progress", "自动重连正在进行中", { retryable: true })),
        );
      }
      savedCfg = cfg;
      manualDisconnect = false;
      return connectOnce(cfg).then((r) => {
        if (!r.ok) scheduleReconnect();
        return r;
      });
    },
    disconnect: () => {
      manualDisconnect = true;
      reconnectGeneration += 1;
      reconnecting = false;
      stopStateTimer();
      const b = bot;
      bot = null;
      pathfinderLoaded = false;
      collectBlockLoaded = false;
      if (b != null) {
        try {
          b.quit();
        } catch (e) {
          log.warn("mc.disconnect_failed", { error: String(e) });
        }
      }
      status = "disconnected";
      return Promise.resolve();
    },
    status: () => status,
    onConnected: (cb): Unsub => {
      connectedCbs.add(cb);
      return () => connectedCbs.delete(cb);
    },
    onKicked: (cb): Unsub => {
      kickedCbs.add(cb);
      return () => kickedCbs.delete(cb);
    },
    onEnd: (cb): Unsub => {
      endCbs.add(cb);
      return () => endCbs.delete(cb);
    },
    onError: (cb): Unsub => {
      errorCbs.add(cb);
      return () => errorCbs.delete(cb);
    },
  };

  // —— ICapabilities ——

  const caps: McAdapter["caps"] = {
    has: (feature) => {
      switch (feature) {
        case "pathfinder":
          return pathfinderLoaded;
        case "collect-block":
          return bot !== null && status === "connected" && collectBlockReady(bot);
        case "offhand":
          return true; // MC 1.9+ 恒有副手；目标版本锁 1.21.1
        case "recipe-book":
          return true; // bot.recipesFor/craft 可用
        case "villager-trade":
          return false; // IActuator 未暴露交易原语，诚实报不可用
      }
    },
    mcVersion: () => bot?.version ?? TARGET_MC_VERSION,
    libVersions: () => ({ ...supportMatrix.observed }),
  };

  return { world, act, chat, lifecycle, caps };
}
