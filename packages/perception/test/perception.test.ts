/**
 * perception 验收测试：世界模型（信念/版本/地标/POI/重置）、聚合器（阈值/沿触发/进出半径/
 * 窗口合并/背压 summary）、查询（hasItems/pathProbe/排序）、快照（必含段/确定性/预算裁剪/stale 标注）。
 * 全部离线：createFakeAdapter + ManualClock + createEventBus 收集事件断言。
 */
import { describe, expect, it } from "vitest";
import type {
  BlockObs,
  EntityObs,
  NormalizedMcEvent,
  VoxEvent,
  WorldStateBatch,
} from "@voxmind/core";
import {
  ManualClock,
  createEventBus,
  createIdGenerator,
  noopLogger,
  seededRng,
} from "@voxmind/core";
import type { FakeWorldSetup, IWorldSource } from "@voxmind/mc-adapter";
import { createFakeAdapter } from "@voxmind/mc-adapter";
import type { PerceptionHandle, PerceptionTuning } from "../src/index";
import { createPerception, estimateTokens } from "../src/index";

// ── 测试装配 ──────────────────────────────────────────

interface Ctx {
  clock: ManualClock;
  ctl: ReturnType<typeof createFakeAdapter>["ctl"];
  adapter: ReturnType<typeof createFakeAdapter>["adapter"];
  perception: PerceptionHandle;
  events: VoxEvent[];
  /** 注入 FakeAdapter 不覆盖的归一化事件（itemPickup/respawn/connected…）。 */
  emitEvent: (e: NormalizedMcEvent) => void;
  /** 注入手工状态批（测试维度切换等 FakeAdapter 难以编排的场景）。 */
  emitBatch: (partial: Omit<WorldStateBatch, "seq" | "ts">) => void;
  /** 推进注入时钟并驱动 FakeAdapter 发一个状态批。 */
  step: (ms?: number) => void;
  ofType: (type: string) => VoxEvent[];
}

function setup(world?: FakeWorldSetup, opts?: { owners?: string[]; tuning?: PerceptionTuning }): Ctx {
  const clock = new ManualClock(0);
  const { adapter, ctl } = createFakeAdapter(world);

  const eventCbs = new Set<(e: NormalizedMcEvent) => void>();
  const stateCbs = new Set<(b: WorldStateBatch) => void>();
  const source: IWorldSource = {
    onState: (cb) => {
      stateCbs.add(cb);
      const un = adapter.world.onState(cb);
      return () => {
        stateCbs.delete(cb);
        un();
      };
    },
    onEvent: (cb) => {
      eventCbs.add(cb);
      const un = adapter.world.onEvent(cb);
      return () => {
        eventCbs.delete(cb);
        un();
      };
    },
    view: () => adapter.world.view(),
  };

  const events: VoxEvent[] = [];
  const bus = createEventBus({ clock, idGen: createIdGenerator(clock, seededRng(7)) });
  bus.subscribePrefix("perception.", (e) => {
    events.push(e);
  });

  const perception = createPerception({
    source,
    bus,
    clock,
    logger: noopLogger,
    owners: opts?.owners ?? ["Owner"],
    ...(opts?.tuning !== undefined ? { tuning: opts.tuning } : {}),
  });
  perception.start();

  let manualSeq = 100_000;
  return {
    clock,
    ctl,
    adapter,
    perception,
    events,
    emitEvent: (e) => {
      for (const cb of [...eventCbs]) cb(e);
    },
    emitBatch: (partial) => {
      manualSeq += 1;
      const b: WorldStateBatch = { seq: manualSeq, ts: clock.now(), ...partial };
      for (const cb of [...stateCbs]) cb(b);
    },
    step: (ms = 100) => {
      clock.advance(ms);
      ctl.tick(ms);
    },
    ofType: (type) => events.filter((e) => e.type === type),
  };
}

const zombie = (id: number, x: number, extra?: Partial<EntityObs>): EntityObs => ({
  id,
  kind: "zombie",
  category: "hostile",
  position: { x, y: 64, z: 0 },
  distance: 0, // FakeAdapter 状态批会按实际位置重算
  ...extra,
});

const cow = (id: number, x: number): EntityObs => ({
  id,
  kind: "cow",
  category: "passive",
  position: { x, y: 64, z: 0 },
  distance: 0,
});

const block = (name: string, x: number, y: number, z: number): BlockObs => ({
  name,
  position: { x, y, z },
});

// ── 世界模型 ──────────────────────────────────────────

describe("世界模型：信念与版本", () => {
  it("状态批写入 self/inventory/env 信念（live + 默认 staleAfterMs）并递增版本、触发 onWorldChanged", () => {
    const { perception, step, clock } = setup();
    const wm = perception.worldModel;
    const versions: number[] = [];
    perception.onWorldChanged((v) => versions.push(v));

    expect(wm.version()).toBe(0);
    expect(wm.self()).toBeNull();

    step(50);
    expect(wm.version()).toBe(1);
    const self = wm.self();
    expect(self?.source).toBe("live");
    expect(self?.observedAt).toBe(clock.now());
    expect(self?.staleAfterMs).toBe(2_000);
    expect(wm.inventory()?.staleAfterMs).toBe(5_000);
    expect(wm.env()?.staleAfterMs).toBe(10_000);
    expect(versions).toEqual([1]);

    step(50);
    expect(wm.version()).toBe(2);
    expect(versions).toEqual([1, 2]);
  });

  it("实体每批全量替换", () => {
    const { perception, ctl, step } = setup();
    ctl.spawnEntity(cow(1, 3));
    step();
    expect(perception.worldModel.entities().map((e) => e.id)).toEqual([1]);

    ctl.despawnEntity(1);
    ctl.spawnEntity(cow(2, 5));
    step();
    expect(perception.worldModel.entities().map((e) => e.id)).toEqual([2]);
  });

  it("registerLandmark 同 kind 相近坐标（≤4 格）合并更新，远处追加；landmark(kind) 取最近登记", () => {
    const { perception } = setup();
    const wm = perception.worldModel;
    perception.registerLandmark({
      kind: "chest", position: { x: 0, y: 64, z: 0 }, dimension: "overworld", observedAt: 10,
    });
    perception.registerLandmark({
      kind: "chest", position: { x: 2, y: 64, z: 0 }, dimension: "overworld", label: "主箱", observedAt: 20,
    });
    expect(wm.landmarks()).toHaveLength(1);
    expect(wm.landmark("chest")?.label).toBe("主箱");
    expect(wm.landmark("chest")?.position).toEqual({ x: 2, y: 64, z: 0 });

    perception.registerLandmark({
      kind: "chest", position: { x: 30, y: 64, z: 0 }, dimension: "overworld", label: "远箱", observedAt: 30,
    });
    expect(wm.landmarks()).toHaveLength(2);
    expect(wm.landmark("chest")?.label).toBe("远箱");
    // 不同 kind 不合并
    perception.registerLandmark({
      kind: "bed", position: { x: 1, y: 64, z: 0 }, dimension: "overworld", observedAt: 40,
    });
    expect(wm.landmarks()).toHaveLength(3);
    expect(wm.landmark("spawn")).toBeNull();
  });

  it("POI 按内置兴趣名单查询、按距离排序；每 8 版才重查一次", () => {
    const { perception, ctl, step } = setup({
      blocks: [block("iron_ore", 3, 64, 0), block("oak_log", 6, 64, 0), block("dirt", 1, 64, 0)],
    });
    const wm = perception.worldModel;
    step(); // v1
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["iron_ore", "oak_log"]); // dirt 不在名单

    ctl.addBlock(block("diamond_ore", 2, 64, 0));
    step(); // v2：距上次重查仅 1 版，不重查
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["iron_ore", "oak_log"]);

    for (let i = 0; i < 7; i++) step(); // v9：≥8 版，重查
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["diamond_ore", "iron_ore", "oak_log"]);
    // filterNames 过滤
    expect(wm.pointsOfInterest(["iron_ore"]).map((b) => b.name)).toEqual(["iron_ore"]);
  });

  it("POI 命中后经 blockAt 复核：被挖掉的兴趣点即时剔除（无需等重查）", () => {
    const { perception, ctl, step } = setup({
      blocks: [block("iron_ore", 3, 64, 0), block("oak_log", 6, 64, 0)],
    });
    const wm = perception.worldModel;
    step();
    expect(wm.pointsOfInterest()).toHaveLength(2);
    ctl.removeBlock({ x: 3, y: 64, z: 0 });
    step();
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["oak_log"]);
  });

  it("env.dimension 变化重置实体与 POI 缓存（地标保留）", () => {
    const { perception, ctl, step, emitBatch } = setup({
      blocks: [block("iron_ore", 3, 64, 0)],
    });
    const wm = perception.worldModel;
    ctl.spawnEntity(cow(1, 3));
    step();
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["iron_ore"]); // POI 缓存于 v1
    expect(wm.entities()).toHaveLength(1);
    perception.registerLandmark({
      kind: "bed", position: { x: 0, y: 64, z: 0 }, dimension: "overworld", observedAt: 0,
    });

    // 世界内容变化（未到 8 版重查阈值，缓存本应看不到 diamond）
    ctl.removeBlock({ x: 3, y: 64, z: 0 });
    ctl.addBlock(block("diamond_ore", 2, 64, 0));
    // 手工批：仅 env（维度变化），不带实体
    emitBatch({
      env: { timeOfDay: 1000, phase: "day", weather: "clear", dimension: "the_nether" },
    });

    expect(wm.entities()).toEqual([]); // 实体清空
    // POI 缓存已失效 → 立即重查得到新世界内容（若未重置只会剩空/旧缓存）
    expect(wm.pointsOfInterest().map((b) => b.name)).toEqual(["diamond_ore"]);
    expect(wm.landmark("bed")).not.toBeNull(); // 地标保留
  });

  it("death 事件重置实体（地标保留）并发 player.died（带 deathPosition）", () => {
    const { perception, ctl, step, ofType } = setup();
    ctl.spawnEntity(cow(1, 3));
    step();
    perception.registerLandmark({
      kind: "bed", position: { x: 0, y: 64, z: 0 }, dimension: "overworld", observedAt: 0,
    });
    expect(perception.worldModel.entities()).toHaveLength(1);

    ctl.damageSelf(20); // 扣到 0 → 立即分发 death 事件
    expect(perception.worldModel.entities()).toEqual([]);
    expect(perception.worldModel.landmark("bed")).not.toBeNull();
    const died = ofType("perception.player.died");
    expect(died).toHaveLength(1);
    expect(died[0]?.payload).toMatchObject({ deathPosition: { x: 0, y: 64, z: 0 } });
  });

  it("disconnected → connectionStale=true 并发 connection.lost；connected → 恢复", () => {
    const { perception, ctl, step, emitEvent, ofType } = setup();
    step();
    expect(perception.worldModel.connectionStale()).toBe(false);

    ctl.forceDisconnect("网络断开");
    expect(perception.worldModel.connectionStale()).toBe(true);
    const lost = ofType("perception.connection.lost");
    expect(lost).toHaveLength(1);
    expect(lost[0]?.payload).toEqual({ reason: "网络断开" });

    emitEvent({ kind: "connected", ts: 0 });
    expect(perception.worldModel.connectionStale()).toBe(false);
    expect(ofType("perception.connection.restored")).toHaveLength(1);
  });

  it("kicked → connectionStale=true 并发 connection.lost(reason)", () => {
    const { perception, ctl, step, ofType } = setup();
    step();
    ctl.forceKick("被服务器踢出");
    expect(perception.worldModel.connectionStale()).toBe(true);
    const lost = ofType("perception.connection.lost");
    expect(lost).toHaveLength(1);
    expect(lost[0]?.payload).toEqual({ reason: "被服务器踢出" });
  });
});

// ── 聚合器 ────────────────────────────────────────────

describe("聚合器：阈值与状态沿", () => {
  it("health 降幅≥阈值(2)发 health.drop{from,to}；小降幅不发", () => {
    const { ctl, step, ofType } = setup();
    step(); // 基线 20
    ctl.damageSelf(1);
    step(); // 19：降 1 < 2
    expect(ofType("perception.health.drop")).toHaveLength(0);

    ctl.damageSelf(3);
    step(); // 16：降 3 ≥ 2
    const drops = ofType("perception.health.drop");
    expect(drops).toHaveLength(1);
    expect(drops[0]?.payload).toEqual({ from: 19, to: 16 });
  });

  it("criticalDrop 沿触发：低于阈值(6)只发一次，回升后再跌可再发", () => {
    const { ctl, step, ofType } = setup();
    step();
    ctl.damageSelf(15);
    step(); // 5 ≤ 6 → 发
    ctl.damageSelf(1);
    step(); // 4：持续低位不重复
    expect(ofType("perception.health.criticalDrop")).toHaveLength(1);
    expect(ofType("perception.health.criticalDrop")[0]?.payload).toEqual({ health: 5 });

    ctl.setSelf({ health: 12 });
    step(); // 回升重新武装
    ctl.damageSelf(8);
    step(); // 4 → 再发
    expect(ofType("perception.health.criticalDrop")).toHaveLength(2);
  });

  it("hunger.low 沿触发：≤6 只发一次，回升后可再发", () => {
    const { ctl, step, ofType } = setup();
    step();
    ctl.setSelf({ food: 5 });
    step();
    step();
    expect(ofType("perception.hunger.low")).toHaveLength(1);
    expect(ofType("perception.hunger.low")[0]?.payload).toEqual({ food: 5 });

    ctl.setSelf({ food: 12 });
    step();
    ctl.setSelf({ food: 6 });
    step(); // 边界值 ≤6
    expect(ofType("perception.hunger.low")).toHaveLength(2);
  });

  it("danger.drowning：默认 air<180 沿触发一次，回升后可再发", () => {
    const { ctl, step, ofType } = setup();
    step();
    ctl.setSelf({ air: 179, inWater: true });
    step();
    step();
    expect(ofType("perception.danger.drowning")).toHaveLength(1);
    expect(ofType("perception.danger.drowning")[0]?.payload).toEqual({ air: 179 });

    ctl.setSelf({ air: 300 });
    step();
    ctl.setSelf({ air: 10 });
    step();
    expect(ofType("perception.danger.drowning")).toHaveLength(2);
  });

  it("danger.drowning：自定义阈值以上不触发，以下触发", () => {
    const { ctl, step, ofType } = setup(undefined, { tuning: { drowningAirThreshold: 120 } });
    step();
    ctl.setSelf({ air: 150, inWater: true });
    step();
    expect(ofType("perception.danger.drowning")).toHaveLength(0);
    ctl.setSelf({ air: 119, inWater: false });
    step();
    expect(ofType("perception.danger.drowning")).toHaveLength(0);
    ctl.setSelf({ inWater: true });
    step();
    expect(ofType("perception.danger.drowning")).toHaveLength(1);
  });

  it("danger.lava 沿触发（带位置），离开岩浆后可再发", () => {
    const { ctl, step, ofType } = setup();
    step();
    ctl.setSelf({ inLava: true });
    step();
    step();
    expect(ofType("perception.danger.lava")).toHaveLength(1);
    expect(ofType("perception.danger.lava")[0]?.payload).toEqual({ position: { x: 0, y: 64, z: 0 } });

    ctl.setSelf({ inLava: false });
    step();
    ctl.setSelf({ inLava: true });
    step();
    expect(ofType("perception.danger.lava")).toHaveLength(2);
  });

  it("游戏模式只在真实变化时发布带前后值的语义事件", () => {
    const { ctl, step, ofType } = setup();
    step();
    expect(ofType("perception.self.gameMode.changed")).toHaveLength(0);

    ctl.setSelf({ gameMode: "adventure" });
    step();
    step();
    expect(ofType("perception.self.gameMode.changed")).toHaveLength(1);
    expect(ofType("perception.self.gameMode.changed")[0]?.payload).toEqual({
      from: "survival",
      to: "adventure",
    });

    ctl.setSelf({ gameMode: "spectator" });
    step();
    expect(ofType("perception.self.gameMode.changed")).toHaveLength(2);
    expect(ofType("perception.self.gameMode.changed")[1]?.payload).toEqual({
      from: "adventure",
      to: "spectator",
    });
  });

  it("入夜沿触发一次（持续夜晚不重复）；黎明发 dawn；再次入夜可再发", () => {
    const { ctl, step, ofType } = setup();
    step(); // 基线 day
    ctl.setEnv({ phase: "night" });
    step();
    step();
    step();
    expect(ofType("perception.time.nightFalling")).toHaveLength(1);

    ctl.setEnv({ phase: "dawn" });
    step();
    expect(ofType("perception.time.dawn")).toHaveLength(1);

    ctl.setEnv({ phase: "day" });
    step();
    ctl.setEnv({ phase: "night" });
    step();
    expect(ofType("perception.time.nightFalling")).toHaveLength(2);
  });

  it("inventory.full 沿触发：freeSlots==0 只发一次，腾出空位后可再发", () => {
    const { ctl, step, ofType } = setup();
    const items36 = Array.from({ length: 36 }, (_, i) => ({ name: `item_${i}`, count: 1 }));
    step();
    ctl.setInventory(items36);
    step();
    step();
    expect(ofType("perception.inventory.full")).toHaveLength(1);

    ctl.setInventory(items36.slice(0, 35));
    step();
    ctl.setInventory(items36);
    step();
    expect(ofType("perception.inventory.full")).toHaveLength(2);
  });
});

describe("聚合器：敌对进出半径", () => {
  it.each([
    [{ hostileUrgentRadius: 20 }, "hostileUrgentRadius 必须小于 hostileDangerRadius"],
    [{ hostileDangerRadius: 33 }, "hostileDangerRadius 必须小于等于 hostileNearRadius"],
    [{ hostileLeaveRadius: 32 }, "hostileNearRadius 必须小于 hostileLeaveRadius"],
    [
      { hostileUrgentRadius: 18, hostileDistanceHysteresis: 2 },
      "hostileUrgentRadius + hostileDistanceHysteresis 必须小于 hostileDangerRadius",
    ],
    [
      {
        hostileNearRadius: 22,
        hostileDangerRadius: 20,
        hostileLeaveRadius: 23,
        hostileDistanceHysteresis: 3,
      },
      "hostileDangerRadius + hostileDistanceHysteresis 必须小于 hostileLeaveRadius",
    ],
  ] satisfies [PerceptionTuning, string][])("直接构造时拒绝非法敌对半径组合：%j", (tuning, message) => {
    expect(() => setup(undefined, { tuning })).toThrow(message);
  });

  it("敌对进入 32 格观测半径只播报一次，距离等级不变时不重复", () => {
    const { ctl, step, ofType } = setup();
    ctl.spawnEntity(zombie(1, 10));
    step();
    step();
    step();
    const near = ofType("perception.mob.hostileNear");
    expect(near).toHaveLength(1);
    expect((near[0]?.payload as { entity: EntityObs }).entity.kind).toBe("zombie");
  });

  it("跨越 12/20 格危险等级时更新，超过 40 格才解除并允许重新进入", () => {
    const { ctl, step, ofType } = setup();
    ctl.spawnEntity(zombie(1, 28));
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(1);

    ctl.spawnEntity(zombie(1, 18)); // 从观测升级到危险
    step();
    expect(ofType("perception.mob.leftArea")).toHaveLength(0);
    expect(ofType("perception.mob.hostileNear")).toHaveLength(2);

    ctl.spawnEntity(zombie(1, 10)); // 从危险升级到紧急，升级不受降级滞回阻挡
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(3);

    ctl.spawnEntity(zombie(1, 14)); // 仍在 12+3 格紧急滞回区，不降级
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(3);

    ctl.spawnEntity(zombie(1, 18)); // 退出紧急滞回区，降到危险
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(4);

    ctl.spawnEntity(zombie(1, 21)); // 仍在 20+3 格危险滞回区，不重复更新
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(4);

    ctl.spawnEntity(zombie(1, 24)); // 退出危险滞回区，发布缓和更新
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(5);

    ctl.spawnEntity(zombie(1, 39)); // 仍在解除半径内
    step();
    expect(ofType("perception.mob.leftArea")).toHaveLength(0);

    ctl.spawnEntity(zombie(1, 41)); // >40：解除
    step();
    const left = ofType("perception.mob.leftArea");
    expect(left).toHaveLength(1);
    expect(left[0]?.payload).toEqual({ entityId: 1, kind: "zombie" });

    ctl.spawnEntity(zombie(1, 10)); // 重新进入 → 再次播报
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(6);
  });

  it("实体消失（despawn）发 leftArea", () => {
    const { ctl, step, ofType } = setup();
    ctl.spawnEntity(zombie(1, 10));
    step();
    ctl.despawnEntity(1);
    step();
    const left = ofType("perception.mob.leftArea");
    expect(left).toHaveLength(1);
    expect(left[0]?.payload).toEqual({ entityId: 1, kind: "zombie" });
  });

  it("远处敌对（>32 格）不播报；被动生物不播报", () => {
    const { ctl, step, ofType } = setup();
    ctl.spawnEntity(zombie(1, 33));
    ctl.spawnEntity(cow(2, 3));
    step();
    expect(ofType("perception.mob.hostileNear")).toHaveLength(0);
  });
});

describe("聚合器：事件映射与合并", () => {
  it("chat → perception.chat.message，isOwner 大小写不敏感", () => {
    const { ctl, ofType } = setup(undefined, { owners: ["ExampleOwner"] });
    ctl.incomingChat("exampleowner", "回家");
    ctl.incomingChat("Steve", "hello");
    const msgs = ofType("perception.chat.message");
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.payload).toEqual({ username: "exampleowner", text: "回家", isOwner: true });
    expect(msgs[1]?.payload).toEqual({ username: "Steve", text: "hello", isOwner: false });
  });

  it("respawn → player.respawned", () => {
    const { emitEvent, ofType } = setup();
    emitEvent({ kind: "respawn", ts: 0 });
    expect(ofType("perception.player.respawned")).toHaveLength(1);
  });

  it("itemPickup 在 500ms 窗口内合并为一条 itemGained（同名合并计数）", () => {
    const { clock, emitEvent, step, ofType } = setup();
    emitEvent({ kind: "itemPickup", item: { name: "oak_log", count: 1 }, ts: 0 });
    clock.advance(100);
    emitEvent({ kind: "itemPickup", item: { name: "oak_log", count: 2 }, ts: 100 });
    emitEvent({ kind: "itemPickup", item: { name: "stone", count: 1 }, ts: 100 });
    expect(ofType("perception.inventory.itemGained")).toHaveLength(0); // 窗口未到不发

    step(400); // now=500 ≥ 窗口起点+500 → 冲刷
    const gained = ofType("perception.inventory.itemGained");
    expect(gained).toHaveLength(1);
    expect(gained[0]?.payload).toEqual({
      items: [
        { name: "oak_log", count: 3 },
        { name: "stone", count: 1 },
      ],
    });
  });

  it("背压：单秒事件超限的部分按类型合并为 perception.summary，下一秒窗口开头发出", () => {
    const { ctl, step, ofType } = setup(undefined, { tuning: { maxEventsPerSec: 3 } });
    for (let i = 1; i <= 6; i++) ctl.spawnEntity(zombie(i, 4 + i));
    step(100); // 同一批 6 个 hostileNear：前 3 逐条发，后 3 被抑制
    expect(ofType("perception.mob.hostileNear")).toHaveLength(3);
    expect(ofType("perception.summary")).toHaveLength(0);

    step(1_000); // 跨入下一秒窗口 → summary 发出
    const summaries = ofType("perception.summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.payload).toEqual({ text: "敌对态势(zombie)×3", count: 3 });
    // 后续窗口不重复
    step(1_000);
    expect(ofType("perception.summary")).toHaveLength(1);
  });
});

// ── 查询 ──────────────────────────────────────────────

describe("感知查询", () => {
  it("nearestBlock/blocksInRadius 走 view.findBlocks 并按距离排序", () => {
    const { perception, step } = setup({
      blocks: [block("stone", 10, 64, 0), block("stone", 3, 64, 0), block("stone", 40, 64, 0)],
    });
    step();
    const q = perception.query;
    expect(q.nearestBlock({ names: ["stone"] })?.position).toEqual({ x: 3, y: 64, z: 0 });
    expect(q.nearestBlock({ names: ["diamond_ore"] })).toBeNull();
    const inR = q.blocksInRadius({ names: ["stone"] }, 20);
    expect(inR.map((b) => b.position.x)).toEqual([3, 10]); // 40 超出半径
  });

  it("hostilesNear/nearestEntity 走世界模型并支持过滤", () => {
    const { perception, ctl, step } = setup();
    ctl.spawnEntity(zombie(1, 5));
    ctl.spawnEntity({ ...zombie(2, 12), kind: "skeleton" });
    ctl.spawnEntity(cow(3, 2));
    step();
    const q = perception.query;
    expect(q.hostilesNear(10).map((e) => e.id)).toEqual([1]);
    expect(q.hostilesNear(16).map((e) => e.id)).toEqual([1, 2]);
    expect(q.nearestEntity({ category: "hostile" })?.id).toBe(1);
    expect(q.nearestEntity({ kinds: ["skeleton"] })?.id).toBe(2);
    expect(q.nearestEntity({ category: "hostile", maxDist: 3 })).toBeNull();
  });

  it("hasItems 对背包信念聚合计数并给出缺料明细", () => {
    const { perception, ctl, step } = setup();
    ctl.setInventory([
      { name: "oak_log", count: 2 },
      { name: "oak_log", count: 1 }, // 多堆聚合
      { name: "stone", count: 2 },
    ]);
    step();
    const r = perception.query.hasItems([
      { name: "oak_log", count: 2 },
      { name: "stone", count: 5 },
      { name: "iron_ingot", count: 1 },
    ]);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([
      { name: "stone", count: 3 },
      { name: "iron_ingot", count: 1 },
    ]);

    const r2 = perception.query.hasItems([{ name: "oak_log", count: 3 }]);
    expect(r2).toEqual({ ok: true, missing: [] });
  });

  it("pathProbe 透传 view（近处 reachable / 远处 unknown）", async () => {
    const { perception, step } = setup();
    step();
    await expect(perception.query.pathProbe({ x: 5, y: 64, z: 5 }, 50)).resolves.toBe("reachable");
    await expect(perception.query.pathProbe({ x: 500, y: 64, z: 500 }, 50)).resolves.toBe("unknown");
  });

  it("spatialContext 返回局部立足、出口与危险，半径由 Adapter 有界裁剪", () => {
    const { perception, step } = setup({
      blocks: [
        block("stone", 0, 63, 0),
        block("stone", 0, 63, -1),
        block("stone", 1, 63, 0),
        block("stone", -1, 63, 0),
        block("stone", 0, 63, 1),
        block("fire", 0, 64, 1),
      ],
    });
    step();
    const spatial = perception.query.spatialContext(99);
    expect(spatial).not.toBeNull();
    expect(spatial?.radius).toBe(4);
    expect(spatial?.supportBlock?.name).toBe("stone");
    expect(spatial?.exits.find((exit) => exit.direction === "north")?.safe).toBe("yes");
    expect(spatial?.exits.find((exit) => exit.direction === "south")).toMatchObject({
      safe: "no",
      hazard: { kind: "fire" },
    });
  });

  it("inspectTarget 可按实体 ID 解析实时位置，并诚实报告实体消失", () => {
    const { perception, ctl, step } = setup();
    ctl.spawnEntity(cow(77, 2));
    step();
    expect(perception.query.inspectTarget({ kind: "entity", entityId: 77 })).toMatchObject({
      kind: "entity",
      targetExists: "yes",
      withinReach: "yes",
      lineOfSight: "clear",
      interactableNow: "yes",
    });
    ctl.despawnEntity(77);
    step();
    expect(perception.query.inspectTarget({ kind: "entity", entityId: 77 })).toBeNull();
  });
});

// ── 快照投影 ──────────────────────────────────────────

function richSetup(): Ctx {
  const ctx = setup({
    blocks: [
      block("iron_ore", 6, 64, 0),
      block("crafting_table", 2, 64, 0),
      block("stone", 0, 63, 0),
      block("stone", 0, 63, -1),
      block("stone", 1, 63, 0),
      block("stone", -1, 63, 0),
      block("stone", 0, 63, 1),
    ],
    self: { saturation: 7.5, effects: [{ name: "speed", amplifier: 0, durationTicks: 200 }] },
    env: { biome: "plains", lightLevel: 15 },
    inventory: [
      { name: "cobblestone", count: 23 },
      { name: "wooden_pickaxe", count: 1, durabilityLeft: 0.6 },
    ],
  });
  ctx.ctl.spawnEntity(zombie(1, 10, { health: 20, aimingAtMe: true }));
  ctx.step();
  ctx.perception.registerLandmark({
    kind: "bed", position: { x: 0, y: 64, z: 2 }, dimension: "overworld", observedAt: 0,
  });
  return ctx;
}

describe("快照投影", () => {
  it("只为生存、战斗和导航快照采样空间", () => {
    const { adapter, perception, step } = setup();
    const view = adapter.world.view();
    const original = view.spatialContext;
    let calls = 0;
    view.spatialContext = (radius) => {
      calls += 1;
      return original(radius);
    };
    step();

    for (const profile of ["chat", "crafting", "gatekeeper-brief"] as const) {
      const snap = perception.query.snapshot(profile);
      expect(snap.data).not.toHaveProperty("spatialContext");
    }
    expect(calls).toBe(0);

    expect(perception.query.snapshot("navigation").data).toHaveProperty("spatialContext");
    expect(calls).toBe(1);
  });

  it("survival-decision 必含 自身/时间/威胁/附近资源/背包摘要/地标", () => {
    const { perception } = richSetup();
    const snap = perception.query.snapshot("survival-decision");
    expect(snap.profile).toBe("survival-decision");
    expect(snap.worldVersion).toBe(perception.worldModel.version());
    for (const seg of ["自身:", "空间:", "时间:", "威胁:", "资源:", "背包:", "地标:"]) {
      expect(snap.text).toContain(seg);
    }
    expect(snap.text).toContain("zombie");
    expect(snap.text).toContain("iron_ore");
    expect(snap.text).toContain("cobblestone×23");
    expect(snap.text).toContain("bed");
    expect(snap.text).toContain("饱和7.5");
    expect(snap.text).toContain("效果[speed:1]");
    expect(snap.text).toContain("生态plains");
    expect(snap.text).toContain("亮度15");
    expect(snap.text).toContain("盔甲[无]");
    expect(snap.data["self"]).toMatchObject({ saturation: 7.5, gameMode: "survival" });
    expect(snap.data["env"]).toMatchObject({ biome: "plains", lightLevel: 15 });
    expect(snap.data["spatialContext"]).toMatchObject({
      stance: "grounded",
      bodyClearance: "yes",
      supportBlock: { name: "stone" },
    });
    expect(snap.data["threats"]).toEqual([
      { id: 1, kind: "zombie", distance: 10, position: { x: 10, y: 64, z: 0 } },
    ]);
  });

  it("确定性：同一世界状态两次快照文本完全相同（版本推进不影响）", () => {
    const { perception, ctl } = richSetup();
    const snap1 = perception.query.snapshot("survival-decision");
    ctl.tick(0); // 重发同内容状态批：version+1，内容不变
    const snap2 = perception.query.snapshot("survival-decision");
    expect(snap2.worldVersion).toBe(snap1.worldVersion + 1);
    expect(snap2.text).toBe(snap1.text);
  });

  it("tokenBudget 超预算按优先级丢段：细节/环境/地标先丢，威胁保留", () => {
    const { perception } = richSetup();
    const full = perception.query.snapshot("survival-decision", 500);
    expect(full.data["droppedSections"]).toEqual([]); // 预算充足不丢

    const tight = perception.query.snapshot("survival-decision", 15);
    expect(tight.text).toContain("威胁:"); // 最高优先级保留
    expect(tight.text).not.toContain("时间:");
    expect(tight.text).not.toContain("地标:");
    const dropped = tight.data["droppedSections"] as string[];
    expect(dropped[0]).toBe("time"); // 丢弃顺序：环境先于地标/背包/资源/自身
    expect(dropped).toContain("landmarks");
    expect(estimateTokens(tight.text)).toBeLessThanOrEqual(15);
  });

  it("stale 信念标注：self 超过 2s 未刷新时带「(可能已过期)」，env 未过期不标注", () => {
    const { perception, clock, step } = setup();
    step();
    clock.advance(3_000); // self(2s) 过期；env(10s)/inventory(5s) 未过期
    const snap = perception.query.snapshot("survival-decision");
    const lines = snap.text.split("\n");
    const selfLine = lines.find((l) => l.startsWith("自身:")) ?? "";
    const timeLine = lines.find((l) => l.startsWith("时间:")) ?? "";
    expect(selfLine).toContain("(可能已过期)");
    expect(timeLine).not.toBe("");
    expect(timeLine).not.toContain("(可能已过期)");
    expect((snap.data["self"] as { stale: boolean }).stale).toBe(true);
  });

  it("六档 profile 各有侧重且都能产出", () => {
    const { perception } = richSetup();
    const q = perception.query;

    const combat = q.snapshot("combat");
    expect(combat.text).toContain("瞄准是"); // 威胁细节
    expect(combat.text).toContain("HP20");

    const nav = q.snapshot("navigation");
    expect(nav.text).toContain("地标:");
    expect(nav.text).toContain("位置");

    const craft = q.snapshot("crafting");
    expect(craft.text).toContain("工作站:");
    expect(craft.text).toContain("crafting_table");
    expect(craft.text).toContain("耐久"); // 背包细节档

    const brief = q.snapshot("gatekeeper-brief");
    expect(brief.text).not.toContain("\n"); // 极简单行
    expect(brief.text).toContain("威胁1");

    const chat = q.snapshot("chat");
    expect(chat.text).toContain("玩家:");
    expect(chat.text).not.toContain("位置"); // 不含冗余空间数据

    for (const s of [combat, nav, craft, brief, chat]) {
      expect(s.text.length).toBeGreaterThan(0);
      expect(s.worldVersion).toBe(perception.worldModel.version());
    }
  });

  it("断线后快照带连接提示段", () => {
    const { perception, ctl, step } = setup();
    step();
    ctl.forceDisconnect("超时");
    const snap = perception.query.snapshot("survival-decision");
    expect(snap.text).toContain("连接: 已断开");
    expect(snap.data["connectionStale"]).toBe(true);
  });

  it("stop 后不再消费状态批；重复 start/stop 幂等", () => {
    const { perception, step } = setup();
    step();
    const v = perception.worldModel.version();
    perception.stop();
    perception.stop(); // 幂等
    step();
    expect(perception.worldModel.version()).toBe(v);
    perception.start();
    step();
    expect(perception.worldModel.version()).toBe(v + 1);
  });
});
