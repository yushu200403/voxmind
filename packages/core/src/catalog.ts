/**
 * 事件目录（Event Catalog）：全 Runtime 事件类型与 payload 的单一事实源。
 * @doc docs/03-agents-orchestration.md#331-事件目录event-catalog节选
 */
import type { EntityObs, FailureReason, NormalizedMcEvent } from "./mc-types";
import type { GameMode, ItemStack, Vec3 } from "./types";

export type EventPriority = "reflex" | "high" | "normal" | "low";

export interface EventPayloads {
  // ── 感知（04 → 03）─────────────────────────────
  "perception.mob.hostileNear": { entity: EntityObs };
  "perception.mob.leftArea": { entityId: number; kind: string };
  "perception.health.drop": { from: number; to: number };
  "perception.health.criticalDrop": { health: number };
  "perception.hunger.low": { food: number };
  "perception.player.died": { deathPosition?: Vec3; message?: string };
  "perception.player.respawned": Record<string, never>;
  "perception.chat.message": { username: string; text: string; isOwner: boolean };
  "perception.time.nightFalling": Record<string, never>;
  "perception.time.dawn": Record<string, never>;
  "perception.inventory.full": Record<string, never>;
  "perception.inventory.itemGained": { items: ItemStack[] };
  "perception.path.blocked": { position: Vec3 };
  "perception.arrived": { position: Vec3 };
  "perception.connection.lost": { reason?: string };
  "perception.connection.restored": Record<string, never>;
  "perception.self.gameMode.changed": { from: GameMode; to: GameMode };
  "perception.danger.lava": { position: Vec3 };
  "perception.danger.drowning": { air: number };
  /** 从服务器广播解析出的本玩家成就/进度达成。 */
  "perception.advancement.made": { title: string };
  /** 感知层背压合并出的摘要事件（docs/04 · 4.3）。 */
  "perception.summary": { text: string; count: number };

  // ── 技能生命周期（05）──────────────────────────
  "skill.started": { skill: string; args: unknown; invocationId: string };
  "skill.progress": { skill: string; invocationId: string; note?: string; percent?: number };
  "skill.completed": { skill: string; invocationId: string; observations?: string };
  "skill.failed": {
    skill: string;
    invocationId: string;
    reason: FailureReason;
    recoverable: boolean;
    observations?: string;
  };
  "skill.aborted": {
    skill: string;
    invocationId: string;
    abortReason: "preempted" | "cancelled" | "timeout";
  };

  // ── 决策（03）──────────────────────────────────
  "agent.decision.requested": { trigger: string };
  "agent.decision.made": { traceId: string; nextActionKind: string };
  "agent.decision.failed": { error: string };
  "agent.decision.cancelled": { reason: "preempted" | "stale" | "stopped" };

  // ── 控制面/玩家指令（11 → 03）──────────────────
  "control.command": { text: string; origin: "ui" | "owner-chat" };
  "control.chat": { text: string };

  // ── 健康/恢复（09）─────────────────────────────
  "health.stuck": { signal: string; detail: string; class: "generic" | "model-layer" };
  "health.recovery": {
    level: "L1" | "L2" | "L3" | "L4" | "safe-mode";
    stage: "start" | "done" | "failed";
    detail?: string;
  };

  // ── 系统 ──────────────────────────────────────
  "system.timer.tick": { tickMs: number };
  "system.checkpoint.saved": { checkpointId: string };
  "system.shutdown": { reason: string };

  // ── Adapter 原始归一化事件（仅供回放/诊断，业务经感知层语义事件）──
  "adapter.event": NormalizedMcEvent;
}

export type EventType = keyof EventPayloads;

/** 事件默认优先级（Gatekeeper 可覆盖；docs/03 · 3.3.1）。 */
export const DEFAULT_EVENT_PRIORITY: Partial<Record<EventType, EventPriority>> = {
  "perception.health.criticalDrop": "reflex",
  "perception.danger.lava": "reflex",
  "perception.danger.drowning": "reflex",
  "perception.mob.hostileNear": "high",
  "perception.player.died": "high",
  "perception.connection.lost": "high",
  "perception.self.gameMode.changed": "normal",
  "control.command": "high",
  "skill.completed": "normal",
  "skill.failed": "normal",
  "perception.chat.message": "normal",
  "perception.inventory.full": "normal",
  "perception.path.blocked": "normal",
  "perception.time.nightFalling": "low",
  "system.timer.tick": "low",
};
