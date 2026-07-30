/** 决策追踪的用户界面文案：兼容新结构化摘要与历史记录。 */
import type { TFunction } from "i18next";
import type { TraceItem } from "./api";

const TRIGGER_KEYS: Record<string, string> = {
  event: "detail.trace.triggerType.event",
  "skill-finished": "detail.trace.triggerType.skillFinished",
  situation: "detail.trace.triggerType.situation",
  "buffer-threshold": "detail.trace.triggerType.bufferThreshold",
  periodic: "detail.trace.triggerType.periodic",
  "player-command": "detail.trace.triggerType.playerCommand",
  recovery: "detail.trace.triggerType.recovery",
};

const SKILL_KEYS: Record<string, string> = {
  "nav.goto": "detail.skillName.navGoto",
  "nav.returnHome": "detail.skillName.navReturnHome",
  "gather.wood": "detail.skillName.gatherWood",
  "mine.block": "detail.skillName.mineBlock",
  "place.block": "detail.skillName.placeBlock",
  "craft.item": "detail.skillName.craftItem",
  "smelt.item": "detail.skillName.smeltItem",
  "survive.stabilize": "detail.skillName.surviveStabilize",
  "survive.eat": "detail.skillName.surviveEat",
  "survive.surface": "detail.skillName.surviveSurface",
  "survive.fleeDanger": "detail.skillName.surviveFleeDanger",
  "combat.retreat": "detail.skillName.combatRetreat",
  "collect.drops": "detail.skillName.collectDrops",
  "store.deposit": "detail.skillName.storeDeposit",
  "store.withdraw": "detail.skillName.storeWithdraw",
};

const EVENT_KEYS: Record<string, string> = {
  "control.command": "detail.eventName.controlCommand",
  "skill.started": "detail.eventName.skillStarted",
  "skill.completed": "detail.eventName.skillCompleted",
  "skill.failed": "detail.eventName.skillFailed",
  "skill.aborted": "detail.eventName.skillAborted",
  "perception.health.criticalDrop": "detail.eventName.healthCriticalDrop",
  "perception.health.drop": "detail.eventName.healthDrop",
  "perception.hunger.low": "detail.eventName.hungerLow",
  "perception.danger.lava": "detail.eventName.dangerLava",
  "perception.danger.drowning": "detail.eventName.dangerDrowning",
  "perception.mob.hostileNear": "detail.eventName.hostileNear",
  "perception.mob.leftArea": "detail.eventName.hostileLeft",
  "perception.player.died": "detail.eventName.playerDied",
  "perception.player.respawned": "detail.eventName.playerRespawned",
  "perception.path.blocked": "detail.eventName.pathBlocked",
  "perception.arrived": "detail.eventName.arrived",
  "perception.time.nightFalling": "detail.eventName.nightFalling",
  "perception.time.dawn": "detail.eventName.dawn",
  "perception.inventory.full": "detail.eventName.inventoryFull",
  "perception.inventory.itemGained": "detail.eventName.itemGained",
  "perception.advancement.made": "detail.eventName.advancementMade",
  "perception.chat.message": "detail.eventName.chatMessage",
  "perception.summary": "detail.eventName.perceptionSummary",
};

const ARG_KEYS: Record<string, string> = {
  target: "detail.actionArg.target",
  position: "detail.actionArg.position",
  x: "detail.actionArg.x",
  y: "detail.actionArg.y",
  z: "detail.actionArg.z",
  item: "detail.actionArg.item",
  itemName: "detail.actionArg.item",
  block: "detail.actionArg.block",
  blockName: "detail.actionArg.block",
  count: "detail.actionArg.count",
  amount: "detail.actionArg.count",
  radius: "detail.actionArg.radius",
  distance: "detail.actionArg.distance",
  direction: "detail.actionArg.direction",
  timeoutSec: "detail.actionArg.timeout",
};

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text === "" || text === "—" || text === "-" ? undefined : text;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function shortText(value: string, limit = 90): string {
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function formatSkillName(name: string, t: TFunction): string {
  const key = SKILL_KEYS[name];
  return key === undefined ? name : t(key);
}

function formatEventName(name: string, t: TFunction): string {
  const key = EVENT_KEYS[name];
  return key === undefined ? name : t(key);
}

function formatArgValue(value: unknown): string {
  if (typeof value === "string") return shortText(value, 48);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return shortText(value.map(String).join(", "), 48);
  const record = recordValue(value);
  if (record !== null) {
    const x = numberValue(record["x"]);
    const y = numberValue(record["y"]);
    const z = numberValue(record["z"]);
    if (x !== undefined && y !== undefined && z !== undefined) return `${x}, ${y}, ${z}`;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "…" : shortText(serialized, 48);
  } catch {
    return "…";
  }
}

function compactArgs(value: unknown, t: TFunction): string {
  const args = recordValue(value);
  if (args === null) return "";
  return Object.entries(args)
    .slice(0, 3)
    .map(([key, item]) => {
      const labelKey = ARG_KEYS[key];
      const label = labelKey === undefined ? key : t(labelKey);
      return `${label}=${formatArgValue(item)}`;
    })
    .join(t("detail.trace.argSeparator"));
}

export function formatTraceTrigger(trace: TraceItem, t: TFunction): string {
  const structured = recordValue(trace.summary["triggerDetail"]);
  const source = structured ?? trace.summary;
  const kind =
    stringValue(source["kind"]) ??
    stringValue(trace.summary["trigger"]) ??
    (stringValue(source["eventType"]) !== undefined ? "event" : undefined);
  if (kind === undefined) return t("detail.trace.triggerType.unknown");

  const baseKey = TRIGGER_KEYS[kind];
  const base = baseKey === undefined ? kind : t(baseKey);
  if (kind === "event") {
    const eventType = stringValue(source["eventType"]);
    return eventType === undefined
      ? base
      : t("detail.trace.trigger.event", { event: formatEventName(eventType, t) });
  }
  if (kind === "skill-finished") {
    const skill = stringValue(source["skill"]);
    const ok = booleanValue(source["ok"]);
    if (skill === undefined || ok === undefined) return base;
    const result = t(ok ? "detail.trace.result.success" : "detail.trace.result.failed");
    const detail = stringValue(source["detail"]);
    return detail === undefined
      ? t("detail.trace.trigger.skillFinished", {
          skill: formatSkillName(skill, t),
          result,
        })
      : t("detail.trace.trigger.skillFinishedDetail", {
          skill: formatSkillName(skill, t),
          result,
          detail: shortText(detail),
        });
  }
  if (kind === "situation") {
    const summary = stringValue(source["summary"]);
    return summary === undefined
      ? base
      : t("detail.trace.trigger.situation", { summary: shortText(summary) });
  }
  if (kind === "player-command") {
    const text = stringValue(source["text"]);
    return text === undefined
      ? base
      : t("detail.trace.trigger.playerCommand", { text: shortText(text) });
  }
  if (kind === "recovery") {
    const note = stringValue(source["note"]);
    return note === undefined
      ? base
      : t("detail.trace.trigger.recovery", { note: shortText(note) });
  }
  return base;
}

export function formatTraceAction(trace: TraceItem, t: TFunction): string {
  const legacy = recordValue(trace.summary["nextAction"]);
  const action = recordValue(trace.summary["nextActionDetail"]) ?? legacy;
  const kind = stringValue(action?.["kind"]) ?? stringValue(trace.summary["nextAction"]);
  if (kind === undefined || kind === "none") return t("detail.trace.action.none");

  if (kind === "skill") {
    const skill = recordValue(action?.["skill"]);
    const name = stringValue(skill?.["name"]);
    if (name === undefined) return t("detail.trace.action.skillGeneric");
    const args = compactArgs(skill?.["args"], t);
    return args === ""
      ? t("detail.trace.action.skill", { name: formatSkillName(name, t) })
      : t("detail.trace.action.skillArgs", { name: formatSkillName(name, t), args });
  }

  if (kind === "wait") {
    const wait = recordValue(action?.["wait"]);
    const reason = stringValue(wait?.["reason"]);
    const untilEvent = stringValue(wait?.["untilEvent"]);
    const timeoutSec = numberValue(wait?.["timeoutSec"]);
    if (reason === undefined) return t("detail.trace.action.wait");
    if (untilEvent !== undefined && timeoutSec !== undefined) {
      return t("detail.trace.action.waitEvent", {
        reason: shortText(reason),
        event: formatEventName(untilEvent, t),
        seconds: Math.round(timeoutSec),
      });
    }
    if (timeoutSec !== undefined) {
      return t("detail.trace.action.waitTimed", {
        reason: shortText(reason),
        seconds: Math.round(timeoutSec),
      });
    }
    return t("detail.trace.action.waitReason", { reason: shortText(reason) });
  }

  if (kind === "delegate") {
    const delegate = recordValue(action?.["delegate"]);
    const brief = stringValue(delegate?.["brief"]);
    const agent = stringValue(delegate?.["agent"]);
    if (brief === undefined) return t("detail.trace.action.delegate");
    return agent === undefined
      ? t("detail.trace.action.delegateBrief", { brief: shortText(brief) })
      : t("detail.trace.action.delegateAgent", {
          agent,
          brief: shortText(brief),
        });
  }

  if (kind === "server_command") {
    const command = recordValue(action?.["serverCommand"]);
    const text = stringValue(command?.["text"]);
    return text === undefined
      ? t("detail.trace.action.serverCommand")
      : t("detail.trace.action.serverCommandText", { text: shortText(text) });
  }

  return t("detail.trace.action.unknown", { kind });
}
