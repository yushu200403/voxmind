/**
 * Gatekeeper 三级判定测试：Tier0 反射 / Tier1 全规则表 / Tier2 小模型（缓存+降级）。
 */
import { describe, expect, it } from "vitest";
import { createRig, evt } from "./helpers";

describe("Gatekeeper Tier0 反射（纯代码）", () => {
  it("生命危急 → REFLEX survive.stabilize（tier 0）", async () => {
    const rig = createRig();
    const v = await rig.cognition.gatekeeper.judge(evt("perception.health.criticalDrop", { health: 3 }));
    expect(v.disposition).toBe("REFLEX");
    expect(v.reflexSkill).toBe("survive.stabilize");
    expect(v.priority).toBe("reflex");
    expect(v.tier).toBe(0);
    expect(rig.fpGate.calls).toHaveLength(0);
  });

  it("岩浆 → REFLEX survive.fleeDanger", async () => {
    const rig = createRig();
    const v = await rig.cognition.gatekeeper.judge(evt("perception.danger.lava", { position: { x: 0, y: 64, z: 0 } }));
    expect(v.disposition).toBe("REFLEX");
    expect(v.reflexSkill).toBe("survive.fleeDanger");
    expect(v.tier).toBe(0);
  });

  it("溺水 → REFLEX survive.surface", async () => {
    const rig = createRig();
    const v = await rig.cognition.gatekeeper.judge(evt("perception.danger.drowning", { air: 0 }));
    expect(v.disposition).toBe("REFLEX");
    expect(v.reflexSkill).toBe("survive.surface");
  });

});

describe("Gatekeeper Tier1 确定性规则", () => {
  it("control.command → WAKE_NOW high", async () => {
    const rig = createRig();
    const v = await rig.cognition.gatekeeper.judge(evt("control.command", { text: "去挖铁", origin: "ui" }));
    expect(v.disposition).toBe("WAKE_NOW");
    expect(v.priority).toBe("high");
    expect(v.tier).toBe(1);
  });

  it("owner 聊天 → WAKE_NOW；非 owner 聊天 → BUFFER low（不任务化）", async () => {
    const rig = createRig();
    const owner = await rig.cognition.gatekeeper.judge(
      evt("perception.chat.message", { username: "OwnerA", text: "帮我挖矿", isOwner: true }),
    );
    expect(owner.disposition).toBe("WAKE_NOW");
    expect(owner.priority).toBe("high");
    const stranger = await rig.cognition.gatekeeper.judge(
      evt("perception.chat.message", { username: "Rando", text: "帮我挖矿", isOwner: false }),
    );
    expect(stranger.disposition).toBe("BUFFER");
    expect(stranger.priority).toBe("low");
    expect(stranger.reason).toContain("不任务化");
  });

  it("skill.completed / skill.failed → WAKE_NOW normal", async () => {
    const rig = createRig();
    const done = await rig.cognition.gatekeeper.judge(
      evt("skill.completed", { skill: "mine.block", invocationId: "i1" }),
    );
    expect(done.disposition).toBe("WAKE_NOW");
    expect(done.priority).toBe("normal");
    const failed = await rig.cognition.gatekeeper.judge(
      evt("skill.failed", { skill: "mine.block", invocationId: "i1", reason: { kind: "timeout" }, recoverable: true }),
    );
    expect(failed.disposition).toBe("WAKE_NOW");
  });

  it("hostileNear（威胁类）保守 WAKE_NOW high，不进 Tier2", async () => {
    const rig = createRig();
    const v = await rig.cognition.gatekeeper.judge(
      evt("perception.mob.hostileNear", {
        entity: { id: 1, kind: "zombie", category: "hostile", position: { x: 20, y: 64, z: 0 }, distance: 20 },
      }),
    );
    expect(v.disposition).toBe("WAKE_NOW");
    expect(v.priority).toBe("high");
    expect(v.tier).toBe(1);
    expect(rig.fpGate.calls.length).toBe(0); // 小模型没被叫起来
  });

  it("player.died 只缓冲并使旧策略失效，player.respawned 才唤醒恢复规划", async () => {
    const rig = createRig();
    const died = await rig.cognition.gatekeeper.judge(evt("perception.player.died", { message: "被僵尸杀死" }));
    expect(died.disposition).toBe("BUFFER");
    expect(died.priority).toBe("high");
    const respawned = await rig.cognition.gatekeeper.judge(evt("perception.player.respawned", {}));
    expect(respawned.disposition).toBe("WAKE_NOW");
    expect(respawned.priority).toBe("high");
  });

  it("环境类事件 → BUFFER，importance 落在 0.3~0.6 分档", async () => {
    const rig = createRig();
    const types: Array<[string, unknown]> = [
      ["perception.time.nightFalling", {}],
      ["perception.inventory.full", {}],
      ["perception.inventory.itemGained", { items: [{ name: "dirt", count: 3 }] }],
      ["perception.hunger.low", { food: 5 }],
      ["perception.summary", { text: "远处敌对怪出现", count: 12 }],
      ["perception.mob.leftArea", { entityId: 1, kind: "zombie" }],
      ["skill.aborted", { skill: "mine.block", invocationId: "i1", abortReason: "cancelled" }],
      // 成就走 Tier1 确定性规则（不惊动小模型，实测成本校准后的补充）
      ["perception.advancement.made", { title: "Stone Age" }],
    ];
    for (const [type, payload] of types) {
      const v = await rig.cognition.gatekeeper.judge(evt(type, payload));
      expect(v.disposition, type).toBe("BUFFER");
      expect(v.importance, type).toBeGreaterThanOrEqual(0.3);
      expect(v.importance, type).toBeLessThanOrEqual(0.6);
      expect(v.tier, type).toBe(1);
    }
  });

  it("技能超时中止进入短恢复窗，普通取消只缓冲", async () => {
    const rig = createRig();
    const timedOut = await rig.cognition.gatekeeper.judge(
      evt("skill.aborted", { skill: "nav.goto", invocationId: "i1", abortReason: "timeout" }),
    );
    expect(timedOut.disposition).toBe("WAKE_NOW");
    expect(timedOut.priority).toBe("normal");

    const cancelled = await rig.cognition.gatekeeper.judge(
      evt("skill.aborted", { skill: "nav.goto", invocationId: "i2", abortReason: "cancelled" }),
    );
    expect(cancelled.disposition).toBe("BUFFER");
  });

  it("专门通路事件 → IGNORE（连接/心跳/技能过程/agent/health）", async () => {
    const rig = createRig();
    const types: Array<[string, unknown]> = [
      ["perception.connection.lost", { reason: "网络" }],
      ["perception.connection.restored", {}],
      ["system.timer.tick", { tickMs: 1000 }],
      ["skill.progress", { skill: "mine.block", invocationId: "i1" }],
      ["skill.started", { skill: "mine.block", args: {}, invocationId: "i1" }],
      ["agent.decision.made", { traceId: "t", nextActionKind: "wait" }],
      ["health.stuck", { signal: "s", detail: "d", class: "generic" }],
    ];
    for (const [type, payload] of types) {
      const v = await rig.cognition.gatekeeper.judge(evt(type, payload));
      expect(v.disposition, type).toBe("IGNORE");
    }
    expect(rig.fpGate.calls.length).toBe(0);
  });
});

describe("Gatekeeper Tier2 小模型", () => {
  it("未知类型事件走小模型，结构化结果透传（tier 2）", async () => {
    const rig = createRig({
      gate: [{ kind: "structured", value: { disposition: "WAKE_NOW", priority: "high", importance: 0.9, reason: "机会窗口" } }],
    });
    const v = await rig.cognition.gatekeeper.judge(evt("perception.custom.meteor", { size: 3 }));
    expect(v.disposition).toBe("WAKE_NOW");
    expect(v.importance).toBe(0.9);
    expect(v.tier).toBe(2);
    expect(rig.fpGate.calls.length).toBe(1);
    const call = rig.fpGate.calls[0];
    expect(call?.req.messages[0]?.role).toBe("user");
    expect(JSON.stringify(call?.req.messages[0])).toContain("perception.custom.meteor");
    expect(call?.req.system).toContain("事件判定器");
  });

  it("同类型同载荷 30s 内缓存命中，不同载荷不共享；过期后重新判定", async () => {
    const rig = createRig({
      gate: [{ kind: "structured", value: { disposition: "BUFFER", priority: "low", importance: 0.2, reason: "远处" } }],
    });
    await rig.cognition.gatekeeper.judge(evt("perception.custom.bird", {}));
    const v2 = await rig.cognition.gatekeeper.judge(evt("perception.custom.bird", {}));
    expect(v2.disposition).toBe("BUFFER");
    expect(rig.fpGate.calls.length).toBe(1); // 命中缓存

    await rig.cognition.gatekeeper.judge(evt("perception.custom.bird", { distance: 2 }));
    expect(rig.fpGate.calls.length).toBe(2); // 同类型但载荷不同，必须重判

    rig.clock.advance(30_001);
    await rig.cognition.gatekeeper.judge(evt("perception.custom.bird", {}));
    expect(rig.fpGate.calls.length).toBe(3); // 缓存过期重判
  });

  it("同签名 Tier2 事件并发到达时共享一次在途判定", async () => {
    const rig = createRig({
      gate: [
        {
          kind: "structured",
          value: { disposition: "BUFFER", priority: "low", importance: 0.2, reason: "可合并" },
        },
      ],
    });
    const events = Array.from({ length: 20 }, () =>
      rig.cognition.gatekeeper.judge(evt("perception.custom.bird", { distance: 8 })),
    );
    const verdicts = await Promise.all(events);
    expect(verdicts.every((v) => v.disposition === "BUFFER")).toBe(true);
    expect(rig.fpGate.calls).toHaveLength(1);
  });

  it("小模型失败 → 降级 BUFFER normal 0.5", async () => {
    const rig = createRig({ gate: [{ kind: "server-error", status: 500 }] });
    const v = await rig.cognition.gatekeeper.judge(evt("perception.custom.glitch", {}));
    expect(v.disposition).toBe("BUFFER");
    expect(v.priority).toBe("normal");
    expect(v.importance).toBe(0.5);
    expect(v.tier).toBe(2);
  });

  it("tier2Enabled=false 时不调模型，直接降级缓冲", async () => {
    const rig = createRig({ gatekeeperCfg: { tier2Enabled: false } });
    const v = await rig.cognition.gatekeeper.judge(evt("perception.custom.glitch", {}));
    expect(v.disposition).toBe("BUFFER");
    expect(rig.fpGate.calls.length).toBe(0);
  });
});
