/**
 * 感知聚合器（docs/04 · 4.3 [必须]）：把状态批 diff 与低频事件升维成语义事件。
 * 规则：阈值化（health drop）/ 状态沿（critical/hunger/lava/inventory.full/phase 跃迁）/
 * 空间进出（hostileNear/leftArea，按实体 id 去抖）/ 窗口合并（itemGained 500ms）/
 * 背压（每秒超 maxEventsPerSec 的超出部分按类型合并为 perception.summary，下一秒窗口开头发出）。
 * 说明：
 * - arrived / path.blocked 事件类型保留但本层不产生（导航意图归技能层）；
 * - reflex 优先级事件（criticalDrop/lava/drowning）不受背压抑制（安全兜底）；
 * - danger.drowning 任务未标注 edge，这里按 edge 实现（air 回到配置阈值后重新武装），避免持续态刷屏；
 * - 成就广播解析（chat/serverMessage 文本，中英双语；注入 selfUsername 时启用）：
 *   识别**本玩家**的成就/进度/挑战广播 → perception.advancement.made {title}，同 title 进程内去重。
 */
import type {
  Clock,
  DayPhase,
  EventPayloads,
  EventType,
  GameMode,
  IEventBus,
  ILogger,
  ItemStack,
  NormalizedMcEvent,
  WorldStateBatch,
} from "@voxmind/core";
import { DEFAULT_EVENT_PRIORITY } from "@voxmind/core";
import type { PerceptionTuning } from "./contracts";

const SOURCE = "perception";
const PICKUP_WINDOW_MS = 500;
const RATE_WINDOW_MS = 1_000;

/** 英文成就广播（vanilla 三型；可选 [前缀]）。 */
const ADVANCEMENT_EN =
  /^(?:\[.+\] )?(\S+) has (?:made the advancement|reached the goal|completed the challenge) \[(.+)\]/;
/** 中文成就广播（取得了进度/达成了目标/完成了挑战；[] 或【】括号）。 */
const ADVANCEMENT_ZH = /(\S+)\s*(?:取得了进度|达成了目标|完成了挑战)\s*[[【](.+)[\]】]/;
/** Minecraft § 颜色码剥离。 */
const COLOR_CODE = /§./g;

export interface ResolvedTuning {
  hostileNearRadius: number;
  hostileDangerRadius: number;
  hostileUrgentRadius: number;
  hostileLeaveRadius: number;
  hostileDistanceHysteresis: number;
  healthDropThreshold: number;
  criticalHealth: number;
  lowFood: number;
  drowningAirThreshold: number;
  maxEventsPerSec: number;
}

export function resolveTuning(t?: PerceptionTuning): ResolvedTuning {
  const hostileNearRadius = t?.hostileNearRadius ?? 32;
  const resolved: ResolvedTuning = {
    hostileNearRadius,
    hostileDangerRadius: t?.hostileDangerRadius ?? 20,
    hostileUrgentRadius: t?.hostileUrgentRadius ?? 12,
    hostileLeaveRadius: t?.hostileLeaveRadius ?? 40,
    hostileDistanceHysteresis: t?.hostileDistanceHysteresis ?? 3,
    healthDropThreshold: t?.healthDropThreshold ?? 2,
    criticalHealth: t?.criticalHealth ?? 6,
    lowFood: t?.lowFood ?? 6,
    drowningAirThreshold: t?.drowningAirThreshold ?? 180,
    maxEventsPerSec: t?.maxEventsPerSec ?? 10,
  };

  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isFinite(value)) {
      throw new Error(`感知配置 ${name} 必须是有限数字`);
    }
  }
  for (const name of [
    "hostileNearRadius",
    "hostileDangerRadius",
    "hostileUrgentRadius",
    "hostileLeaveRadius",
    "healthDropThreshold",
    "maxEventsPerSec",
  ] as const) {
    if (resolved[name] <= 0) {
      throw new Error(`感知配置 ${name} 必须大于 0`);
    }
  }
  for (const name of ["hostileDistanceHysteresis", "criticalHealth", "lowFood"] as const) {
    if (resolved[name] < 0) {
      throw new Error(`感知配置 ${name} 不能小于 0`);
    }
  }
  if (resolved.drowningAirThreshold <= 0 || resolved.drowningAirThreshold >= 300) {
    throw new Error("感知配置 drowningAirThreshold 必须大于 0 且小于 300");
  }
  if (resolved.hostileUrgentRadius >= resolved.hostileDangerRadius) {
    throw new Error("感知配置 hostileUrgentRadius 必须小于 hostileDangerRadius");
  }
  if (resolved.hostileDangerRadius > resolved.hostileNearRadius) {
    throw new Error("感知配置 hostileDangerRadius 必须小于等于 hostileNearRadius");
  }
  if (resolved.hostileNearRadius >= resolved.hostileLeaveRadius) {
    throw new Error("感知配置 hostileNearRadius 必须小于 hostileLeaveRadius");
  }
  if (
    resolved.hostileUrgentRadius + resolved.hostileDistanceHysteresis
    >= resolved.hostileDangerRadius
  ) {
    throw new Error(
      "感知配置 hostileUrgentRadius + hostileDistanceHysteresis 必须小于 hostileDangerRadius",
    );
  }
  if (
    resolved.hostileDangerRadius + resolved.hostileDistanceHysteresis
    >= resolved.hostileLeaveRadius
  ) {
    throw new Error(
      "感知配置 hostileDangerRadius + hostileDistanceHysteresis 必须小于 hostileLeaveRadius",
    );
  }
  return resolved;
}

export interface Aggregator {
  onBatch(batch: WorldStateBatch): void;
  onEvent(e: NormalizedMcEvent): void;
  /** 死亡/换维度后调用：清敌对去抖集合（实体已重置，允许重新播报）。 */
  resetHostiles(): void;
  /** 停机冲刷：立即发出在途的 itemGained 与 summary。 */
  flush(): void;
}

export function createAggregator(deps: {
  bus: IEventBus;
  clock: Clock;
  logger: ILogger;
  owners: string[];
  /** 本玩家用户名（成就广播归属判定，大小写不敏感）；缺省不解析成就。 */
  selfUsername?: string;
  tuning?: PerceptionTuning;
}): Aggregator {
  const { bus, clock, logger } = deps;
  const tun = resolveTuning(deps.tuning);
  const ownersLower = deps.owners.map((o) => o.toLowerCase());
  const selfLower = deps.selfUsername?.toLowerCase();

  // ── 沿触发/去抖状态 ──────────────────────────────
  let lastHealth: number | undefined;
  let lastPhase: DayPhase | undefined;
  let lastGameMode: GameMode | undefined;
  let criticalArmed = true;
  let hungerArmed = true;
  let drowningArmed = true;
  let lavaArmed = true;
  let invFullArmed = true;
  type ThreatBand = 0 | 1 | 2;
  const hostileActive = new Map<number, { kind: string; band: ThreatBand }>();

  const baseThreatBand = (distance: number): ThreatBand => {
    if (distance <= tun.hostileUrgentRadius) return 2;
    if (distance <= tun.hostileDangerRadius) return 1;
    return 0;
  };

  const threatBandWithHysteresis = (distance: number, previous: ThreatBand): ThreatBand => {
    const base = baseThreatBand(distance);
    if (base > previous) return base;
    if (previous === 2 && distance <= tun.hostileUrgentRadius + tun.hostileDistanceHysteresis) return 2;
    if (previous >= 1 && distance <= tun.hostileDangerRadius + tun.hostileDistanceHysteresis) return 1;
    return base;
  };

  // ── itemGained 合并窗口 ──────────────────────────
  let pickupBuf: ItemStack[] = [];
  let pickupStart: number | undefined;

  // ── 背压窗口 ─────────────────────────────────────
  let winStart = clock.now();
  let winCount = 0;
  const suppressed = new Map<string, number>(); // label -> 次数
  let suppressedTotal = 0;

  const emitSummary = (): void => {
    if (suppressed.size === 0) return;
    const text = [...suppressed.entries()].map(([label, n]) => `${label}×${n}`).join("；");
    const count = suppressedTotal;
    suppressed.clear();
    suppressedTotal = 0;
    logger.debug("perception.summary_emitted", { count });
    bus.publish(SOURCE, "perception.summary", { text, count });
  };

  /** 语义事件出口：统一背压闸门。 */
  const publish = <K extends EventType>(type: K, payload: EventPayloads[K], label: string): void => {
    winCount += 1;
    const reflex = DEFAULT_EVENT_PRIORITY[type] === "reflex";
    if (!reflex && winCount > tun.maxEventsPerSec) {
      suppressed.set(label, (suppressed.get(label) ?? 0) + 1);
      suppressedTotal += 1;
      return;
    }
    bus.publish(SOURCE, type, payload);
  };

  // ── 成就广播解析（chat/serverMessage 文本；同 title 进程内去重）──
  const advancementSeen = new Set<string>();
  const tryAdvancement = (rawText: string): void => {
    if (selfLower === undefined) return;
    const text = rawText.replace(COLOR_CODE, "");
    const m = ADVANCEMENT_EN.exec(text) ?? ADVANCEMENT_ZH.exec(text);
    if (m === null) return;
    const username = m[1];
    const title = m[2]?.trim();
    if (username === undefined || title === undefined || title === "") return;
    if (username.toLowerCase() !== selfLower) return;
    if (advancementSeen.has(title)) return;
    advancementSeen.add(title);
    logger.debug("perception.advancement_made", { title });
    publish("perception.advancement.made", { title }, "成就达成");
  };

  const flushPickups = (): void => {
    if (pickupBuf.length === 0) return;
    const merged: ItemStack[] = [];
    for (const it of pickupBuf) {
      const ex = merged.find((m) => m.name === it.name);
      if (ex !== undefined) ex.count += it.count;
      else merged.push({ name: it.name, count: it.count });
    }
    pickupBuf = [];
    pickupStart = undefined;
    publish("perception.inventory.itemGained", { items: merged }, "获得物品");
  };

  /** 每个输入激励（批/事件）先推进窗口：跨秒则清计数并把上窗积压 summary 发出。 */
  const pump = (): void => {
    const now = clock.now();
    if (now - winStart >= RATE_WINDOW_MS) {
      const steps = Math.floor((now - winStart) / RATE_WINDOW_MS);
      winStart += steps * RATE_WINDOW_MS;
      winCount = 0;
      emitSummary();
    }
    if (pickupStart !== undefined && now - pickupStart >= PICKUP_WINDOW_MS) flushPickups();
  };

  return {
    onBatch: (batch) => {
      pump();
      if (batch.self !== undefined) {
        const s = batch.self;
        // 阈值化：与上批比较的降幅
        if (lastHealth !== undefined && lastHealth - s.health >= tun.healthDropThreshold) {
          publish("perception.health.drop", { from: lastHealth, to: s.health }, "生命骤降");
        }
        lastHealth = s.health;
        if (lastGameMode !== undefined && s.gameMode !== lastGameMode) {
          publish(
            "perception.self.gameMode.changed",
            { from: lastGameMode, to: s.gameMode },
            "游戏模式变化",
          );
        }
        lastGameMode = s.gameMode;
        // 沿触发：危急生命（低于阈值只发一次，回升后重新武装）
        if (s.health <= tun.criticalHealth) {
          if (criticalArmed) {
            criticalArmed = false;
            publish("perception.health.criticalDrop", { health: s.health }, "生命危急");
          }
        } else criticalArmed = true;
        // 沿触发：饥饿
        if (s.food <= tun.lowFood) {
          if (hungerArmed) {
            hungerArmed = false;
            publish("perception.hunger.low", { food: s.food }, "饥饿告急");
          }
        } else hungerArmed = true;
        // 沿触发：溺水
        if (s.inWater && s.air < tun.drowningAirThreshold) {
          if (drowningArmed) {
            drowningArmed = false;
            publish("perception.danger.drowning", { air: s.air }, "溺水风险");
          }
        } else drowningArmed = true;
        // 沿触发：岩浆
        if (s.inLava) {
          if (lavaArmed) {
            lavaArmed = false;
            publish("perception.danger.lava", { position: { ...s.position } }, "岩浆危险");
          }
        } else lavaArmed = true;
      }

      if (batch.env !== undefined) {
        const phase = batch.env.phase;
        if (lastPhase !== undefined && phase !== lastPhase) {
          if (phase === "night") publish("perception.time.nightFalling", {}, "入夜");
          else if (phase === "dawn") publish("perception.time.dawn", {}, "黎明");
        }
        lastPhase = phase;
      }

      if (batch.inventory !== undefined) {
        if (batch.inventory.freeSlots === 0) {
          if (invFullArmed) {
            invFullArmed = false;
            publish("perception.inventory.full", {}, "背包已满");
          }
        } else invFullArmed = true;
      }

      if (batch.entities !== undefined) {
        const present = new Map(batch.entities.map((e) => [e.id, e]));
        // 首次进入观测半径时播报；跨越危险等级时再次播报，供认知层更新同一威胁态势。
        for (const e of batch.entities) {
          if (e.category !== "hostile") continue;
          const current = hostileActive.get(e.id);
          if (current === undefined) {
            if (e.distance > tun.hostileNearRadius) continue;
            hostileActive.set(e.id, { kind: e.kind, band: baseThreatBand(e.distance) });
          } else {
            if (e.distance > tun.hostileLeaveRadius) continue;
            const nextBand = threatBandWithHysteresis(e.distance, current.band);
            if (nextBand === current.band) continue;
            current.band = nextBand;
            current.kind = e.kind;
          }
          publish(
            "perception.mob.hostileNear",
            { entity: { ...e, position: { ...e.position } } },
            `敌对态势(${e.kind})`,
          );
        }
        // 离开：超出独立滞回半径或实体消失。
        for (const [id, info] of [...hostileActive]) {
          const cur = present.get(id);
          if (cur !== undefined && cur.distance <= tun.hostileLeaveRadius) continue;
          hostileActive.delete(id);
          publish("perception.mob.leftArea", { entityId: id, kind: info.kind }, `敌对离开(${info.kind})`);
        }
      }
    },

    onEvent: (e) => {
      pump();
      switch (e.kind) {
        case "chat": {
          const isOwner = ownersLower.includes(e.username.toLowerCase());
          publish(
            "perception.chat.message",
            { username: e.username, text: e.text, isOwner },
            `聊天(${e.username})`,
          );
          tryAdvancement(e.text); // 部分服务器经聊天通道转发成就广播
          break;
        }
        case "serverMessage":
          tryAdvancement(e.text);
          break;
        case "death":
          publish(
            "perception.player.died",
            {
              ...(e.deathPosition !== undefined ? { deathPosition: { ...e.deathPosition } } : {}),
              ...(e.message !== undefined ? { message: e.message } : {}),
            },
            "死亡",
          );
          break;
        case "respawn":
          publish("perception.player.respawned", {}, "重生");
          break;
        case "kicked":
          publish("perception.connection.lost", { reason: e.reason }, "连接丢失");
          break;
        case "disconnected":
          publish(
            "perception.connection.lost",
            e.reason !== undefined ? { reason: e.reason } : {},
            "连接丢失",
          );
          break;
        case "connected":
          publish("perception.connection.restored", {}, "连接恢复");
          break;
        case "itemPickup":
          if (pickupStart === undefined) pickupStart = clock.now();
          pickupBuf.push({ name: e.item.name, count: e.item.count });
          break;
        default:
          // health/entityHurt：本层不映射（health 走状态批 diff，避免双发）
          break;
      }
    },

    resetHostiles: () => {
      hostileActive.clear();
    },

    flush: () => {
      flushPickups();
      emitSummary();
    },
  };
}
