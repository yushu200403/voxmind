/**
 * createStatsTracker 单元测试：bus 事件计数（死亡/成就/决策/技能/物品 top50）、
 * onTick 计时（playTime 仅 connected；距离欧氏累计与 >100 跳变忽略）、
 * kv 'stats.v1' 持久化与重启续算（since 保留首次；坏数据降级冷启动）、
 * save 脏检查与形状自检、即时上报钩子与 consumeEmitDirty 语义。
 * 纯内存：createEventBus + InMemory stores + ManualClock。
 */
import { describe, expect, it } from "vitest";
import type { SelfState, Vec3 } from "@voxmind/core";
import {
  ManualClock,
  createEventBus,
  createIdGenerator,
  noopLogger,
  seededRng,
} from "@voxmind/core";
import { createInMemoryPlayerStores, type PlayerStores } from "@voxmind/persistence";
import type { PlayerStats } from "@voxmind/protocol";
import { createStatsTracker, STATS_KV_KEY } from "../src/stats-tracker";

function makeSelf(pos: Vec3): SelfState {
  return {
    position: { ...pos },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    health: 20,
    food: 20,
    saturation: 5,
    air: 300,
    xpLevel: 0,
    onGround: true,
    inWater: false,
    inLava: false,
    effects: [],
    gameMode: "survival",
    isSleeping: false,
    dimension: "overworld",
  };
}

interface Ctx {
  clock: ManualClock;
  bus: ReturnType<typeof createEventBus>;
  stores: PlayerStores;
  tracker: ReturnType<typeof createStatsTracker>;
  immediate: PlayerStats[];
  setPos: (p: Vec3) => void;
}

function setup(opts?: { stores?: PlayerStores; startAt?: number }): Ctx {
  const clock = new ManualClock(opts?.startAt ?? 1_000);
  const bus = createEventBus({ clock, idGen: createIdGenerator(clock, seededRng(3)) });
  const stores = opts?.stores ?? createInMemoryPlayerStores();
  const immediate: PlayerStats[] = [];
  let pos: Vec3 = { x: 0, y: 64, z: 0 };
  const tracker = createStatsTracker({
    bus,
    stores,
    clock,
    logger: noopLogger,
    perception: { query: { self: () => makeSelf(pos) } },
    onImmediateChange: (s) => {
      immediate.push(s);
    },
  });
  return {
    clock,
    bus,
    stores,
    tracker,
    immediate,
    setPos: (p) => {
      pos = p;
    },
  };
}

describe("stats-tracker · 事件计数", () => {
  it("死亡：deaths++ 与 lastDeath{ts,message,position}，即时上报钩子触发", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.clock.advance(500);
    ctx.bus.publish("test", "perception.player.died", {
      message: "VoxMind 摔死了",
      deathPosition: { x: 1, y: 2, z: 3 },
    });
    const s = ctx.tracker.current();
    expect(s.deaths).toBe(1);
    expect(s.lastDeath).toEqual({
      ts: 1_500,
      message: "VoxMind 摔死了",
      position: { x: 1, y: 2, z: 3 },
    });
    expect(ctx.immediate).toHaveLength(1);
    expect(ctx.immediate[0]?.deaths).toBe(1);

    // 无 message/position 的死亡：可选字段省略
    ctx.bus.publish("test", "perception.player.died", {});
    expect(ctx.tracker.current().deaths).toBe(2);
    expect(ctx.tracker.current().lastDeath).toEqual({ ts: 1_500 });
  });

  it("成就：追加 {id=title,title,achievedAt}，同 title 去重且不重复即时上报", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    ctx.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    const s = ctx.tracker.current();
    expect(s.advancements).toEqual([{ id: "石器时代", title: "石器时代", achievedAt: 1_000 }]);
    expect(ctx.immediate).toHaveLength(1);
  });

  it("决策与技能计数：agent.decision.made / skill.completed / skill.failed", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.bus.publish("test", "agent.decision.made", { traceId: "t1", nextActionKind: "wait" });
    ctx.bus.publish("test", "agent.decision.made", { traceId: "t2", nextActionKind: "skill" });
    ctx.bus.publish("test", "skill.completed", { skill: "nav.goto", invocationId: "i1" });
    ctx.bus.publish("test", "skill.failed", {
      skill: "mine.block",
      invocationId: "i2",
      reason: { kind: "timeout" },
      recoverable: true,
    });
    const s = ctx.tracker.current();
    expect(s.decisions).toBe(2);
    expect(s.skillsSucceeded).toBe(1);
    expect(s.skillsFailed).toBe(1);
  });

  it("itemsGained：同名累加；超过 50 种按数量降序截断保留 top50", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.bus.publish("test", "perception.inventory.itemGained", {
      items: [
        { name: "oak_log", count: 3 },
        { name: "oak_log", count: 2 },
      ],
    });
    expect(ctx.tracker.current().itemsGained).toEqual({ oak_log: 5 });

    // 再灌 55 种大数量物品 → 只留数量最大的 50 种（oak_log=5 与最小的 bulk 被挤出）
    for (let i = 1; i <= 55; i++) {
      ctx.bus.publish("test", "perception.inventory.itemGained", {
        items: [{ name: `bulk_${i}`, count: 100 + i }],
      });
    }
    const gained = ctx.tracker.current().itemsGained;
    expect(Object.keys(gained)).toHaveLength(50);
    expect(gained["bulk_55"]).toBe(155);
    expect(gained["bulk_6"]).toBe(106);
    expect(gained["oak_log"]).toBeUndefined();
    expect(gained["bulk_1"]).toBeUndefined();
  });
});

describe("stats-tracker · onTick 计时", () => {
  it("playTimeMs 只在 connected 时累加 tick 间隔", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.clock.advance(5_000);
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().playTimeMs).toBe(5_000);

    ctx.clock.advance(3_000);
    ctx.tracker.onTick(false); // 离线：不累加
    expect(ctx.tracker.current().playTimeMs).toBe(5_000);

    ctx.clock.advance(2_000);
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().playTimeMs).toBe(7_000);
  });

  it("distanceTraveled 欧氏累计；单次 >100 格跳变忽略；死亡后重置锚点", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    ctx.tracker.onTick(true); // 锚定 (0,64,0)
    ctx.setPos({ x: 3, y: 64, z: 4 });
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().distanceTraveled).toBeCloseTo(5);

    ctx.setPos({ x: 300, y: 64, z: 4 }); // 传送级跳变：忽略但重新锚定
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().distanceTraveled).toBeCloseTo(5);

    ctx.setPos({ x: 303, y: 64, z: 8 });
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().distanceTraveled).toBeCloseTo(10);

    // 死亡清锚点：重生位置不产生距离
    ctx.bus.publish("test", "perception.player.died", {});
    ctx.setPos({ x: 400, y: 64, z: 8 });
    ctx.tracker.onTick(true);
    expect(ctx.tracker.current().distanceTraveled).toBeCloseTo(10);
  });
});

describe("stats-tracker · 持久化与脏检查", () => {
  it("kv 'stats.v1' 保存后重启续算：since 保留首次、计数延续、跨重启去重", async () => {
    const stores = createInMemoryPlayerStores();
    const a = setup({ stores, startAt: 1_000 });
    await a.tracker.start();
    a.bus.publish("test", "perception.player.died", {});
    a.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    await a.tracker.save();
    expect(await stores.kv.get(STATS_KV_KEY)).not.toBeNull();

    const b = setup({ stores, startAt: 50_000 });
    await b.tracker.start();
    const s = b.tracker.current();
    expect(s.since).toBe(1_000); // 首次起算时间保留
    expect(s.deaths).toBe(1);
    expect(s.advancements).toHaveLength(1);

    // 跨重启的同 title 成就仍去重
    b.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    expect(b.tracker.current().advancements).toHaveLength(1);
  });

  it("save 脏检查：无变化 no-op，不产生 kv 写", async () => {
    let kvWrites = 0;
    const stores = createInMemoryPlayerStores({
      faults: {
        beforeWrite: (op) => {
          if (op === "kv.set") kvWrites += 1;
        },
      },
    });
    const ctx = setup({ stores });
    await ctx.tracker.start();
    await ctx.tracker.save();
    expect(kvWrites).toBe(0); // 无变化不写

    ctx.bus.publish("test", "agent.decision.made", { traceId: "t", nextActionKind: "wait" });
    await ctx.tracker.save();
    expect(kvWrites).toBe(1);
    await ctx.tracker.save();
    expect(kvWrites).toBe(1); // 保存后脏标记清除
  });

  it("kv 坏数据：形状校验失败降级冷启动，不崩溃", async () => {
    const stores = createInMemoryPlayerStores();
    await stores.kv.set(STATS_KV_KEY, { garbage: true, deaths: "not-a-number" });
    const ctx = setup({ stores, startAt: 9_000 });
    await ctx.tracker.start();
    const s = ctx.tracker.current();
    expect(s.deaths).toBe(0);
    expect(s.since).toBe(9_000);
  });

  it("consumeEmitDirty：普通变化置脏一次取走；即时上报已消费不重复置脏", async () => {
    const ctx = setup();
    await ctx.tracker.start();
    expect(ctx.tracker.consumeEmitDirty()).toBe(false);

    ctx.bus.publish("test", "agent.decision.made", { traceId: "t", nextActionKind: "wait" });
    expect(ctx.tracker.consumeEmitDirty()).toBe(true);
    expect(ctx.tracker.consumeEmitDirty()).toBe(false);

    ctx.bus.publish("test", "perception.player.died", {}); // 即时钩子已上报
    expect(ctx.immediate).toHaveLength(1);
    expect(ctx.tracker.consumeEmitDirty()).toBe(false);
  });
});
