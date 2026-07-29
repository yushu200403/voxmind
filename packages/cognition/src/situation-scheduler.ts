/**
 * 游戏态势调度器：
 * - 把高频语义事件归并为有版本的态势，而不是按事件类型固定冷却；
 * - P1 危险/失效、P2 计划边界、P3 背景证据使用双时间窗；
 * - P1 不受普通调用额度阻塞，P2/P3 受令牌桶约束；
 * - 真正开始决策前统一把未交付态势写入 digest，避免在途事件逐条污染会话。
 */
import type { Clock, ILogger, VoxEvent } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { RunningSkill } from "@voxmind/skills";
import type {
  DigestEntry,
  GatekeeperVerdict,
  IDigestBuffer,
  SituationLane,
  SituationStatus,
  WakeTrigger,
} from "./contracts";
import { summarizeEvent } from "./digest";
import { safeJsonStringify } from "./util";

interface Situation {
  key: string;
  eventType: string;
  status: SituationStatus;
  revision: number;
  deliveredRevision: number;
  summary: string;
  importance: number;
  count: number;
  firstSeen: number;
  lastSeen: number;
  lane: SituationLane;
  invalidatesDecision: boolean;
  dueAt: number;
  deadlineAt: number;
  trigger: WakeTrigger;
  activityText?: string;
  removeAfterDelivery: boolean;
}

interface ThreatEntity {
  kind: string;
  distance: number;
}

export interface DeliveredSituation {
  key: string;
  revision: number;
  lane: SituationLane;
  summary: string;
  invalidatesDecision: boolean;
  activityText?: string;
}

export interface SituationScheduler {
  ingest(event: VoxEvent, verdict: GatekeeperVerdict, activityText?: string): void;
  tick(): void;
  /** 每轮决策装配上下文前调用；把所有未交付态势一次写入 digest。 */
  deliverPending(): DeliveredSituation[];
  /** 每次主决策真正开始时记账，并清除已排队唤醒标记。 */
  noteDecisionStarted(): void;
  reset(): void;
  snapshot(): Array<{
    key: string;
    revision: number;
    deliveredRevision: number;
    lane: SituationLane;
    summary: string;
  }>;
}

const LANE_RANK: Record<SituationLane, number> = { P1: 1, P2: 2, P3: 3 };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function laneWindow(cfg: AppConfig["gatekeeper"], lane: SituationLane): { debounceMs: number; maxWaitMs: number } {
  switch (lane) {
    case "P1":
      return { debounceMs: cfg.p1DebounceMs, maxWaitMs: cfg.p1MaxWaitMs };
    case "P2":
      return { debounceMs: cfg.p2DebounceMs, maxWaitMs: cfg.p2MaxWaitMs };
    case "P3":
      return { debounceMs: cfg.p3DebounceMs, maxWaitMs: cfg.p3MaxWaitMs };
  }
}

export function createSituationScheduler(deps: {
  config: () => AppConfig;
  clock: Clock;
  logger: ILogger;
  digest: IDigestBuffer;
  currentSkill: () => RunningSkill | null;
  onWake: (trigger: WakeTrigger) => void;
  onInvalidate: (reason: string) => void;
  onUrgent: (reason: string) => void;
  onDeliver: (situations: DeliveredSituation[]) => void;
}): SituationScheduler {
  const logger = deps.logger.child({ module: "situation-scheduler" });
  const situations = new Map<string, Situation>();
  const hostiles = new Map<number, ThreatEntity>();
  const pickupTotals = new Map<string, number>();
  let threatSeverity = 0;
  let wakeQueued = false;
  let queuedLane: SituationLane | null = null;
  let tokens = deps.config().gatekeeper.situationBurst;
  let tokenUpdatedAt = deps.clock.now();

  const refillTokens = (): void => {
    const now = deps.clock.now();
    const cfg = deps.config().gatekeeper;
    const elapsed = Math.max(0, now - tokenUpdatedAt);
    tokenUpdatedAt = now;
    tokens = Math.min(
      cfg.situationBurst,
      tokens + (elapsed * cfg.situationCallsPerMinute) / 60_000,
    );
  };

  const isThreatSkill = (): boolean => {
    const running = deps.currentSkill();
    const name = running?.name ?? "";
    return running?.priority === "reflex" || name.startsWith("combat.") || name === "survive.fleeDanger";
  };

  const ensureCapacity = (incomingKey: string): void => {
    const max = Math.max(1, deps.config().gatekeeper.maxSituations);
    if (situations.has(incomingKey) || situations.size < max) return;
    const candidate = [...situations.values()].sort((a, b) => {
      const deliveredA = a.revision === a.deliveredRevision ? 0 : 1;
      const deliveredB = b.revision === b.deliveredRevision ? 0 : 1;
      if (deliveredA !== deliveredB) return deliveredA - deliveredB;
      if (LANE_RANK[a.lane] !== LANE_RANK[b.lane]) return LANE_RANK[b.lane] - LANE_RANK[a.lane];
      if (a.importance !== b.importance) return a.importance - b.importance;
      return a.lastSeen - b.lastSeen;
    })[0];
    if (candidate === undefined) return;
    situations.delete(candidate.key);
    deps.digest.add({
      eventType: "situation.overflow",
      signature: `situation.overflow:${candidate.eventType}`,
      summary: `态势容量已满，压缩淘汰：${candidate.summary}`,
      importance: candidate.importance,
      ts: deps.clock.now(),
      count: candidate.count,
    });
    logger.warn("situation.evicted", { key: candidate.key, lane: candidate.lane });
  };

  const upsert = (input: {
    key: string;
    eventType: string;
    status: SituationStatus;
    summary: string;
    importance: number;
    lane: SituationLane;
    invalidatesDecision: boolean;
    trigger?: WakeTrigger;
    activityText?: string | undefined;
    removeAfterDelivery?: boolean;
    occurredAt?: number;
    immediate?: boolean;
    deferWake?: boolean;
  }): Situation => {
    const now = input.occurredAt ?? deps.clock.now();
    ensureCapacity(input.key);
    const existing = situations.get(input.key);
    const wasPending = existing !== undefined && existing.revision > existing.deliveredRevision;
    const previousLane = existing?.lane;
    const effectiveLane =
      previousLane !== undefined && wasPending && LANE_RANK[previousLane] < LANE_RANK[input.lane]
        ? previousLane
        : input.lane;
    const window = laneWindow(deps.config().gatekeeper, effectiveLane);
    const revision = (existing?.revision ?? 0) + 1;
    const trigger: WakeTrigger =
      input.trigger ?? {
        kind: "situation",
        key: input.key,
        revision,
        lane: effectiveLane,
        summary: input.summary,
        invalidatesDecision: input.invalidatesDecision,
      };
    const situation: Situation = {
      key: input.key,
      eventType: input.eventType,
      status: input.status,
      revision,
      deliveredRevision: existing?.deliveredRevision ?? 0,
      summary: input.summary,
      importance: Math.max(existing?.importance ?? 0, input.importance),
      count: (existing?.count ?? 0) + 1,
      firstSeen: existing?.firstSeen ?? now,
      lastSeen: now,
      lane: effectiveLane,
      invalidatesDecision: (wasPending && existing?.invalidatesDecision === true) || input.invalidatesDecision,
      dueAt:
        input.deferWake === true
          ? Number.POSITIVE_INFINITY
          : input.immediate === true
            ? now
            : now + window.debounceMs,
      deadlineAt:
        input.deferWake === true
          ? Number.POSITIVE_INFINITY
          : wasPending
            ? Math.min(existing?.deadlineAt ?? now + window.maxWaitMs, now + window.maxWaitMs)
            : input.immediate === true
              ? now
              : now + window.maxWaitMs,
      trigger,
      ...(input.activityText !== undefined && input.activityText !== ""
        ? { activityText: input.activityText }
        : existing?.activityText !== undefined
          ? { activityText: existing.activityText }
          : {}),
      removeAfterDelivery: input.removeAfterDelivery ?? existing?.removeAfterDelivery ?? false,
    };
    situations.set(input.key, situation);
    if (wakeQueued && situation.lane === "P1") queuedLane = "P1";
    if (input.invalidatesDecision && deps.currentSkill()?.priority !== "reflex") {
      deps.onInvalidate(input.summary);
    }
    return situation;
  };

  const threatLevel = (): number => {
    const cfg = deps.config().gatekeeper;
    let nearest = Number.POSITIVE_INFINITY;
    for (const hostile of hostiles.values()) nearest = Math.min(nearest, hostile.distance);
    if (nearest <= cfg.hostileUrgentRadius || hostiles.size >= cfg.hostileUrgentCount) return 2;
    if (nearest <= cfg.hostileDangerRadius || hostiles.size >= cfg.hostileDangerCount) return 1;
    return hostiles.size > 0 ? 0 : -1;
  };

  const threatSummary = (status: SituationStatus, previousSeverity: number): string => {
    if (hostiles.size === 0) return "附近敌对态势已解除";
    let nearest = Number.POSITIVE_INFINITY;
    const kinds = new Map<string, number>();
    for (const hostile of hostiles.values()) {
      nearest = Math.min(nearest, hostile.distance);
      kinds.set(hostile.kind, (kinds.get(hostile.kind) ?? 0) + 1);
    }
    const kindText = [...kinds.entries()].map(([kind, count]) => `${kind}×${count}`).join("、");
    const level = threatSeverity >= 2 ? "紧急" : threatSeverity >= 1 ? "危险" : "已发现";
    const trend =
      status === "opened"
        ? "新出现"
        : threatSeverity > previousSeverity
          ? "正在升级"
          : threatSeverity < previousSeverity
            ? "正在缓和"
            : "等级稳定";
    return `附近敌对态势：${level}，${kindText}，最近约 ${Math.round(nearest)} 格，${trend}`;
  };

  const ingestThreat = (event: VoxEvent, activityText?: string): void => {
    const previousSeverity = threatSeverity;
    const previousCount = hostiles.size;
    if (event.type === "perception.mob.hostileNear") {
      const entity = asRecord(asRecord(event.payload)["entity"]);
      const id = finiteNumber(entity["id"], Number.NaN);
      if (!Number.isFinite(id)) return;
      hostiles.set(id, {
        kind: stringValue(entity["kind"], "unknown"),
        distance: finiteNumber(entity["distance"], deps.config().gatekeeper.hostileObserveRadius),
      });
    } else {
      const id = finiteNumber(asRecord(event.payload)["entityId"], Number.NaN);
      if (!Number.isFinite(id)) return;
      hostiles.delete(id);
    }
    threatSeverity = threatLevel();
    const status: SituationStatus =
      previousCount === 0 && hostiles.size > 0
        ? "opened"
        : hostiles.size === 0
          ? "resolved"
          : "updated";
    const escalated = threatSeverity > previousSeverity;
    const deescalated = threatSeverity < previousSeverity;
    const lane: SituationLane =
      threatSeverity >= 1 && (status === "opened" || escalated)
        ? "P1"
        : status === "resolved" || deescalated
          ? isThreatSkill()
            ? "P1"
            : "P2"
          : status === "opened"
            ? "P2"
            : "P3";
    const invalidatesDecision =
      (threatSeverity >= 1 && (status === "opened" || escalated)) ||
      ((status === "resolved" || deescalated) && isThreatSkill());
    const situation = upsert({
      key: "threat:nearby",
      eventType: "perception.mob.hostile",
      status,
      summary: threatSummary(status, previousSeverity),
      importance: threatSeverity >= 2 ? 1 : threatSeverity >= 1 ? 0.9 : 0.65,
      lane,
      invalidatesDecision,
      activityText,
      removeAfterDelivery: status === "resolved",
      occurredAt: event.ts,
    });
    if (
      threatSeverity >= 2 &&
      previousSeverity < 2 &&
      deps.currentSkill()?.priority !== "reflex"
    ) {
      deps.onUrgent(situation.summary);
    }
  };

  const ingestPickup = (event: VoxEvent, activityText?: string): void => {
    const items = asRecord(event.payload)["items"];
    if (Array.isArray(items)) {
      for (const item of items) {
        const record = asRecord(item);
        const name = stringValue(record["name"], "unknown");
        const count = finiteNumber(record["count"], 0);
        pickupTotals.set(name, (pickupTotals.get(name) ?? 0) + count);
      }
    }
    const summary = `累计获得物品：${[...pickupTotals.entries()]
      .map(([name, count]) => `${name}×${count}`)
      .join("、")}`;
    upsert({
      key: "inventory:gained",
      eventType: event.type,
      status: "updated",
      summary,
      importance: 0.35,
      lane: "P3",
      invalidatesDecision: false,
      activityText,
      removeAfterDelivery: true,
      occurredAt: event.ts,
    });
  };

  const ingestSkillFinished = (event: VoxEvent, verdict: GatekeeperVerdict, activityText?: string): void => {
    const payload = asRecord(event.payload);
    const skill = stringValue(payload["skill"]);
    const invocationId = stringValue(payload["invocationId"], event.id);
    const failed = event.type === "skill.failed";
    const recoverable = payload["recoverable"] === true;
    const invalidatesDecision = failed && !recoverable;
    upsert({
      key: `skill:${invocationId}`,
      eventType: event.type,
      status: failed ? "updated" : "resolved",
      summary: summarizeEvent(event),
      importance: invalidatesDecision ? 0.95 : verdict.importance,
      lane: invalidatesDecision ? "P1" : "P2",
      invalidatesDecision,
      trigger: {
        kind: "skill-finished",
        skill,
        ok: !failed,
        detail: safeJsonStringify(event.payload).slice(0, 900),
      },
      activityText,
      removeAfterDelivery: true,
      occurredAt: event.ts,
    });
  };

  const ingestLifeCycle = (event: VoxEvent, activityText?: string): void => {
    const respawned = event.type === "perception.player.respawned";
    upsert({
      key: "player:life",
      eventType: event.type,
      status: respawned ? "resolved" : "opened",
      summary: respawned ? "玩家已重生，需基于新世界状态恢复规划" : summarizeEvent(event),
      importance: 1,
      lane: respawned ? "P1" : "P3",
      invalidatesDecision: true,
      activityText,
      removeAfterDelivery: respawned,
      occurredAt: event.ts,
      deferWake: !respawned,
    });
  };

  const ingestGeneric = (event: VoxEvent, verdict: GatekeeperVerdict, activityText?: string): void => {
    const high = verdict.priority === "high";
    const lane: SituationLane =
      verdict.disposition === "WAKE_NOW"
        ? high
          ? "P1"
          : "P2"
        : event.type === "perception.inventory.full" ||
            event.type === "perception.hunger.low" ||
            event.type === "perception.path.blocked" ||
            event.type === "perception.arrived"
          ? "P2"
          : "P3";
    const ownerChat =
      event.type === "perception.chat.message" && asRecord(event.payload)["isOwner"] === true;
    const key = ownerChat
      ? `chat:owner:${event.id}`
      : event.type === "perception.chat.message"
        ? `chat:${stringValue(asRecord(event.payload)["username"], "unknown")}`
        : `event:${event.type}`;
    upsert({
      key,
      eventType: event.type,
      status: "updated",
      summary: summarizeEvent(event),
      importance: verdict.importance,
      lane,
      invalidatesDecision: ownerChat,
      activityText,
      removeAfterDelivery: true,
      occurredAt: event.ts,
      immediate: ownerChat,
    });
  };

  const pending = (): Situation[] =>
    [...situations.values()].filter((situation) => situation.revision > situation.deliveredRevision);

  const deliverPending = (): DeliveredSituation[] => {
    const items = pending().sort((a, b) => {
      if (LANE_RANK[a.lane] !== LANE_RANK[b.lane]) return LANE_RANK[a.lane] - LANE_RANK[b.lane];
      if (a.importance !== b.importance) return b.importance - a.importance;
      return a.firstSeen - b.firstSeen;
    });
    if (items.length === 0) return [];
    const delivered: DeliveredSituation[] = [];
    for (const situation of items) {
      const entry: DigestEntry = {
        eventType: situation.eventType,
        signature: `situation:${situation.key}`,
        summary: `[${situation.lane}/${situation.status}/r${situation.revision}] ${situation.summary}`,
        importance: situation.importance,
        ts: situation.lastSeen,
        count: situation.count,
      };
      deps.digest.add(entry);
      situation.deliveredRevision = situation.revision;
      delivered.push({
        key: situation.key,
        revision: situation.revision,
        lane: situation.lane,
        summary: situation.summary,
        invalidatesDecision: situation.invalidatesDecision,
        ...(situation.activityText !== undefined ? { activityText: situation.activityText } : {}),
      });
    }
    for (const situation of items) {
      if (situation.removeAfterDelivery && situation.deliveredRevision === situation.revision) {
        situations.delete(situation.key);
        if (situation.key === "inventory:gained") pickupTotals.clear();
      }
    }
    deps.onDeliver(delivered);
    return delivered;
  };

  const tick = (): void => {
    if (wakeQueued) return;
    refillTokens();
    const now = deps.clock.now();
    const allPending = pending();
    const due = allPending.filter(
      (situation) =>
        situation.dueAt <= now ||
        situation.deadlineAt <= now ||
        allPending.length >= deps.config().gatekeeper.bufferMaxEvents,
    );
    if (due.length === 0) return;
    due.sort((a, b) => {
      if (LANE_RANK[a.lane] !== LANE_RANK[b.lane]) return LANE_RANK[a.lane] - LANE_RANK[b.lane];
      return a.deadlineAt - b.deadlineAt;
    });
    const lead = due[0];
    if (lead === undefined) return;
    const running = deps.currentSkill();
    if (running !== null && (lead.lane !== "P1" || running.priority === "reflex")) {
      logger.debug("situation.skill-in-progress-delayed", {
        lane: lead.lane,
        key: lead.key,
        skill: running.name,
        invocationId: running.invocationId,
      });
      return;
    }
    if (lead.lane !== "P1" && tokens < 1) {
      logger.debug("situation.budget-delayed", {
        lane: lead.lane,
        tokens: Number(tokens.toFixed(2)),
        key: lead.key,
      });
      return;
    }
    wakeQueued = true;
    queuedLane = lead.lane;
    deps.onWake(lead.trigger);
  };

  return {
    ingest(event, verdict, activityText) {
      if (event.type === "perception.mob.hostileNear" || event.type === "perception.mob.leftArea") {
        ingestThreat(event, activityText);
      } else if (event.type === "perception.inventory.itemGained") {
        ingestPickup(event, activityText);
      } else if (event.type === "skill.completed" || event.type === "skill.failed") {
        ingestSkillFinished(event, verdict, activityText);
      } else if (event.type === "perception.player.died" || event.type === "perception.player.respawned") {
        ingestLifeCycle(event, activityText);
      } else {
        ingestGeneric(event, verdict, activityText);
      }
      tick();
    },
    tick,
    deliverPending,
    noteDecisionStarted() {
      refillTokens();
      if (queuedLane !== null && queuedLane !== "P1") {
        tokens = Math.max(0, tokens - 1);
      }
      wakeQueued = false;
      queuedLane = null;
    },
    reset() {
      situations.clear();
      hostiles.clear();
      pickupTotals.clear();
      threatSeverity = 0;
      wakeQueued = false;
      queuedLane = null;
      tokens = deps.config().gatekeeper.situationBurst;
      tokenUpdatedAt = deps.clock.now();
    },
    snapshot: () =>
      [...situations.values()].map((situation) => ({
        key: situation.key,
        revision: situation.revision,
        deliveredRevision: situation.deliveredRevision,
        lane: situation.lane,
        summary: situation.summary,
      })),
  };
}
