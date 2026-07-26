/**
 * 玩家累计统计追踪（docs/11 观测面扩展）。形状严格 = protocol PlayerStatsSchema：
 * 写库/上报前 safeParse 自检，坏数据宁可不写也不污染契约。
 *
 * 数据源（全部事件驱动 + runtime tick 驱动，ManualClock 可测）：
 * - perception.player.died     → deaths++ 与 lastDeath{ts,message,position}（即时上报钩子）；
 * - perception.advancement.made→ advancements 追加 {id=title,title,achievedAt}，同 id 去重（即时上报钩子）；
 * - agent.decision.made        → decisions++；
 * - skill.completed / failed   → skillsSucceeded / skillsFailed++；
 * - perception.inventory.itemGained → itemsGained 累加，仅保留数量最大的 top 50 防膨胀；
 * - onTick(connected)：connected 时累加 tick 间隔到 playTimeMs；采样 self 位置累加欧氏距离
 *   （单次 >100 格跳变视为传送/重生忽略；死亡后清位置锚点）。
 *
 * 持久化：stores.kv 键 'stats.v1'；启动 start() 载入续算（since 保留首次）；
 * save() 脏检查（无变化 no-op），runtime 每 30s 调用 + gracefulShutdown 兜底。
 */
import type { Clock, IEventBus, ILogger, SelfState, Unsub, Vec3 } from "@voxmind/core";
import type { PlayerStores } from "@voxmind/persistence";
import type { PlayerStats } from "@voxmind/protocol";
import { PlayerStatsSchema } from "@voxmind/protocol";

export const STATS_KV_KEY = "stats.v1";
/** 单次采样位移超过该值视为传送/重生跳变，不计入 distanceTraveled。 */
const TELEPORT_JUMP_BLOCKS = 100;
/** itemsGained 保留的最大条目数（按数量降序截断）。 */
const ITEMS_TOP_N = 50;

export interface StatsTrackerDeps {
  bus: IEventBus;
  stores: PlayerStores;
  clock: Clock;
  logger: ILogger;
  /** 位置采样源（distanceTraveled）；缺省不累计距离。 */
  perception?: { query: { self(): SelfState | null } };
  /** 死亡/成就等需即时上报的变化钩子（runtime 借此立发 Telemetry{op:'stats'}）。 */
  onImmediateChange?: (stats: PlayerStats) => void;
}

export interface StatsTrackerHandle {
  /** 载入 kv 续算（since 保留首次）并订阅事件。幂等。 */
  start(): Promise<void>;
  /** 退订事件（优雅关闭）。幂等。 */
  stop(): void;
  /** runtime tick 驱动：connected 时累加 playTime 与移动距离。 */
  onTick(connected: boolean): void;
  /** 当前统计快照（深拷贝，外部改不动内部状态）。 */
  current(): PlayerStats;
  /** 自上次遥测以来是否有变化；取走标记（周期 stats 遥测的脏检查）。 */
  consumeEmitDirty(): boolean;
  /** 脏检查保存：无变化 no-op；写库前 PlayerStatsSchema.safeParse 自检。 */
  save(): Promise<void>;
}

const emptyStats = (since: number): PlayerStats => ({
  since,
  deaths: 0,
  advancements: [],
  decisions: 0,
  skillsSucceeded: 0,
  skillsFailed: 0,
  playTimeMs: 0,
  distanceTraveled: 0,
  itemsGained: {},
});

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createStatsTracker(deps: StatsTrackerDeps): StatsTrackerHandle {
  const { bus, stores, clock } = deps;
  const logger = deps.logger.child({ module: "stats-tracker" });

  let stats: PlayerStats = emptyStats(clock.now());
  let dirtySave = false;
  let dirtyEmit = false;
  let started = false;
  let lastTickAt: number | null = null;
  let lastPos: Vec3 | null = null;
  let unsubs: Unsub[] = [];

  const clone = (): PlayerStats => JSON.parse(JSON.stringify(stats)) as PlayerStats;

  const markDirty = (immediate = false): void => {
    dirtySave = true;
    dirtyEmit = true;
    if (immediate && deps.onImmediateChange !== undefined) {
      dirtyEmit = false; // 即时已上报，周期遥测无需重复
      try {
        deps.onImmediateChange(clone());
      } catch (e) {
        logger.warn("stats.immediate-hook-failed", { error: errText(e) });
      }
    }
  };

  const subscribeAll = (): void => {
    unsubs = [
      bus.subscribe("perception.player.died", (e) => {
        stats.deaths += 1;
        stats.lastDeath = {
          ts: clock.now(),
          ...(e.payload.message !== undefined ? { message: e.payload.message } : {}),
          ...(e.payload.deathPosition !== undefined
            ? { position: { ...e.payload.deathPosition } }
            : {}),
        };
        lastPos = null; // 重生位移是跳变，不计距离
        markDirty(true);
      }),
      bus.subscribe("perception.advancement.made", (e) => {
        const title = e.payload.title;
        if (stats.advancements.some((a) => a.id === title)) return; // 跨重启二次去重
        stats.advancements.push({ id: title, title, achievedAt: clock.now() });
        markDirty(true);
      }),
      bus.subscribe("agent.decision.made", () => {
        stats.decisions += 1;
        markDirty();
      }),
      bus.subscribe("skill.completed", () => {
        stats.skillsSucceeded += 1;
        markDirty();
      }),
      bus.subscribe("skill.failed", () => {
        stats.skillsFailed += 1;
        markDirty();
      }),
      bus.subscribe("perception.inventory.itemGained", (e) => {
        for (const it of e.payload.items) {
          stats.itemsGained[it.name] = (stats.itemsGained[it.name] ?? 0) + it.count;
        }
        const entries = Object.entries(stats.itemsGained);
        if (entries.length > ITEMS_TOP_N) {
          entries.sort((a, b) => b[1] - a[1]);
          stats.itemsGained = Object.fromEntries(entries.slice(0, ITEMS_TOP_N));
        }
        markDirty();
      }),
    ];
  };

  return {
    async start() {
      if (started) return;
      started = true;
      try {
        const loaded = await stores.kv.get<unknown>(STATS_KV_KEY);
        if (loaded !== null) {
          const r = PlayerStatsSchema.safeParse(loaded);
          if (r.success) {
            stats = r.data; // since 保留首次起算时间
            logger.info("stats.loaded", { since: stats.since, deaths: stats.deaths });
          } else {
            logger.warn("stats.load-invalid", { issues: r.error.issues.length }); // 坏数据降级冷启动
          }
        }
      } catch (e) {
        logger.warn("stats.load-failed", { error: errText(e) });
      }
      lastTickAt = clock.now();
      subscribeAll();
    },

    stop() {
      for (const u of unsubs.splice(0)) u();
      started = false;
    },

    onTick(connected) {
      const now = clock.now();
      const prev = lastTickAt;
      lastTickAt = now;
      if (!connected) {
        lastPos = null; // 离线期间位置不可信，重连后重新锚定
        return;
      }
      if (prev !== null && now > prev) {
        stats.playTimeMs += now - prev;
        markDirty();
      }
      const self = deps.perception?.query.self() ?? null;
      if (self !== null) {
        const p = self.position;
        if (lastPos !== null) {
          const d = Math.hypot(p.x - lastPos.x, p.y - lastPos.y, p.z - lastPos.z);
          if (d > 0 && d <= TELEPORT_JUMP_BLOCKS) {
            stats.distanceTraveled += d;
            markDirty();
          }
        }
        lastPos = { x: p.x, y: p.y, z: p.z };
      }
    },

    current: clone,

    consumeEmitDirty() {
      const d = dirtyEmit;
      dirtyEmit = false;
      return d;
    },

    async save() {
      if (!dirtySave) return;
      const check = PlayerStatsSchema.safeParse(stats);
      if (!check.success) {
        logger.error("stats.save-invalid", { issues: check.error.issues });
        return; // 形状自检失败：不写库污染
      }
      try {
        await stores.kv.set(STATS_KV_KEY, check.data);
        dirtySave = false;
      } catch (e) {
        logger.warn("stats.save-failed", { error: errText(e) });
      }
    },
  };
}
