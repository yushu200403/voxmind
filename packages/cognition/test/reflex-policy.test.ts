import { describe, expect, it } from "vitest";
import type { EntityObs } from "@voxmind/core";
import type { ReflexPolicy } from "@voxmind/cognition";
import { createRig, flush } from "./helpers";

const ENGAGE_POLICY: ReflexPolicy = {
  combat: {
    stance: "selective",
    minHealth: 14,
    maxHostiles: 2,
    engageKinds: ["zombie", "spider"],
    avoidKinds: ["skeleton"],
  },
  underwater: { honorWaterBreathing: true, minRemainingTicks: 200 },
  rationale: "装备和生命充足时只迎战少量普通近战敌人",
};

const zombie = (distance = 6): EntityObs => ({
  id: 1,
  kind: "zombie",
  category: "hostile",
  position: { x: distance, y: 64, z: 0 },
  distance,
});

async function generatePolicy(rig: ReturnType<typeof createRig>): Promise<void> {
  rig.cognition.start();
  rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
  await flush(10);
}

describe("低频反射策略 Agent", () => {
  it("水肺效果余量充足时抑制普通上浮反射", async () => {
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      self: {
        inWater: true,
        air: 120,
        effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 600 }],
      },
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.danger.drowning", { air: 120 });
    await flush();

    expect(rig.fpReflex.calls).toHaveLength(1);
    expect(rig.engine.invocations).not.toContainEqual(
      expect.objectContaining({ name: "survive.surface" }),
    );
    await rig.cognition.stop();
  });

  it("氧气到达硬紧急线时，即使有水肺策略也必须上浮", async () => {
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      self: {
        inWater: true,
        air: 40,
        effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 600 }],
      },
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.danger.drowning", { air: 40 });
    await flush();

    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.surface", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("低氧沿被水肺策略抑制后，药效余量不足时重新武装上浮", async () => {
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      self: {
        inWater: true,
        air: 120,
        effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 600 }],
      },
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.danger.drowning", { air: 120 });
    await flush();
    expect(rig.engine.invocations).not.toContainEqual(
      expect.objectContaining({ name: "survive.surface" }),
    );

    rig.perception.setSelf({
      effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 100 }],
    });
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();

    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.surface", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("其他反射在途时保留水肺补偿需求，终态后再上浮", async () => {
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      self: {
        inWater: true,
        air: 120,
        effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 600 }],
      },
    });
    await generatePolicy(rig);
    rig.bus.publish("test", "perception.danger.drowning", { air: 120 });
    await flush();

    rig.perception.setSelf({
      effects: [{ name: "water_breathing", amplifier: 0, durationTicks: 100 }],
    });
    rig.engine.runningName = "survive.fleeDanger";
    rig.engine.runningPriority = "reflex";
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.engine.invocations).not.toContainEqual(
      expect.objectContaining({ name: "survive.surface" }),
    );

    rig.engine.runningName = null;
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.surface", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("策略、装备与生命均允许时，紧急敌对态势执行短时迎战", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      inventory: [{ name: "iron_sword", count: 1 }],
      heldItem: { name: "iron_sword", count: 1 },
      armor: {
        head: { name: "iron_helmet", count: 1 },
        chest: { name: "iron_chestplate", count: 1 },
        legs: { name: "iron_leggings", count: 1 },
        feet: { name: "iron_boots", count: 1 },
      },
      hostiles: [hostile],
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush();

    expect(rig.engine.invocations).toContainEqual({
      name: "combat.engage",
      args: {
        entityId: 1,
        item: "iron_sword",
        minHealth: 14,
        maxHostiles: 2,
        maxAttacks: 6,
      },
      opts: { priority: "reflex", timeoutMs: 10_000 },
    });
    await rig.cognition.stop();
  });

  it("生命低于硬安全线时忽略迎战策略并逃跑", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0, reflexPolicyHardMinHealth: 10 },
      self: { health: 8 },
      inventory: [{ name: "iron_sword", count: 1 }],
      hostiles: [hostile],
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush();

    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.fleeDanger", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("策略未启用时，紧急敌对态势保守逃跑", async () => {
    const hostile = zombie();
    const rig = createRig({
      inventory: [{ name: "iron_sword", count: 1 }],
      hostiles: [hostile],
    });
    rig.cognition.start();

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush();

    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.fleeDanger", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("运行时关闭反射策略后，已有迎战缓存立即失效", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      inventory: [{ name: "iron_sword", count: 1 }],
      heldItem: { name: "iron_sword", count: 1 },
      hostiles: [hostile],
    });
    await generatePolicy(rig);
    const updated = rig.store.update({ cognition: { reflexPolicyEnabled: false } });
    expect(updated.ok).toBe(true);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush();

    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.fleeDanger", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    expect(rig.engine.invocations).not.toContainEqual(
      expect.objectContaining({ name: "combat.engage" }),
    );
    await rig.cognition.stop();
  });

  it("策略生成失败时不阻塞紧急逃跑", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [{ kind: "network-error" }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      inventory: [{ name: "iron_sword", count: 1 }],
      hostiles: [hostile],
    });
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush();

    expect(rig.fpReflex.calls).toHaveLength(1);
    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.fleeDanger", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("策略过期且刷新失败时保守逃跑", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [
        { kind: "structured", value: ENGAGE_POLICY },
        { kind: "network-error" },
      ],
      cognitionCfg: {
        reflexPolicyDebounceMs: 0,
        reflexPolicyMinIntervalSec: 1,
        reflexPolicyTtlSec: 1,
      },
      inventory: [{ name: "iron_sword", count: 1 }],
      hostiles: [hostile],
    });
    await generatePolicy(rig);
    rig.clock.advance(1000);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush(10);

    expect(rig.fpReflex.calls).toHaveLength(2);
    expect(rig.engine.invocations).toContainEqual(
      expect.objectContaining({ name: "survive.fleeDanger", opts: expect.objectContaining({ priority: "reflex" }) }),
    );
    await rig.cognition.stop();
  });

  it("短时迎战前置失败后回退逃跑", async () => {
    const hostile = zombie();
    const rig = createRig({
      reflex: [{ kind: "structured", value: ENGAGE_POLICY }],
      cognitionCfg: { reflexPolicyDebounceMs: 0 },
      inventory: [{ name: "iron_sword", count: 1 }],
      heldItem: { name: "iron_sword", count: 1 },
      hostiles: [hostile],
    });
    rig.engine.nextResult = {
      status: "failed",
      reason: { kind: "precondition", missing: "hostiles<=2" },
      recoverable: true,
    };
    await generatePolicy(rig);

    rig.bus.publish("test", "perception.mob.hostileNear", { entity: hostile });
    await flush(10);

    expect(rig.engine.invocations.map((call) => call.name)).toEqual([
      "combat.engage",
      "survive.fleeDanger",
    ]);
    await rig.cognition.stop();
  });

  it("装备或效果变化会请求刷新，但最小调用间隔内不会重复调用模型", async () => {
    const rig = createRig({
      reflex: [
        { kind: "structured", value: ENGAGE_POLICY },
        { kind: "structured", value: ENGAGE_POLICY },
      ],
      cognitionCfg: {
        reflexPolicyDebounceMs: 0,
        reflexPolicyMinIntervalSec: 60,
        reflexPolicyTtlSec: 300,
      },
    });
    await generatePolicy(rig);
    expect(rig.fpReflex.calls).toHaveLength(1);

    rig.perception.setSelf({ effects: [{ name: "speed", amplifier: 0, durationTicks: 400 }] });
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.fpReflex.calls).toHaveLength(1);

    rig.clock.advance(60_000);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush(10);
    expect(rig.fpReflex.calls).toHaveLength(2);
    await rig.cognition.stop();
  });
});
