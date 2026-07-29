/**
 * DigestBuffer 测试：签名合并 / 容量淘汰（计数摘要保留尾部）/ drain 清空 / 重要度合计。
 */
import { describe, expect, it } from "vitest";
import { createDigestBuffer, summarizeEvent, type DigestEntry } from "@voxmind/cognition";

function entry(partial: Partial<DigestEntry> & { eventType: string; summary: string }): DigestEntry {
  return { importance: 0.5, ts: 1000, count: 1, ...partial };
}

describe("DigestBuffer", () => {
  it("同签名（eventType+summary 前 40 字符）重复 add 合并 count++，取最大重要度与最新 ts", () => {
    const d = createDigestBuffer({ maxEntries: () => 8 });
    d.add(entry({ eventType: "perception.mob.hostileNear", summary: "敌对生物 zombie 接近", importance: 0.4, ts: 1 }));
    d.add(entry({ eventType: "perception.mob.hostileNear", summary: "敌对生物 zombie 接近", importance: 0.8, ts: 2 }));
    expect(d.size()).toBe(1);
    const [e] = d.peek();
    expect(e?.count).toBe(2);
    expect(e?.importance).toBe(0.8);
    expect(e?.ts).toBe(2);
  });

  it("显式态势签名优先于变化中的摘要文本", () => {
    const d = createDigestBuffer({ maxEntries: () => 8 });
    d.add(
      entry({
        eventType: "perception.mob.hostile",
        signature: "situation:threat:nearby",
        summary: "附近敌对态势：zombie×1，最近 20 格",
        count: 1,
      }),
    );
    d.add(
      entry({
        eventType: "perception.mob.hostile",
        signature: "situation:threat:nearby",
        summary: "附近敌对态势：zombie×20，最近 12 格",
        importance: 0.9,
        count: 19,
      }),
    );
    expect(d.size()).toBe(1);
    expect(d.peek()[0]?.count).toBe(20);
    expect(d.peek()[0]?.importance).toBe(0.9);
    expect(d.peek()[0]?.summary).toContain("zombie×20");
  });

  it("超容量淘汰最低 importance，被淘汰的按 eventType 合并为计数条目保留于尾部", () => {
    const d = createDigestBuffer({ maxEntries: () => 3 });
    d.add(entry({ eventType: "a", summary: "重要事件A", importance: 0.9 }));
    d.add(entry({ eventType: "b", summary: "重要事件B", importance: 0.8 }));
    d.add(entry({ eventType: "noise", summary: "远处敌对怪出现", importance: 0.1 }));
    d.add(entry({ eventType: "noise", summary: "远处又有敌对怪", importance: 0.1 }));
    // 两条 noise 先后被淘汰，合并为一条计数摘要
    const all = d.peek();
    expect(all.length).toBe(3); // 2 条高分明细 + 1 条合并计数，严格不超过上限
    const tail = all[all.length - 1];
    expect(tail?.eventType).toBe("digest.overflow");
    expect(tail?.count).toBe(2);
    expect(tail?.summary).toContain("已压缩 2 条");
    expect(tail?.summary).toContain("远处敌对怪出现");
    // 高分条目保留
    expect(all.map((e) => e.eventType)).toContain("a");
    expect(all.map((e) => e.eventType)).toContain("b");
  });

  it("drain 取出并清空；再次 drain 为空", () => {
    const d = createDigestBuffer({ maxEntries: () => 4 });
    d.add(entry({ eventType: "a", summary: "x" }));
    d.add(entry({ eventType: "b", summary: "y" }));
    const out = d.drain();
    expect(out.length).toBe(2);
    expect(d.size()).toBe(0);
    expect(d.drain()).toEqual([]);
    expect(d.totalImportance()).toBe(0);
  });

  it("totalImportance 为全部条目（含尾部计数条目）重要度之和", () => {
    const d = createDigestBuffer({ maxEntries: () => 2 });
    d.add(entry({ eventType: "a", summary: "x", importance: 0.9 }));
    d.add(entry({ eventType: "b", summary: "y", importance: 0.7 }));
    d.add(entry({ eventType: "c", summary: "z", importance: 0.2 }));
    expect(d.size()).toBe(2);
    expect(d.totalImportance()).toBeCloseTo(0.9 + 0.7, 5);
  });

  it("配置热降容量后，即使下一条命中已有签名也立即收缩", () => {
    let limit = 4;
    const d = createDigestBuffer({ maxEntries: () => limit });
    d.add(entry({ eventType: "a", summary: "A", importance: 0.9 }));
    d.add(entry({ eventType: "b", summary: "B", importance: 0.8 }));
    d.add(entry({ eventType: "c", summary: "C", importance: 0.1 }));
    limit = 2;

    d.add(entry({ eventType: "a", summary: "A", importance: 0.9 }));

    expect(d.size()).toBe(2);
    expect(d.peek().some((item) => item.eventType === "a" && item.count === 2)).toBe(true);
  });

  it("技能中止摘要明确取消不构成物理死锁证据", () => {
    const summary = summarizeEvent({
      id: "e1",
      type: "skill.aborted",
      ts: 1,
      source: "skill-engine",
      payload: { skill: "nav.goto", abortReason: "preempted" },
    });

    expect(summary).toContain("调度、抢占或生命周期取消");
    expect(summary).toContain("不能作为碰撞、寻路或物理死锁证据");
  });
});
