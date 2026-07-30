/**
 * Gatekeeper 三级判定（docs/03 · 3.4）：
 *  - Tier0 反射（纯代码，微秒级）：生命危急/岩浆/溺水 → REFLEX 直发反射技能；
 *  - Tier1 确定性规则（纯代码）：owner/指令/技能收尾/威胁类保守 WAKE_NOW，
 *    环境类 BUFFER（importance 0.3~0.6），专门通路事件 IGNORE；
 *  - Tier2 小模型（仅 Tier1 未覆盖的未知类型事件且 tier2Enabled）：结构化判定，
 *    同事件类型签名 30s 缓存（clock 驱动）；失败/超时降级 BUFFER normal 0.5
 *    （威胁类在 Tier1 已保守升级，到不了这里）。
 * judge 为 async，但 Tier0/1 同步路径不 await 任何模型调用。
 */
import type { Clock, ILogger, VoxEvent } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IModelRouter } from "@voxmind/model-gateway";
import { Tier2OutputSchema, type GatekeeperVerdict, type IGatekeeper } from "./contracts";
import { errMsg, safeJsonStringify } from "./util";

const TIER2_CACHE_MS = 30_000;
const TIER2_FAILURE_CACHE_MS = 5_000;
const TIER2_PAYLOAD_MAX = 300;

type Priority = GatekeeperVerdict["priority"];

const wakeNow = (priority: Priority, importance: number, reason: string): GatekeeperVerdict => ({
  disposition: "WAKE_NOW",
  priority,
  importance,
  reason,
  tier: 1,
});

const buffer = (priority: Priority, importance: number, reason: string): GatekeeperVerdict => ({
  disposition: "BUFFER",
  priority,
  importance,
  reason,
  tier: 1,
});

const ignore = (reason: string): GatekeeperVerdict => ({
  disposition: "IGNORE",
  priority: "low",
  importance: 0,
  reason,
  tier: 1,
});

const reflex = (skill: string, reason: string): GatekeeperVerdict => ({
  disposition: "REFLEX",
  priority: "reflex",
  importance: 1,
  reason,
  reflexSkill: skill,
  tier: 0,
});

export function createGatekeeper(deps: {
  router: IModelRouter;
  config: () => AppConfig;
  clock: Clock;
  logger: ILogger;
  tier2Prompt: string;
  /** 当前任务一句话（Tier2 输入；由认知层维护缓存，保持同步读取）。 */
  currentTask: () => string;
  playerId: string;
}): IGatekeeper {
  const logger = deps.logger.child({ module: "gatekeeper" });
  /** Tier2 结果按事件类型与载荷语义签名短时缓存。 */
  const cache = new Map<string, { verdict: GatekeeperVerdict; at: number; ttlMs: number }>();
  /** 同签名并发事件共享一次在途判定，避免缓存建立前形成请求风暴。 */
  const inFlight = new Map<string, Promise<GatekeeperVerdict>>();

  const tier0 = (e: VoxEvent): GatekeeperVerdict | null => {
    switch (e.type) {
      case "perception.health.criticalDrop":
        return reflex("survive.stabilize", "生命危急，立即执行确定性稳定策略");
      case "perception.danger.lava":
        return reflex("survive.fleeDanger", "身处岩浆，反射逃离");
      case "perception.danger.drowning":
        return reflex("survive.surface", "溺水，立即上浮恢复空气");
      default:
        return null;
    }
  };

  const tier1 = (e: VoxEvent): GatekeeperVerdict | null => {
    const t = e.type;
    if (t === "control.command") return wakeNow("high", 0.9, "玩家/控制面指令");
    if (t === "perception.chat.message") {
      const isOwner = (e.payload as { isOwner?: unknown } | null)?.isOwner === true;
      return isOwner
        ? wakeNow("high", 0.8, "owner 发言")
        : buffer("low", 0.3, "非 owner 发言：仅社交/情报，不任务化");
    }
    if (t === "skill.completed") return wakeNow("normal", 0.7, "技能完成，推进下一步");
    if (t === "skill.failed") return wakeNow("normal", 0.7, "技能失败，需重新决策");
    if (t === "perception.mob.hostileNear") return wakeNow("high", 0.8, "敌对生物接近（威胁类保守唤醒）");
    if (t === "perception.player.died") return buffer("high", 0.9, "玩家死亡，等待重生后统一恢复规划");
    if (t === "perception.player.respawned") return wakeNow("high", 0.9, "玩家已重生，需恢复规划");
    if (t === "perception.health.drop") return buffer("normal", 0.6, "生命值下降");
    if (t === "perception.path.blocked") return buffer("normal", 0.6, "路径受阻");
    if (t === "perception.arrived") return buffer("normal", 0.5, "已抵达目标位置");
    if (t === "perception.time.nightFalling") return buffer("normal", 0.5, "入夜");
    if (t === "perception.time.dawn") return buffer("low", 0.4, "天亮");
    if (t === "perception.inventory.full") return buffer("normal", 0.5, "背包满");
    if (t === "perception.advancement.made") return buffer("low", 0.4, "达成成就");
    if (t === "perception.inventory.itemGained") return buffer("low", 0.3, "获得物品");
    if (t === "perception.hunger.low") return buffer("normal", 0.6, "饥饿值偏低");
    if (t === "perception.summary") return buffer("low", 0.4, "感知聚合摘要");
    if (t === "perception.mob.leftArea") return buffer("low", 0.3, "敌对生物离开");
    if (t === "skill.aborted") {
      const abortReason = (e.payload as { abortReason?: unknown } | null)?.abortReason;
      return abortReason === "timeout"
        ? wakeNow("normal", 0.7, "技能超时中止，需在短时间窗内恢复规划")
        : buffer("normal", 0.6, "技能已被调度或生命周期取消，合并到后续决策");
    }
    if (
      t.startsWith("perception.connection.") ||
      t === "system.timer.tick" ||
      t === "skill.progress" ||
      t === "skill.started" ||
      t.startsWith("agent.") ||
      t.startsWith("health.")
    ) {
      return ignore("专门通路处理，不进决策");
    }
    return null;
  };

  return {
    async judge(e: VoxEvent): Promise<GatekeeperVerdict> {
      const v0 = tier0(e);
      if (v0 !== null) return v0;
      const v1 = tier1(e);
      if (v1 !== null) return v1;

      // ── Tier2：仅未知类型的模糊事件 ──
      if (!deps.config().gatekeeper.tier2Enabled) {
        return { disposition: "BUFFER", priority: "normal", importance: 0.5, reason: "Tier2 关闭，默认缓冲", tier: 2 };
      }
      const now = deps.clock.now();
      const payloadJson = safeJsonStringify(e.payload).slice(0, TIER2_PAYLOAD_MAX);
      const cacheKey = `${e.type}|${payloadJson}`;
      const cached = cache.get(cacheKey);
      if (cached !== undefined) {
        if (now - cached.at < cached.ttlMs) return cached.verdict;
        cache.delete(cacheKey);
      }
      const pending = inFlight.get(cacheKey);
      if (pending !== undefined) return pending;

      const task = (async (): Promise<GatekeeperVerdict> => {
        try {
          const r = await deps.router.chatStructured(
            "gatekeeper",
            {
              system: deps.tier2Prompt,
              messages: [
                {
                  role: "user",
                  content: `事件类型：${e.type}\n事件内容：${payloadJson}\n当前任务：${deps.currentTask() || "（无）"}`,
                },
              ],
              metadata: {
                agentId: "gatekeeper",
                correlationId: e.correlationId ?? e.id,
                playerId: deps.playerId,
              },
            },
            Tier2OutputSchema,
          );
          if (r.ok) {
            const out = r.value.value;
            const verdict: GatekeeperVerdict = {
              disposition: out.disposition,
              priority: out.priority,
              importance: out.importance,
              reason: out.reason,
              tier: 2,
            };
            cache.set(cacheKey, { verdict, at: deps.clock.now(), ttlMs: TIER2_CACHE_MS });
            return verdict;
          }
          logger.warn("gatekeeper.tier2-error", { type: e.type, error: r.error.kind });
        } catch (err) {
          logger.warn("gatekeeper.tier2-threw", { type: e.type, error: errMsg(err) });
        }
        const fallback: GatekeeperVerdict = {
          disposition: "BUFFER",
          priority: "normal",
          importance: 0.5,
          reason: "Tier2 判定失败，降级缓冲",
          tier: 2,
        };
        cache.set(cacheKey, {
          verdict: fallback,
          at: deps.clock.now(),
          ttlMs: TIER2_FAILURE_CACHE_MS,
        });
        return fallback;
      })().finally(() => {
        inFlight.delete(cacheKey);
      });
      inFlight.set(cacheKey, task);
      return task;
    },
  };
}
