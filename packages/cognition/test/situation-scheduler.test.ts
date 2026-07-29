/**
 * 态势调度器测试：双时间窗、P1 安全优先、普通调用额度和容量上限。
 */
import { describe, expect, it } from "vitest";
import { ManualClock, noopLogger, type VoxEvent } from "@voxmind/core";
import { loadConfig, type AppConfig } from "@voxmind/config";
import {
  createDigestBuffer,
  createSituationScheduler,
  type GatekeeperVerdict,
  type WakeTrigger,
} from "@voxmind/cognition";
import { unwrapOk } from "./helpers";

const WAKE_HIGH: GatekeeperVerdict = {
  disposition: "WAKE_NOW",
  priority: "high",
  importance: 0.9,
  reason: "危险",
  tier: 1,
};

const BUFFER_LOW: GatekeeperVerdict = {
  disposition: "BUFFER",
  priority: "low",
  importance: 0.3,
  reason: "背景",
  tier: 1,
};

function event(type: string, payload: unknown, ts: number): VoxEvent {
  return { id: `${type}-${ts}`, type, payload, ts, source: "test" };
}

function rig(overrides?: Record<string, unknown>, initialSkill: string | null = null) {
  const clock = new ManualClock(1_000);
  const store = unwrapOk(loadConfig({ env: {}, overrides: [{ gatekeeper: overrides ?? {} }] }));
  const digest = createDigestBuffer({ maxEntries: () => 64 });
  const wakes: WakeTrigger[] = [];
  const invalidations: string[] = [];
  const urgent: string[] = [];
  const delivered: string[][] = [];
  let runningSkill = initialSkill;
  let runningPriority: "main" | "reflex" = "main";
  const scheduler = createSituationScheduler({
    config: (): AppConfig => store.current(),
    clock,
    logger: noopLogger,
    digest,
    currentSkill: () =>
      runningSkill === null
        ? null
        : {
            name: runningSkill,
            invocationId: "inv-running",
            startedAt: clock.now(),
            priority: runningPriority,
          },
    onWake: (trigger) => wakes.push(trigger),
    onInvalidate: (reason) => invalidations.push(reason),
    onUrgent: (reason) => urgent.push(reason),
    onDeliver: (items) => delivered.push(items.map((item) => item.summary)),
  });
  return {
    clock,
    store,
    digest,
    wakes,
    invalidations,
    urgent,
    delivered,
    scheduler,
    setRunningSkill: (name: string | null, priority: "main" | "reflex" = "main") => {
      runningSkill = name;
      runningPriority = priority;
    },
  };
}

describe("态势调度器", () => {
  it("20格敌对态势进入 P1，100ms 微批前不唤醒，到期后只排一次", () => {
    const r = rig();
    r.scheduler.ingest(
      event(
        "perception.mob.hostileNear",
        {
          entity: {
            id: 1,
            kind: "zombie",
            category: "hostile",
            position: { x: 20, y: 64, z: 0 },
            distance: 20,
          },
        },
        r.clock.now(),
      ),
      WAKE_HIGH,
    );
    expect(r.invalidations).toHaveLength(1);
    expect(r.wakes).toHaveLength(0);

    r.clock.advance(99);
    r.scheduler.tick();
    expect(r.wakes).toHaveLength(0);
    r.clock.advance(1);
    r.scheduler.tick();
    r.scheduler.tick();
    expect(r.wakes).toHaveLength(1);
    expect(r.wakes[0]).toMatchObject({ kind: "situation", lane: "P1" });
  });

  it("同批 20 只怪进入 12 格紧急线时只触发一次本地反射", () => {
    const r = rig();
    for (let id = 1; id <= 20; id++) {
      r.scheduler.ingest(
        event(
          "perception.mob.hostileNear",
          {
            entity: {
              id,
              kind: "zombie",
              category: "hostile",
              position: { x: 12, y: 64, z: 0 },
              distance: 12,
            },
          },
          r.clock.now(),
        ),
        WAKE_HIGH,
      );
    }
    expect(r.urgent).toHaveLength(1);
  });

  it("P3 普通态势受令牌桶约束，额度恢复后再唤醒", () => {
    const r = rig({
      p3DebounceMs: 0,
      p3MaxWaitMs: 1,
      situationCallsPerMinute: 1,
      situationBurst: 1,
    });
    r.scheduler.ingest(event("perception.time.nightFalling", {}, r.clock.now()), BUFFER_LOW);
    expect(r.wakes).toHaveLength(1);
    r.scheduler.noteDecisionStarted();
    r.scheduler.deliverPending();

    r.clock.advance(1);
    r.scheduler.ingest(event("perception.advancement.made", { title: "Stone Age" }, r.clock.now()), BUFFER_LOW);
    expect(r.wakes).toHaveLength(1);

    r.clock.advance(60_000);
    r.scheduler.tick();
    expect(r.wakes).toHaveLength(2);
  });

  it("P1 保命决策不消耗普通态势额度", () => {
    const r = rig({
      p1DebounceMs: 0,
      p3DebounceMs: 0,
      p3MaxWaitMs: 1,
      situationCallsPerMinute: 1,
      situationBurst: 1,
    });
    r.scheduler.ingest(
      event(
        "perception.mob.hostileNear",
        {
          entity: {
            id: 1,
            kind: "zombie",
            category: "hostile",
            position: { x: 20, y: 64, z: 0 },
            distance: 20,
          },
        },
        r.clock.now(),
      ),
      WAKE_HIGH,
    );
    expect(r.wakes).toHaveLength(1);
    r.scheduler.noteDecisionStarted();
    r.scheduler.deliverPending();

    r.clock.advance(1);
    r.scheduler.ingest(event("perception.time.nightFalling", {}, r.clock.now()), BUFFER_LOW);
    expect(r.wakes).toHaveLength(2);
  });

  it("主技能在途时 P2/P3 只归并，技能结束后再唤醒", () => {
    const r = rig({ p3DebounceMs: 0, p3MaxWaitMs: 1 }, "gather.wood");
    r.scheduler.ingest(event("perception.time.nightFalling", {}, r.clock.now()), BUFFER_LOW);
    r.clock.advance(10_000);
    r.scheduler.tick();
    expect(r.wakes).toHaveLength(0);
    expect(r.scheduler.snapshot()).toHaveLength(1);

    r.setRunningSkill(null);
    r.scheduler.tick();
    expect(r.wakes).toHaveLength(1);
    expect(r.wakes[0]).toMatchObject({ kind: "situation", lane: "P3" });
  });

  it("主技能在途不阻挡 P1 安全唤醒", () => {
    const r = rig({ p1DebounceMs: 0 }, "gather.wood");
    r.scheduler.ingest(
      event(
        "perception.mob.hostileNear",
        {
          entity: {
            id: 1,
            kind: "zombie",
            category: "hostile",
            position: { x: 20, y: 64, z: 0 },
            distance: 20,
          },
        },
        r.clock.now(),
      ),
      WAKE_HIGH,
    );
    expect(r.wakes).toHaveLength(1);
    expect(r.wakes[0]).toMatchObject({ kind: "situation", lane: "P1" });
  });

  it("反射技能在途时 P1 继续归并，但不重复失效或唤醒主决策", () => {
    const r = rig();
    r.setRunningSkill("survive.surface", "reflex");
    r.scheduler.ingest(
      event(
        "perception.mob.hostileNear",
        {
          entity: {
            id: 1,
            kind: "drowned",
            category: "hostile",
            position: { x: 3, y: 60, z: 0 },
            distance: 3,
          },
        },
        r.clock.now(),
      ),
      WAKE_HIGH,
    );
    r.clock.advance(301);
    r.scheduler.tick();

    expect(r.invalidations).toEqual([]);
    expect(r.wakes).toEqual([]);
    expect(r.urgent).toEqual([]);
    expect(r.scheduler.snapshot()[0]).toMatchObject({ key: "threat:nearby", lane: "P1" });
  });

  it("态势容量超限时淘汰低优先级项并留下可诊断摘要", () => {
    const r = rig({ maxSituations: 2, p2DebounceMs: 1000, p3DebounceMs: 1000 });
    r.scheduler.ingest(event("perception.time.nightFalling", {}, r.clock.now()), BUFFER_LOW);
    r.scheduler.ingest(event("perception.hunger.low", { food: 5 }, r.clock.now()), BUFFER_LOW);
    r.scheduler.ingest(event("perception.inventory.full", {}, r.clock.now()), BUFFER_LOW);

    expect(r.scheduler.snapshot()).toHaveLength(2);
    expect(r.digest.peek().some((entry) => entry.eventType === "situation.overflow")).toBe(true);
  });
});
