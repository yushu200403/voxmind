import { z } from "zod";
import type { Clock, ILogger, VoxEvent } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IModelRouter } from "@voxmind/model-gateway";
import type { IPerceptionQuery } from "@voxmind/perception";
import { COMBAT_ENGAGE_UNSUPPORTED_KINDS } from "@voxmind/skills";
import type { GatekeeperVerdict } from "./contracts";

export const ReflexPolicySchema = z.object({
  combat: z.object({
    stance: z.enum(["avoid", "selective", "engage"]),
    minHealth: z.number().min(1).max(20),
    maxHostiles: z.number().int().min(1).max(4),
    engageKinds: z.array(z.string().min(1)).max(24),
    avoidKinds: z.array(z.string().min(1)).max(24),
  }),
  underwater: z.object({
    honorWaterBreathing: z.boolean(),
    minRemainingTicks: z.number().int().min(20).max(6000),
  }),
  rationale: z.string().min(1).max(400),
});

export type ReflexPolicy = z.infer<typeof ReflexPolicySchema>;

export type UrgentThreatDecision =
  | { action: "flee"; reason: string }
  | {
      action: "engage";
      reason: string;
      args: {
        entityId: number;
        item: string;
        minHealth: number;
        maxHostiles: number;
        maxAttacks: number;
      };
    };

export interface ReflexPolicySnapshot {
  policy: ReflexPolicy | null;
  generatedAt: number | null;
  expiresAt: number | null;
  sourceRoute: string | null;
  fresh: boolean;
}

export interface ReflexPolicyHandle {
  start(): void;
  stop(): void;
  observe(event: VoxEvent): void;
  tick(): void;
  eventOverride(event: VoxEvent): GatekeeperVerdict | null;
  decideUrgentThreat(): UrgentThreatDecision;
  snapshot(): ReflexPolicySnapshot;
}

interface StoredPolicy {
  value: ReflexPolicy;
  fingerprint: string;
  generatedAt: number;
  expiresAt: number;
  sourceRoute: string;
}

const REFLEX_POLICY_ROUTE = "reflex-policy";
const RESEARCH_ROUTE = "research";
const WEAPON_PRIORITY = [
  "netherite_sword",
  "diamond_sword",
  "iron_sword",
  "stone_sword",
  "netherite_axe",
  "diamond_axe",
  "iron_axe",
  "stone_axe",
  "golden_sword",
  "wooden_sword",
] as const;

const UNSUPPORTED_REFLEX_COMBAT_KINDS = new Set<string>(
  COMBAT_ENGAGE_UNSUPPORTED_KINDS,
);

function normalizedName(name: string): string {
  const lower = name.trim().toLowerCase();
  const colon = lower.lastIndexOf(":");
  return colon >= 0 ? lower.slice(colon + 1) : lower;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function createReflexPolicyAgent(deps: {
  router: IModelRouter;
  perception: IPerceptionQuery;
  config: () => AppConfig;
  clock: Clock;
  logger: ILogger;
  playerId: string;
  systemPrompt: string;
  onUpdated?: (policy: ReflexPolicy, sourceRoute: string) => void;
}): ReflexPolicyHandle {
  const logger = deps.logger.child({ module: "reflex-policy", playerId: deps.playerId });
  let started = false;
  let dirty = true;
  let dirtyRevision = 0;
  let nextRefreshAt = Number.POSITIVE_INFINITY;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let lastObservedFingerprint = "";
  let inFlight: Promise<void> | null = null;
  let abortController: AbortController | null = null;
  let stored: StoredPolicy | null = null;
  let drowningSuppressed = false;

  const cfg = () => deps.config().cognition;

  const waterBreathingTicks = (): number => {
    const self = deps.perception.self();
    if (self === null) return 0;
    let remaining = 0;
    for (const effect of self.effects) {
      if (normalizedName(effect.name) !== "water_breathing") continue;
      remaining = Math.max(
        remaining,
        effect.durationTicks < 0 ? Number.MAX_SAFE_INTEGER : effect.durationTicks,
      );
    }
    return remaining;
  };

  const canSuppressDrowning = (air: number): { allowed: boolean; reason: string } => {
    const policy = currentPolicy();
    if (policy === null || !policy.value.underwater.honorWaterBreathing) {
      return { allowed: false, reason: "反射策略缺失、失效或未允许依赖水肺效果" };
    }
    if (air <= cfg().reflexPolicyEmergencyAir) {
      return { allowed: false, reason: `氧气 ${air} 已到硬紧急线` };
    }
    const requiredTicks = Math.max(
      cfg().reflexPolicyWaterBreathingSafetyTicks,
      policy.value.underwater.minRemainingTicks,
    );
    const remaining = waterBreathingTicks();
    if (remaining < requiredTicks) {
      return { allowed: false, reason: `水肺效果仅剩 ${remaining} tick，低于安全余量 ${requiredTicks}` };
    }
    return { allowed: true, reason: `水肺效果仍有 ${remaining} tick` };
  };

  const loadoutFingerprint = (): string => {
    const self = deps.perception.self();
    const inventory = deps.perception.inventory();
    const safetyTicks = cfg().reflexPolicyWaterBreathingSafetyTicks;
    return JSON.stringify({
      dimension: self?.dimension ?? deps.perception.env()?.dimension ?? "unknown",
      gameMode: self?.gameMode ?? "unknown",
      armor: inventory === null
        ? []
        : ["head", "chest", "legs", "feet"].map((slot) => {
            const armor = inventory.armor[slot as keyof typeof inventory.armor];
            return armor?.name ?? null;
          }),
      held: inventory?.heldItem?.name ?? null,
      weapons: inventory === null
        ? []
        : inventory.items
            .map((item) => item.name)
            .filter((name) => WEAPON_PRIORITY.includes(name as (typeof WEAPON_PRIORITY)[number]))
            .sort(),
      effects: self === null
        ? []
        : self.effects
            .map((effect) => ({
              name: normalizedName(effect.name),
              amplifier: effect.amplifier,
              safe: effect.durationTicks < 0 || effect.durationTicks >= safetyTicks,
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
    });
  };

  const requestRefresh = (reason: string, immediate = false): void => {
    if (!started || !cfg().reflexPolicyEnabled) return;
    dirty = true;
    dirtyRevision += 1;
    const due = deps.clock.now() + (immediate ? 0 : cfg().reflexPolicyDebounceMs);
    nextRefreshAt = Math.min(nextRefreshAt, due);
    logger.debug("reflex-policy.refresh-requested", { reason, dueAt: nextRefreshAt });
  };

  const currentPolicy = (): StoredPolicy | null => {
    if (!cfg().reflexPolicyEnabled) return null;
    if (stored === null || deps.clock.now() >= stored.expiresAt) return null;
    return stored.fingerprint === loadoutFingerprint() ? stored : null;
  };

  const routeKey = (): string | null => {
    if (deps.router.resolve(REFLEX_POLICY_ROUTE) !== null) return REFLEX_POLICY_ROUTE;
    if (deps.router.resolve(RESEARCH_ROUTE) !== null) return RESEARCH_ROUTE;
    return null;
  };

  const refresh = async (fingerprint: string, revision: number): Promise<void> => {
    const route = routeKey();
    if (route === null) {
      logger.warn("reflex-policy.route-missing", {
        message: "未配置 reflex-policy 或 research 模型路由，继续使用保守反射策略",
      });
      dirty = true;
      nextRefreshAt = deps.clock.now() + cfg().reflexPolicyMinIntervalSec * 1000;
      return;
    }
    const self = deps.perception.self();
    const inventory = deps.perception.inventory();
    const state = {
      playerAggressiveness: deps.config().player.aggressiveness,
      self: self === null
        ? null
        : {
            health: self.health,
            food: self.food,
            air: self.air,
            inWater: self.inWater,
            inLava: self.inLava,
            dimension: self.dimension,
            gameMode: self.gameMode,
            effects: self.effects,
          },
      inventory: inventory === null
        ? null
        : {
            heldItem: inventory.heldItem?.name ?? null,
            armor: inventory.armor,
            availableWeapons: inventory.items
              .map((item) => item.name)
              .filter((name) => WEAPON_PRIORITY.includes(name as (typeof WEAPON_PRIORITY)[number])),
          },
      combatSnapshot: deps.perception.snapshot("combat", 1400).text,
      localSafetyEnvelope: {
        hardMinHealth: cfg().reflexPolicyHardMinHealth,
        hardMaxHostiles: cfg().reflexPolicyHardMaxHostiles,
        unsupportedCombatKinds: [...UNSUPPORTED_REFLEX_COMBAT_KINDS],
        waterBreathingSafetyTicks: cfg().reflexPolicyWaterBreathingSafetyTicks,
        emergencyAir: cfg().reflexPolicyEmergencyAir,
      },
    };
    const controller = new AbortController();
    abortController = controller;
    const result = await (async () => {
      try {
        return await deps.router.chatStructured(
          route,
          {
            system: deps.systemPrompt,
            messages: [{ role: "user", content: `当前反射策略输入：\n${JSON.stringify(state)}` }],
            metadata: {
              agentId: REFLEX_POLICY_ROUTE,
              correlationId: `reflex-policy-${deps.clock.now()}`,
              playerId: deps.playerId,
            },
          },
          ReflexPolicySchema,
          { signal: controller.signal, maxValidateRetries: 1 },
        );
      } finally {
        if (abortController === controller) abortController = null;
      }
    })();
    if (!started || controller.signal.aborted) return;
    if (!result.ok) {
      logger.warn("reflex-policy.refresh-failed", {
        message: "反射策略生成失败，继续使用保守策略",
        error: result.error.kind,
      });
      dirty = true;
      nextRefreshAt = deps.clock.now() + cfg().reflexPolicyMinIntervalSec * 1000;
      return;
    }
    if (fingerprint !== loadoutFingerprint()) {
      logger.info("reflex-policy.stale-result-discarded", {
        message: "策略生成期间装备或效果已变化，丢弃过时结果",
      });
      dirty = true;
      nextRefreshAt = deps.clock.now() + cfg().reflexPolicyMinIntervalSec * 1000;
      return;
    }
    const now = deps.clock.now();
    stored = {
      value: result.value.value,
      fingerprint,
      generatedAt: now,
      expiresAt: now + cfg().reflexPolicyTtlSec * 1000,
      sourceRoute: route,
    };
    if (dirtyRevision === revision) {
      dirty = false;
      nextRefreshAt = Number.POSITIVE_INFINITY;
    }
    logger.info("reflex-policy.updated", {
      message: "反射策略已更新",
      route,
      stance: stored.value.combat.stance,
      expiresAt: stored.expiresAt,
      rationale: stored.value.rationale,
    });
    deps.onUpdated?.(stored.value, route);
  };

  const beginRefresh = (): void => {
    const fingerprint = loadoutFingerprint();
    const revision = dirtyRevision;
    dirty = false;
    lastAttemptAt = deps.clock.now();
    nextRefreshAt = Number.POSITIVE_INFINITY;
    const task = refresh(fingerprint, revision).catch((error: unknown) => {
      logger.warn("reflex-policy.refresh-threw", {
        message: "反射策略生成异常，继续使用保守策略",
        error: error instanceof Error ? error.message : String(error),
      });
      dirty = true;
      nextRefreshAt = deps.clock.now() + cfg().reflexPolicyMinIntervalSec * 1000;
    });
    const wrapped = task.finally(() => {
      if (inFlight === wrapped) inFlight = null;
    });
    inFlight = wrapped;
  };

  const bestWeapon = (): string | null => {
    const inventory = deps.perception.inventory();
    if (inventory === null) return null;
    const available = new Set(inventory.items.map((item) => item.name));
    if (inventory.heldItem !== undefined) available.add(inventory.heldItem.name);
    return WEAPON_PRIORITY.find((name) => available.has(name)) ?? null;
  };

  return {
    start() {
      if (started) return;
      started = true;
      drowningSuppressed = false;
      lastObservedFingerprint = loadoutFingerprint();
      requestRefresh("认知层启动");
    },

    stop() {
      started = false;
      abortController?.abort();
      abortController = null;
      inFlight = null;
      drowningSuppressed = false;
    },

    observe(event) {
      if (event.type !== "skill.failed" && event.type !== "skill.aborted") return;
      const payload = event.payload as { skill?: unknown; name?: unknown } | null;
      const skill = typeof payload?.skill === "string"
        ? payload.skill
        : typeof payload?.name === "string"
          ? payload.name
          : "";
      if (skill === "combat.engage") requestRefresh("短时战斗结果需要重新评估");
    },

    tick() {
      if (!started || !cfg().reflexPolicyEnabled) return;
      const now = deps.clock.now();
      const fingerprint = loadoutFingerprint();
      if (fingerprint !== lastObservedFingerprint) {
        lastObservedFingerprint = fingerprint;
        requestRefresh("装备、维度或效果状态变化");
      }
      if (stored !== null && now >= stored.expiresAt && !dirty) {
        requestRefresh("缓存策略到期", true);
      }
      if (!dirty || inFlight !== null || now < nextRefreshAt) return;
      const earliest = lastAttemptAt + cfg().reflexPolicyMinIntervalSec * 1000;
      if (now < earliest) {
        nextRefreshAt = earliest;
        return;
      }
      beginRefresh();
    },

    eventOverride(event) {
      const self = deps.perception.self();
      if (event.type === "system.timer.tick") {
        if (!drowningSuppressed) return null;
        if (
          self === null ||
          !self.inWater ||
          self.air >= deps.config().gatekeeper.drowningAirThreshold
        ) {
          drowningSuppressed = false;
          return null;
        }
        const decision = canSuppressDrowning(self.air);
        if (decision.allowed) return null;
        drowningSuppressed = false;
        return {
          disposition: "REFLEX",
          priority: "reflex",
          importance: 1,
          reason: `此前由水肺策略抑制的低氧状态需要上浮：${decision.reason}`,
          reflexSkill: "survive.surface",
          tier: 0,
        };
      }
      if (event.type !== "perception.danger.drowning") return null;
      drowningSuppressed = false;
      const payloadAir = finiteNumber((event.payload as { air?: unknown } | null)?.air, self?.air ?? 0);
      const decision = canSuppressDrowning(payloadAir);
      if (!decision.allowed) return null;
      drowningSuppressed = true;
      return {
        disposition: "IGNORE",
        priority: "low",
        importance: 0,
        reason: `${decision.reason}，策略允许继续水下活动`,
        tier: 1,
      };
    },

    decideUrgentThreat() {
      const self = deps.perception.self();
      if (self === null) return { action: "flee", reason: "缺少新鲜自身状态" };
      const policy = currentPolicy();
      if (policy === null) return { action: "flee", reason: "反射策略缺失、过期或与当前装备不匹配" };
      if (policy.value.combat.stance === "avoid") {
        return { action: "flee", reason: `策略选择避免战斗：${policy.value.rationale}` };
      }
      const minimumHealth = Math.max(cfg().reflexPolicyHardMinHealth, policy.value.combat.minHealth);
      if (self.health < minimumHealth) {
        return { action: "flee", reason: `生命值 ${self.health} 低于迎战线 ${minimumHealth}` };
      }
      const hostiles = deps.perception.hostilesNear(deps.config().gatekeeper.hostileLeaveRadius);
      const maxHostiles = Math.min(
        cfg().reflexPolicyHardMaxHostiles,
        policy.value.combat.maxHostiles,
      );
      if (hostiles.length === 0) return { action: "flee", reason: "缺少可核验的敌对目标" };
      if (hostiles.length > maxHostiles) {
        return { action: "flee", reason: `敌对数量 ${hostiles.length} 超过迎战上限 ${maxHostiles}` };
      }
      const avoidKinds = new Set(policy.value.combat.avoidKinds.map(normalizedName));
      const unsupported = hostiles.find(
        (hostile) => UNSUPPORTED_REFLEX_COMBAT_KINDS.has(normalizedName(hostile.kind)),
      );
      if (unsupported !== undefined) {
        return { action: "flee", reason: `当前短时战斗技能不支持安全应对 ${unsupported.kind}` };
      }
      const avoided = hostiles.find((hostile) => avoidKinds.has(normalizedName(hostile.kind)));
      if (avoided !== undefined) {
        return { action: "flee", reason: `策略要求避开 ${avoided.kind}` };
      }
      const engageKinds = new Set(policy.value.combat.engageKinds.map(normalizedName));
      const target = [...hostiles].sort((a, b) => a.distance - b.distance)[0]!;
      if (
        policy.value.combat.stance === "selective" &&
        !engageKinds.has(normalizedName(target.kind))
      ) {
        return { action: "flee", reason: `选择性迎战策略未允许 ${target.kind}` };
      }
      const item = bestWeapon();
      if (item === null) return { action: "flee", reason: "没有可核验的近战武器" };
      return {
        action: "engage",
        reason: `策略允许用 ${item} 短时迎战 ${target.kind}：${policy.value.rationale}`,
        args: {
          entityId: target.id,
          item,
          minHealth: minimumHealth,
          maxHostiles,
          maxAttacks: cfg().reflexPolicyCombatMaxAttacks,
        },
      };
    },

    snapshot() {
      const policy = currentPolicy();
      return {
        policy: stored?.value ?? null,
        generatedAt: stored?.generatedAt ?? null,
        expiresAt: stored?.expiresAt ?? null,
        sourceRoute: stored?.sourceRoute ?? null,
        fresh: policy !== null,
      };
    },
  };
}
