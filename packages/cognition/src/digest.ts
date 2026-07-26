/**
 * 事件 digest 缓冲（docs/03 · 3.4 [必须]）：
 *  - 同签名（eventType + summary 前 40 字符）重复 add 合并 count++；
 *  - 超 maxDigestEntries 淘汰最低 importance 条目，被淘汰的按 eventType 合并为
 *    计数条目（「… ×12」）保留于尾部——模型层长时间不可用时内存有界；
 *  - drain 取出并清空（唤醒时注入决策上下文）。
 */
import type { VoxEvent } from "@voxmind/core";
import type { DigestEntry, IDigestBuffer } from "./contracts";
import { safeJsonStringify } from "./util";

const SIG_SUMMARY_LEN = 40;

export function createDigestBuffer(opts: { maxEntries: () => number }): IDigestBuffer {
  const entries: DigestEntry[] = [];
  /** 被淘汰条目的按 eventType 计数合并（保留于尾部）。 */
  const overflow = new Map<string, { base: string; entry: DigestEntry }>();

  const signature = (e: DigestEntry): string => `${e.eventType}|${e.summary.slice(0, SIG_SUMMARY_LEN)}`;

  const renderOverflowSummary = (base: string, count: number): string =>
    count > 1 ? `${base} ×${count}` : base;

  const evictOne = (): void => {
    if (entries.length === 0) return;
    let idx = 0;
    for (let i = 1; i < entries.length; i++) {
      const cand = entries[i];
      const cur = entries[idx];
      if (cand !== undefined && cur !== undefined && cand.importance < cur.importance) idx = i;
    }
    const [evicted] = entries.splice(idx, 1);
    if (evicted === undefined) return;
    const merged = overflow.get(evicted.eventType);
    if (merged === undefined) {
      overflow.set(evicted.eventType, {
        base: evicted.summary,
        entry: {
          eventType: evicted.eventType,
          summary: renderOverflowSummary(evicted.summary, evicted.count),
          importance: evicted.importance,
          ts: evicted.ts,
          count: evicted.count,
        },
      });
    } else {
      merged.entry.count += evicted.count;
      merged.entry.ts = Math.max(merged.entry.ts, evicted.ts);
      merged.entry.importance = Math.max(merged.entry.importance, evicted.importance);
      merged.entry.summary = renderOverflowSummary(merged.base, merged.entry.count);
    }
  };

  const snapshotAll = (): DigestEntry[] => [
    ...entries.map((e) => ({ ...e })),
    ...[...overflow.values()].map((o) => ({ ...o.entry })),
  ];

  return {
    add(entry) {
      const s = signature(entry);
      const existing = entries.find((x) => signature(x) === s);
      if (existing !== undefined) {
        existing.count += entry.count;
        existing.ts = Math.max(existing.ts, entry.ts);
        existing.importance = Math.max(existing.importance, entry.importance);
        return;
      }
      entries.push({ ...entry });
      const max = Math.max(1, opts.maxEntries());
      while (entries.length > max) evictOne();
    },
    drain() {
      const out = snapshotAll();
      entries.length = 0;
      overflow.clear();
      return out;
    },
    peek: snapshotAll,
    size: () => entries.length + overflow.size,
    totalImportance() {
      return snapshotAll().reduce((sum, e) => sum + e.importance, 0);
    },
  };
}

// ── 事件一句话摘要（digest 条目 summary 的统一来源）──────────────────

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v : safeJsonStringify(v);
}

/** 事件 → 中文一句话摘要（入 digest 供主决策消费）。 */
export function summarizeEvent(e: VoxEvent): string {
  const p = asRecord(e.payload);
  switch (e.type) {
    case "perception.chat.message":
      return `${str(p["username"])}${p["isOwner"] === true ? "（owner）" : ""}说：${str(p["text"])}`;
    case "control.command":
      return `玩家指令：${str(p["text"])}`;
    case "perception.mob.hostileNear": {
      const ent = asRecord(p["entity"]);
      const d = typeof ent["distance"] === "number" ? `（距离约 ${Math.round(ent["distance"])}）` : "";
      return `敌对生物 ${str(ent["kind"])} 接近${d}`;
    }
    case "perception.mob.leftArea":
      return `敌对生物 ${str(p["kind"])} 离开区域`;
    case "perception.player.died":
      return `玩家死亡${typeof p["message"] === "string" ? `：${p["message"]}` : ""}`;
    case "perception.time.nightFalling":
      return "夜幕将至";
    case "perception.time.dawn":
      return "天亮了";
    case "perception.inventory.full":
      return "背包已满";
    case "perception.inventory.itemGained":
      return "获得了新物品";
    case "perception.hunger.low":
      return `饥饿值偏低（${typeof p["food"] === "number" ? p["food"] : "?"}）`;
    case "perception.summary":
      return `感知摘要：${str(p["text"])}`;
    case "skill.completed":
      return `技能 ${str(p["skill"])} 完成${typeof p["observations"] === "string" ? `：${p["observations"]}` : ""}`;
    case "skill.failed": {
      const reason = asRecord(p["reason"]);
      const obs = typeof p["observations"] === "string" ? `：${p["observations"]}` : "";
      return `技能 ${str(p["skill"])} 失败（${str(reason["kind"])}）${obs}`;
    }
    default:
      return `${e.type} ${safeJsonStringify(e.payload).slice(0, 80)}`;
  }
}
