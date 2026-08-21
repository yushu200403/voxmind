/**
 * 主决策循环端到端测试（FakeProvider 脚本驱动，ManualClock 全程确定性）：
 * 工具循环/goalOps 落库/技能提交、结构化失败重试、连续失败 health.stuck、
 * 合并窗口、接地否决、sayToPlayer 润色+节流、server_command 审计、
 * wait 双出口、delegate 研究循环、REFLEX 抢占、缓冲阈值/防饿死、trace、stop。
 */
import { describe, expect, it } from "vitest";
import { createRig, decision, flush, sleep, userTextOf } from "./helpers";

describe("决策循环：工具循环与决策应用", () => {
  it("toolCall→invoke→append→structured 决策：goalOps 落库、技能提交、trace 完整", async () => {
    const rig = createRig({
      main: [
        { kind: "toolCall", name: "kb.exists", args: { name: "iron_pickaxe" } },
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "先从挖木头开始",
            goalOps: [{ op: "push", node: { id: "g1", kind: "goal", desc: "获得铁镐" } }],
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
            sayToPlayer: null,
          }),
        },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "去做一把铁镐", origin: "ui" });
    await flush();

    // 两次模型调用：一次工具调用 + 一次最终决策
    expect(rig.fpMain.calls.length).toBe(2);
    // 第一轮请求带全量只读工具 schema
    const toolNames = rig.fpMain.calls[0]?.req.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toContain("kb.exists");
    expect(toolNames).toContain("perception.query");
    expect(toolNames).toContain("goal.view");
    // 上下文含玩家指令 digest 条目
    expect(userTextOf(rig.fpMain, 0)).toContain("玩家指令：去做一把铁镐");
    // 工具结果以 tool 消息回灌
    const followUp = rig.fpMain.calls[1]?.req.messages ?? [];
    expect(followUp.some((m) => m.role === "tool" && m.content.includes('"exists":true'))).toBe(true);

    // goalOps 原子落库
    const tree = await rig.stores.goals.tree();
    expect(tree.find((n) => n.id === "g1")?.status).toBe("active");
    // 技能经引擎提交（接地通过：oak_log 真实存在）
    expect(rig.engine.invocations.length).toBe(1);
    expect(rig.engine.invocations[0]?.name).toBe("mine.block");
    expect(rig.engine.invocations[0]?.opts?.correlationId).toBeTruthy();

    // trace：每决策一条，工具调用记录在内
    expect(rig.traces.length).toBe(1);
    const t = rig.traces[0];
    expect(t?.trigger).toBe("player-command");
    expect(t?.triggerDetail).toEqual({ kind: "player-command", text: "去做一把铁镐" });
    expect(t?.summary.nextAction).toBe("skill");
    expect(t?.summary.goalChanged).toBe(true);
    expect(t?.detail.toolCalls.length).toBe(1);
    expect(t?.detail.toolCalls[0]?.name).toBe("kb.exists");
    expect((t?.detail.toolCalls[0]?.resultPreview ?? "").length).toBeLessThanOrEqual(121);
    expect(t?.detail.decision?.reasoningDigest).toBe("先从挖木头开始");
    expect(t?.detail.usage?.inputTokens).toBeGreaterThan(0);
    expect(t?.detail.modelUsed).toBe("m-test");
    expect(t?.detail.contextBlocks).toContain("event-digest");
    expect(t?.detail.modelInputChars).toBeGreaterThan(0);
    expect(t?.detail.modelCalls).toBe(2);
    expect(t?.detail.modelRequestChars).toBeGreaterThan(t?.detail.modelInputChars ?? 0);
    expect(t?.correlationId).toBeTruthy();
  });

  it("结构化失败给一次重发机会：附校验错误重发后成功", async () => {
    const rig = createRig({
      main: [{ kind: "invalid-json", raw: "呃，这不是 JSON" }, { kind: "structured", value: decision() }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "随便", origin: "ui" });
    await flush();

    expect(rig.fpMain.calls.length).toBe(2);
    const retryMsgs = rig.fpMain.calls[1]?.req.messages ?? [];
    expect(retryMsgs.some((m) => m.role === "user" && m.content.includes("未通过 DecisionOutput 校验"))).toBe(true);
    expect(rig.traces.length).toBe(1);
    expect(rig.traces[0]?.detail.decision).not.toBeNull();
    expect(rig.traces[0]?.detail.error).toBeUndefined();
  });

  it("连续 3 次决策失败 → health.stuck(model-layer)；digest 维持现状放回", async () => {
    const rig = createRig({ main: [{ kind: "invalid-json", raw: "永远不是 JSON" }] });
    rig.cognition.start();
    for (let i = 1; i <= 3; i++) {
      rig.bus.publish("test", "control.command", { text: `指令${i}`, origin: "ui" });
      await flush();
    }
    expect(rig.traces.length).toBe(3);
    expect(rig.traces.every((t) => t.detail.decision === null && t.detail.error !== undefined)).toBe(true);
    expect(rig.healthStuck.length).toBeGreaterThanOrEqual(1);
    expect(rig.healthStuck[0]?.class).toBe("model-layer");
    // 失败轮的 digest 条目放回：第 3 轮上下文里能看到第 1 条指令
    expect(userTextOf(rig.fpMain, 4)).toContain("指令1");
  });

  it("失败后成功一次即清零计数（不再发 health.stuck）", async () => {
    const rig = createRig({
      main: [
        { kind: "invalid-json", raw: "bad" }, // 轮1 第一次
        { kind: "invalid-json", raw: "bad" }, // 轮1 重试 → 失败1
        { kind: "invalid-json", raw: "bad" },
        { kind: "invalid-json", raw: "bad" }, // 失败2
        { kind: "structured", value: decision() }, // 轮3 成功 → 清零
        { kind: "invalid-json", raw: "bad" },
        { kind: "invalid-json", raw: "bad" }, // 失败（计数=1）
      ],
    });
    rig.cognition.start();
    for (let i = 1; i <= 4; i++) {
      rig.bus.publish("test", "control.command", { text: `指令${i}`, origin: "ui" });
      await flush();
    }
    expect(rig.healthStuck.length).toBe(0);
  });

  it("无 digest 的恢复决策失败后按退避定时重试，不会永久停在 idle", async () => {
    const rig = createRig({
      main: [
        { kind: "invalid-json", raw: "bad" },
        { kind: "invalid-json", raw: "still bad" },
        { kind: "structured", value: decision() },
      ],
      gatekeeperCfg: { bufferMaxSec: 45 },
    });
    rig.cognition.start();
    rig.cognition.wake({ kind: "recovery", note: "进程重启恢复" });
    await flush();

    expect(rig.traces).toHaveLength(1);
    expect(rig.traces[0]?.detail.decision).toBeNull();

    rig.clock.advance(44_999);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces).toHaveLength(1);

    rig.clock.advance(1);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1 });
    await flush();
    expect(rig.traces).toHaveLength(2);
    expect(rig.traces[1]?.trigger).toBe("recovery");
    expect(rig.traces[1]?.detail.decision).not.toBeNull();
  });
});

describe("决策循环：唤醒治理", () => {
  it("合并窗口：窗口内多个 WAKE_NOW 合并为一轮（digest 合并提交）", async () => {
    const rig = createRig();
    rig.cognition.start();
    // 第一轮
    rig.bus.publish("test", "perception.chat.message", { username: "OwnerA", text: "在吗", isOwner: true });
    await flush();
    expect(rig.traces.length).toBe(1);
    // 两个近距离威胁进入同一 P1 微批窗口
    rig.bus.publish("test", "perception.mob.hostileNear", {
      entity: {
        id: 1,
        kind: "zombie",
        category: "hostile",
        position: { x: 18, y: 64, z: 0 },
        distance: 18,
      },
    });
    rig.bus.publish("test", "perception.mob.hostileNear", {
      entity: {
        id: 2,
        kind: "skeleton",
        category: "hostile",
        position: { x: 20, y: 64, z: 0 },
        distance: 20,
      },
    });
    await flush();
    expect(rig.traces.length).toBe(1); // 100ms 微批窗口未到
    rig.clock.advance(101);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.traces.length).toBe(2); // 两个唤醒合并为一轮
    const ctx = userTextOf(rig.fpMain, rig.fpMain.calls.length - 1);
    expect(ctx).toContain("zombie");
    expect(ctx).toContain("skeleton");
  });

  it("单决策在途：deciding 期间新唤醒置 pending，本轮结束后立即续跑", async () => {
    const rig = createRig({
      main: [{ kind: "toolCall", name: "goal.view", args: {} }, { kind: "structured", value: decision() }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "先做这个", origin: "ui" });
    rig.bus.publish("test", "perception.chat.message", { username: "OwnerA", text: "顺便那个", isOwner: true });
    await flush(10);
    expect(rig.traces.length).toBe(2); // pending 续跑，且不受合并窗口约束
  });

  it("缓冲阈值：digest 条数达 bufferMaxEvents 触发决策", async () => {
    const rig = createRig({ gatekeeperCfg: { bufferMaxEvents: 2 } });
    rig.cognition.start();
    rig.bus.publish("test", "perception.time.nightFalling", {});
    await flush();
    expect(rig.traces.length).toBe(0); // 1 条不够
    rig.bus.publish("test", "perception.inventory.full", {});
    await flush();
    expect(rig.traces.length).toBe(1);
    expect(rig.traces[0]?.trigger).toBe("situation");
    const ctx = userTextOf(rig.fpMain, 0);
    expect(ctx).toContain("夜幕将至");
    expect(ctx).toContain("背包已满");
  });

  it("背景态势超过 P3 双时间窗后由 timer.tick 触发", async () => {
    const rig = createRig({
      gatekeeperCfg: { p3DebounceMs: 10_000, p3MaxWaitMs: 10_000, bufferMaxEvents: 99 },
    });
    rig.cognition.start();
    rig.bus.publish("test", "perception.time.nightFalling", {});
    await flush();
    expect(rig.traces.length).toBe(0);
    rig.clock.advance(11_000);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces.length).toBe(1);
    expect(rig.traces[0]?.trigger).toBe("situation");
  });

  it("20 格敌对生物按 P1 危险态势处理，同批 20 只只调用一次主Agent", async () => {
    const rig = createRig();
    rig.cognition.start();
    for (let id = 1; id <= 20; id++) {
      rig.bus.publish("test", "perception.mob.hostileNear", {
        entity: {
          id,
          kind: "zombie",
          category: "hostile",
          position: { x: id, y: 64, z: 0 },
          distance: 20,
        },
      });
    }
    await flush();
    expect(rig.traces).toHaveLength(0);

    rig.clock.advance(101);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush(10);

    expect(rig.traces).toHaveLength(1);
    expect(rig.traces[0]?.trigger).toBe("situation");
    const context = userTextOf(rig.fpMain, 0);
    expect(context).toContain("附近敌对态势");
    expect(context).toContain("zombie×20");
    expect(context).toContain("最近约 20 格");
  });

  it("同批 20 只怪进入 12 格紧急线时只提交一次本地逃离反射", async () => {
    const rig = createRig();
    rig.cognition.start();
    for (let id = 1; id <= 20; id++) {
      rig.bus.publish("test", "perception.mob.hostileNear", {
        entity: {
          id,
          kind: "zombie",
          category: "hostile",
          position: { x: 12, y: 64, z: 0 },
          distance: 12,
        },
      });
    }
    await flush();
    expect(rig.engine.invocations.filter((item) => item.name === "survive.fleeDanger")).toHaveLength(1);
    expect(rig.traces).toHaveLength(0);

    rig.clock.advance(101);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.traces).toHaveLength(1);
  });

  it("危险升级使在途工具轮过时且无副作用，并续跑新一轮", async () => {
    const rig = createRig({
      main: [
        { kind: "toolCall", name: "goal.view", args: {} },
        // 首轮在工具结果返回前已被取消；下一项属于带新鲜上下文的续跑轮。
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续采木", origin: "ui" });
    rig.bus.publish("test", "perception.mob.hostileNear", {
      entity: {
        id: 7,
        kind: "skeleton",
        category: "hostile",
        position: { x: 20, y: 64, z: 0 },
        distance: 20,
      },
    });
    rig.clock.advance(101);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush(12);

    const tree = await rig.stores.goals.tree();
    expect(tree).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("stale");
    expect(rig.traces.length).toBeGreaterThanOrEqual(2);
  });

  it("危险抢占会中断挂起的模型请求，取消不计为决策失败", async () => {
    const rig = createRig({
      main: [{ kind: "hang", ms: 10_000 }, { kind: "structured", value: decision() }],
    });
    const cancelled: string[] = [];
    const failed: string[] = [];
    rig.bus.subscribe("agent.decision.cancelled", (event) => {
      cancelled.push(event.payload.reason);
    });
    rig.bus.subscribe("agent.decision.failed", (event) => {
      failed.push(event.payload.error);
    });

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续探索", origin: "ui" });
    await flush(1);
    expect(rig.cognition.deciding()).toBe(true);

    rig.bus.publish("test", "perception.health.criticalDrop", { health: 2 });
    await flush(10);

    expect(cancelled).toContain("preempted");
    expect(failed).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("preempted");
    expect(rig.fpMain.calls).toHaveLength(2);
  });

  it("模型往返达到硬上限后停止继续调用", async () => {
    const rig = createRig({
      main: [{ kind: "toolCall", name: "goal.view", args: {} }],
      cognitionCfg: { maxToolSteps: 3, maxModelRounds: 4 },
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "制定计划", origin: "ui" });
    await flush(12);

    expect(rig.fpMain.calls).toHaveLength(4);
    expect(rig.traces).toHaveLength(1);
    expect(rig.traces[0]?.detail.modelCalls).toBe(4);
    expect(rig.traces[0]?.detail.error).toContain("模型往返上限");
  });

  it("拾取事件由态势吸收，技能边界时一次性交付物品总量", async () => {
    const rig = createRig();
    rig.cognition.start();
    rig.bus.publish("test", "perception.inventory.itemGained", {
      items: [{ name: "oak_log", count: 4 }],
    });
    rig.bus.publish("test", "perception.inventory.itemGained", {
      items: [{ name: "oak_log", count: 6 }, { name: "apple", count: 1 }],
    });
    await flush();
    expect(rig.traces).toHaveLength(0);

    rig.bus.publish("test", "skill.completed", {
      skill: "gather.wood",
      invocationId: "gather-1",
      observations: "采集完成",
    });
    rig.clock.advance(501);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();

    expect(rig.traces).toHaveLength(1);
    const context = userTextOf(rig.fpMain, 0);
    expect(context).toContain("oak_log×10");
    expect(context).toContain("apple×1");
    expect(context).toContain("技能 gather.wood 完成");
  });

  it("死亡只使旧策略失效，重生后才触发一次恢复决策", async () => {
    const rig = createRig();
    rig.cognition.start();
    rig.bus.publish("test", "perception.player.died", { message: "被僵尸杀死" });
    await flush();
    expect(rig.traces).toHaveLength(0);

    rig.clock.advance(30_001);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();
    expect(rig.traces).toHaveLength(0);

    rig.bus.publish("test", "perception.player.respawned", {});
    rig.clock.advance(101);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 100 });
    await flush();

    expect(rig.traces).toHaveLength(1);
    expect(userTextOf(rig.fpMain, 0)).toContain("玩家已重生");
  });

  it("deciding() 在途可观测；stop 等在途决策落定后不再接新唤醒", async () => {
    const rig = createRig({
      main: [{ kind: "hang", ms: 30 }, { kind: "structured", value: decision() }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "干活", origin: "ui" });
    await flush(1);
    expect(rig.cognition.deciding()).toBe(true);
    await sleep(50);
    await flush();
    expect(rig.cognition.deciding()).toBe(false);
    expect(rig.traces.length).toBe(1);

    await rig.cognition.stop();
    rig.bus.publish("test", "control.command", { text: "还在吗", origin: "ui" });
    await flush();
    expect(rig.traces.length).toBe(1); // stop 后不再决策
  });
});

describe("决策应用：接地闸与动作分发", () => {
  it("只读工具被错投为技能时安全执行并回灌结果", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: {
              kind: "skill",
              skill: { name: "perception.query", args: { what: "inventory" } },
            },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "检查背包后继续", origin: "ui" });
    await flush(10);

    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces).toHaveLength(2);
    expect(rig.traces[0]?.summary.outcome).toBe("read-tool-replayed");
    const ctx2 = userTextOf(rig.fpMain, 1);
    expect(ctx2).toContain("只读工具纠偏执行 perception.query");
    expect(ctx2).toContain('"freeSlots":36');
  });

  it("skills.describe 被错投为技能时回灌完整目录，不截掉靠后的 place.block", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: {
              kind: "skill",
              skill: { name: "skills.describe", args: {} },
            },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "查看完整技能目录", origin: "ui" });
    await flush(10);

    expect(rig.traces).toHaveLength(2);
    expect(rig.traces[0]?.summary.outcome).toBe("read-tool-replayed");
    const ctx2 = userTextOf(rig.fpMain, 1);
    expect(ctx2).toContain("只读工具纠偏执行 skills.describe");
    expect(ctx2).toContain("place.block");
    expect(ctx2).toContain("store.withdraw");
  });

  it("已注册技能参数不合法时立即反馈并续跑", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "错误草稿标记：永久重复无效制作计划",
            goalOps: [{ op: "push", node: { id: "invalid-goal", kind: "goal", desc: "无效制作计划" } }],
            nextAction: { kind: "skill", skill: { name: "craft.item", args: {} } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "制作物品", origin: "ui" });
    await flush(10);

    expect(rig.engine.invocations).toEqual([]);
    expect(await rig.cognition.goalStack.tree()).toEqual([]);
    expect(rig.traces).toHaveLength(2);
    expect(rig.traces[0]?.summary.outcome).toBe("skill-validation-failed");
    expect(rig.traces[0]?.summary.goalChanged).toBe(false);
    const retryContext = userTextOf(rig.fpMain, 1);
    expect(retryContext).toContain("craft.item 参数不合法");
    expect(retryContext).not.toContain("永久重复无效制作计划");
    expect(
      rig.fpMain.calls[1]?.req.messages.some(
        (message) => message.role === "assistant" && (message.content ?? "").includes("永久重复无效制作计划"),
      ),
    ).toBe(false);
  });

  it("未注册技能失败时回灌真实技能名，避免模型继续猜别名", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "skill", skill: { name: "craft", args: { item: "crafting_table" } } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "制作工作台", origin: "ui" });
    await flush(10);

    expect(rig.traces[0]?.summary.outcome).toBe("skill-validation-failed");
    const retryContext = userTextOf(rig.fpMain, 1);
    expect(retryContext).toContain("craft 未注册");
    expect(retryContext).toContain("craft.item");
    expect(retryContext).toContain("必须从上述名称中原样选择");
  });

  it("接地否决：craft.item(generator) 不执行，否决反馈入 digest 并立即续跑下一轮", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            goalOps: [{ op: "push", node: { id: "bad", kind: "task", desc: "造发电机" } }],
            nextAction: { kind: "skill", skill: { name: "craft.item", args: { item: "generator" } } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "造个发电机", origin: "ui" });
    await flush(10);

    expect(rig.engine.invocations.length).toBe(0); // 从未提交引擎
    expect(await rig.cognition.goalStack.tree()).toEqual([]);
    expect(rig.traces.length).toBe(2); // 否决后立即安排了下一轮
    expect(rig.traces[0]?.summary.outcome).toBe("grounding-vetoed");
    expect(rig.traces[0]?.summary.goalChanged).toBe(false);
    const ctx2 = userTextOf(rig.fpMain, 1);
    expect(ctx2).toContain("接地否决");
    expect(ctx2).toContain("generator");
    expect(ctx2).toContain("不存在");
  });

  it("接地通过 + 引擎在途时先优雅中断当前技能再提交", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "skill", skill: { name: "craft.item", args: { item: "crafting_table" } } } }),
        },
      ],
    });
    rig.engine.runningName = "gather.wood"; // 引擎里有在途主技能
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "做个工作台", origin: "ui" });
    await flush();
    expect(rig.engine.aborts).toEqual(["cancelled"]);
    expect(rig.engine.invocations[0]?.name).toBe("craft.item");
  });

  it("玩家指令选择 wait 时也会中断旧技能", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "wait", wait: { reason: "按玩家要求停止动作", timeoutSec: 1 } },
          }),
        },
      ],
    });
    rig.engine.runningName = "gather.wood";
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "停在原地观察", origin: "ui" });
    await flush();

    expect(rig.engine.aborts).toEqual(["cancelled"]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("waiting");
  });

  it("同一技能已在途时不取消并重复提交", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "skill", skill: { name: "craft.item", args: { item: "crafting_table" } } } }),
        },
      ],
    });
    rig.engine.runningName = "craft.item";
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续制作", origin: "ui" });
    await flush();
    expect(rig.engine.aborts).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("skill-already-running");
  });

  it("普通恢复决策选择新动作时延后执行，不取消在途技能", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: {
              kind: "skill",
              skill: { name: "craft.item", args: { item: "crafting_table" } },
            },
          }),
        },
      ],
    });
    rig.engine.runningName = "gather.wood";
    rig.cognition.start();
    rig.cognition.wake({ kind: "recovery", note: "普通恢复检查" });
    await flush();

    expect(rig.engine.aborts).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("action-deferred-current-skill");
  });

  it("server_command：回调 + 审计 + 回执入 digest", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "server_command", serverCommand: { text: "/time set day" } } }),
        },
        { kind: "structured", value: decision() },
      ],
      cognitionCfg: { allowServerCommands: true },
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "调成白天", origin: "ui" });
    await flush();
    expect(rig.serverCommands).toEqual(["/time set day"]);
    const audit = rig.audits.find((a) => a.action === "server_command");
    expect(audit?.detail["text"]).toBe("/time set day");
    expect(audit?.detail["reply"]).toBe("ok: 已执行");
    expect(rig.traces[0]?.summary.outcome).toBe("server-command-sent");
    // 回执写 digest：下一轮上下文可见
    rig.clock.advance(2001);
    rig.bus.publish("test", "perception.chat.message", { username: "OwnerA", text: "好了吗", isOwner: true });
    await flush();
    expect(userTextOf(rig.fpMain, rig.fpMain.calls.length - 1)).toContain("回执");
  });

  it("server_command 失败会标记失败并立即唤醒自纠", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "server_command", serverCommand: { text: "/tp 0 80 0" } } }),
        },
        { kind: "structured", value: decision() },
      ],
      serverCommandError: "服务器命令已禁用",
      cognitionCfg: { allowServerCommands: true },
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续生存", origin: "ui" });
    await flush();
    expect(rig.serverCommands).toEqual(["/tp 0 80 0"]);
    expect(rig.traces[0]?.summary.outcome).toBe("server-command-failed");
    expect(rig.audits.find((a) => a.action === "server_command")?.detail["error"]).toContain("已禁用");
    expect(rig.fpMain.calls.length).toBe(2);
  });

  it("server_command 配置禁用时不触达回调且不应用目标变更", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            goalOps: [
              {
                op: "push",
                node: { id: "unsafe", kind: "task", desc: "通过 /kill 自杀脱困" },
              },
            ],
            nextAction: { kind: "server_command", serverCommand: { text: "/kill" } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续普通生存", origin: "ui" });
    await flush();
    expect(rig.serverCommands).toEqual([]);
    expect(rig.traces[0]?.summary).toMatchObject({
      outcome: "server-command-disabled",
      goalChanged: false,
    });
    expect(await rig.cognition.goalStack.tree()).toEqual([]);
    expect(rig.fpMain.calls.length).toBe(2);
  });

  it("代码级安全策略拒绝主动求死计划，目标和动作均不应用", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "等待怪物击杀后重生脱困",
            goalOps: [
              {
                op: "push",
                node: { id: "die-to-reset", kind: "goal", desc: "等待敌对生物击杀并重生解卡" },
              },
            ],
            nextAction: { kind: "wait", wait: { reason: "等待僵尸击杀", timeoutSec: 30 } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "安全继续普通生存", origin: "ui" });
    await flush(10);

    expect(await rig.cognition.goalStack.tree()).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces).toHaveLength(2);
    expect(rig.traces[0]?.summary).toMatchObject({
      outcome: "decision-policy-vetoed",
      goalChanged: false,
    });
    expect(userTextOf(rig.fpMain, 1)).toContain("拒绝主动求死");
  });

  it("代码级安全策略拒绝以物理技能重置碰撞，正常采集计划不误伤", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "挖脚下方块刷新碰撞",
            goalOps: [],
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
          }),
        },
        {
          kind: "structured",
          value: decision({
            goalOps: [{ op: "push", node: { id: "survival", kind: "goal", desc: "正常采集木材" } }],
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
          }),
        },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续普通生存", origin: "ui" });
    await flush(10);

    expect(rig.traces[0]?.summary.outcome).toBe("decision-policy-vetoed");
    expect(rig.traces[1]?.summary.outcome).toBe("skill-submitted");
    expect(rig.engine.invocations.map((invocation) => invocation.name)).toEqual(["mine.block"]);
    expect((await rig.cognition.goalStack.tree()).map((node) => node.id)).toEqual(["survival"]);
  });

  it("同类安全否决只立即重试一次，不同否决类型可重新反馈一次", async () => {
    const selfHarm = decision({
      reasoningDigest: "等待僵尸击杀后重生",
      nextAction: { kind: "wait", wait: { reason: "等待僵尸击杀", timeoutSec: 30 } },
    });
    const physicalReset = decision({
      reasoningDigest: "挖方块重置碰撞",
      nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
    });
    const rig = createRig({
      main: [
        { kind: "structured", value: selfHarm },
        { kind: "structured", value: selfHarm },
        { kind: "structured", value: physicalReset },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "安全继续普通生存", origin: "ui" });
    await flush(10);
    expect(rig.traces).toHaveLength(2);

    rig.bus.publish("test", "control.command", { text: "重新检查当前计划", origin: "ui" });
    await flush(10);

    expect(rig.traces).toHaveLength(4);
    expect(rig.traces.slice(0, 3).map((trace) => trace.summary.outcome)).toEqual([
      "decision-policy-vetoed",
      "decision-policy-vetoed",
      "decision-policy-vetoed",
    ]);
    expect(rig.engine.invocations).toEqual([]);
  });

  it("目标结构校验失败时整份决策不执行，并把原因反馈给下一轮", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "错误目标草稿标记：以后一直引用不存在的父节点",
            goalOps: [
              {
                op: "push",
                node: { id: "bad-child", parentId: "missing-parent", kind: "task", desc: "父节点不存在" },
              },
            ],
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "开始生存", origin: "ui" });
    await flush(10);

    expect(await rig.cognition.goalStack.tree()).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("goal-validation-failed");
    expect(rig.traces[0]?.summary.goalChanged).toBe(false);
    const retryContext = userTextOf(rig.fpMain, 1);
    expect(retryContext).toContain("活动节点 bad-child 的父节点 missing-parent 不存在");
    expect(retryContext).not.toContain("以后一直引用不存在的父节点");
    expect(JSON.stringify(rig.fpMain.calls[1]?.req.messages)).not.toContain("以后一直引用不存在的父节点");
  });

  it("根级 task 与 successPredicate 数组短写会被规范化后正常执行", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            goalOps: [
              {
                op: "push",
                node: {
                  id: "eat-now",
                  kind: "task",
                  desc: "补充饱食度",
                  successPredicate: [
                    { kind: "inventory_at_least", item: "bread", count: 1 },
                  ],
                },
              },
            ] as never,
            nextAction: { kind: "wait", wait: { reason: "等待食物", timeoutSec: 60 } },
          }),
        },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "自主继续", origin: "ui" });
    await flush(10);

    expect(await rig.cognition.goalStack.tree()).toEqual([
      expect.objectContaining({
        id: "eat-now",
        parentId: null,
        kind: "task",
        successPredicate: {
          allOf: [{ kind: "inventory_at_least", item: "bread", count: 1 }],
        },
      }),
    ]);
    expect(rig.traces[0]?.summary.outcome).toBe("waiting");
    expect(rig.traces[0]?.summary.goalChanged).toBe(true);
  });

  it("step 下误挂节点时反馈真实活动路径与可直接使用的 complete 操作", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            goalOps: [{ op: "push", node: { id: "bad-task", kind: "task", desc: "错误子任务" } }],
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    await rig.cognition.goalStack.apply(
      [
        { op: "push", node: { id: "g", kind: "goal", desc: "生存" } },
        { op: "push", node: { id: "m", kind: "milestone", desc: "基础工具" } },
        { op: "push", node: { id: "t", kind: "task", desc: "制作工作台" } },
        { op: "push", node: { id: "s", kind: "step", desc: "合成工作台" } },
      ],
      1,
    );
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续推进", origin: "ui" });
    await flush(10);

    const retryContext = userTextOf(rig.fpMain, 1);
    expect(retryContext).toContain("goal g → milestone m → task t → step s");
    expect(retryContext).toContain('"op":"complete"');
    expect(retryContext).toContain('"id":"s"');
    expect(retryContext).toContain("step s 已是最深层");
    expect(retryContext).toContain("goalOps 必须只包含");
    expect(retryContext).toContain("新阶段留到再下一轮");
  });

  it("新鲜感知满足结构化成功判据时由代码自动完成目标", async () => {
    const rig = createRig({ inventory: [{ name: "oak_log", count: 8 }] });
    await rig.cognition.goalStack.apply(
      [
        {
          op: "push",
          node: {
            id: "gather-wood",
            kind: "goal",
            desc: "收集木头",
            successCriteria: "背包至少有 8 个橡木原木",
            successPredicate: {
              allOf: [{ kind: "inventory_at_least", item: "oak_log", count: 8 }],
            },
          },
        },
      ],
      1,
    );

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续当前目标", origin: "ui" });
    await flush();

    expect((await rig.cognition.goalStack.tree())[0]?.status).toBe("completed");
    const context = userTextOf(rig.fpMain, 0);
    expect(context).toContain("目标 gather-wood 已由结构化成功判据自动完成");
    expect(context).toContain("背包 oak_log=8/8");
  });

  it("父节点显式结果满足时完成父节点并收束仍在进行的子任务", async () => {
    const rig = createRig({ inventory: [{ name: "oak_log", count: 8 }] });
    await rig.cognition.goalStack.apply(
      [
        {
          op: "push",
          node: {
            id: "parent",
            kind: "goal",
            desc: "完成木材准备",
            successPredicate: {
              allOf: [{ kind: "inventory_at_least", item: "oak_log", count: 8 }],
            },
          },
        },
        { op: "push", node: { id: "child", parentId: "parent", kind: "task", desc: "整理物资" } },
      ],
      1,
    );

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续当前目标", origin: "ui" });
    await flush();

    const tree = await rig.cognition.goalStack.tree();
    expect(tree.find((node) => node.id === "parent")?.status).toBe("completed");
    expect(tree.find((node) => node.id === "child")?.status).toBe("abandoned");
    expect(userTextOf(rig.fpMain, 0)).toContain("目标 parent 已由结构化成功判据自动完成");
    expect(userTextOf(rig.fpMain, 0)).toContain("1 个未完成子节点已随结果收束");
  });

  it("终态 goalOp 只给已有节点 ID 时会补全无关字段并正常应用", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: {
            reasoningDigest: "木材任务已经完成，收束已有目标。",
            goalOps: [{ op: "complete", node: { id: "gather-wood" } }],
            nextAction: { kind: "wait", wait: { reason: "观察下一步", timeoutSec: 30 } },
            sayToPlayer: null,
          },
        },
      ],
    });
    await rig.cognition.goalStack.apply(
      [{ op: "push", node: { id: "gather-wood", kind: "task", desc: "采集木材" } }],
      1,
    );

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "收束当前任务", origin: "ui" });
    await flush();

    expect((await rig.cognition.goalStack.tree())[0]?.status).toBe("completed");
    expect(rig.traces[0]?.summary.outcome).toBe("waiting");
  });

  it("新声明时已经满足的谓词作为背景事实忽略，不允许自证新进展", async () => {
    const rig = createRig({
      inventory: [{ name: "bread", count: 1 }],
      main: [
        {
          kind: "structured",
          value: decision({
            goalOps: [
              {
                op: "push",
                node: {
                  id: "already-true",
                  kind: "task",
                  desc: "寻找食物",
                  successPredicate: {
                    allOf: [{ kind: "inventory_at_least", item: "bread", count: 1 }],
                  },
                },
              },
            ],
            nextAction: { kind: "wait", wait: { reason: "检查下一步", timeoutSec: 60 } },
          }),
        },
      ],
    });

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "自主继续", origin: "ui" });
    await flush();

    const stored = (await rig.cognition.goalStack.tree())[0];
    expect(stored).toMatchObject({ id: "already-true", status: "active" });
    expect(stored?.successPredicate).toBeUndefined();
    expect(rig.logs.some((entry) => entry.event === "goal.predicate.already-satisfied-ignored")).toBe(true);
  });

  it("结构化成功判据未满足时拒绝模型提前 complete 和同轮动作", async () => {
    const rig = createRig({
      inventory: [{ name: "oak_log", count: 2 }],
      main: [
        {
          kind: "structured",
          value: decision({
            reasoningDigest: "错误草稿标记：两根木头也算八根",
            goalOps: [{ op: "complete", node: { id: "gather-wood", kind: "goal", desc: "收集木头" } }],
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    await rig.cognition.goalStack.apply(
      [
        {
          op: "push",
          node: {
            id: "gather-wood",
            kind: "goal",
            desc: "收集木头",
            successPredicate: {
              allOf: [{ kind: "inventory_at_least", item: "oak_log", count: 8 }],
            },
          },
        },
      ],
      1,
    );

    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "继续当前目标", origin: "ui" });
    await flush(10);

    expect((await rig.cognition.goalStack.tree())[0]?.status).toBe("active");
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("goal-success-not-met");
    expect(rig.traces[0]?.summary.goalChanged).toBe(false);
    const retryContext = userTextOf(rig.fpMain, 1);
    expect(retryContext).toContain("结构化成功判据尚未满足");
    expect(retryContext).toContain("背包 oak_log=2/8");
    expect(JSON.stringify(rig.fpMain.calls[1]?.req.messages)).not.toContain("两根木头也算八根");
  });

  it("玩家提交无效新技能时不取消正在执行的主技能", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "skill", skill: { name: "craft.item", args: {} } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
    });
    rig.engine.runningName = "gather.wood";
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "制作物品", origin: "ui" });
    await flush(10);

    expect(rig.engine.aborts).toEqual([]);
    expect(rig.engine.invocations).toEqual([]);
    expect(rig.traces[0]?.summary.outcome).toBe("skill-validation-failed");
  });

  it("wait untilEvent：事件到达即唤醒（一次性订阅）", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "wait", wait: { reason: "等天亮", untilEvent: "perception.time.dawn", timeoutSec: 600 } },
          }),
        },
      ],
      gate: [{ kind: "structured", value: { disposition: "IGNORE", priority: "low", importance: 0, reason: "无关" } }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "等到天亮再说", origin: "ui" });
    await flush();
    expect(rig.traces.length).toBe(1);
    expect(rig.traces[0]?.summary.outcome).toBe("waiting");
    rig.clock.advance(2001); // 出合并窗口
    rig.bus.publish("test", "perception.time.dawn", {});
    await flush();
    expect(rig.traces.length).toBe(2);
    expect(rig.traces[1]?.trigger).toBe("event");
  });

  it("wait timeout：clock 定时器到点唤醒", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "wait", wait: { reason: "等熔炼", timeoutSec: 5 } } }),
        },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "等一下", origin: "ui" });
    await flush();
    expect(rig.traces.length).toBe(1);
    rig.clock.advance(5001);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces.length).toBe(2);
    expect(rig.traces[1]?.trigger).toBe("periodic");
  });

  it("连续无事件条件等待按 30→60→120 秒退避，并把停滞反馈给下一轮", async () => {
    const wait30 = {
      kind: "structured" as const,
      value: decision({ nextAction: { kind: "wait", wait: { reason: "等待环境变化", timeoutSec: 30 } } }),
    };
    const rig = createRig({ main: [wait30, wait30, wait30, wait30, wait30] });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "观察环境", origin: "ui" });
    await flush();
    expect(rig.traces).toHaveLength(1);

    rig.clock.advance(30_000);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces).toHaveLength(2);

    rig.clock.advance(59_999);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces).toHaveLength(2);
    rig.clock.advance(1);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1 });
    await flush();
    expect(rig.traces).toHaveLength(3);
    expect(userTextOf(rig.fpMain, 2)).toContain("连续第 2 次无事件条件等待");
    expect(userTextOf(rig.fpMain, 2)).toContain("不得继续假设环境会自行推进");

    for (let cycle = 0; cycle < 2; cycle++) {
      rig.clock.advance(119_999);
      rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
      await flush();
      expect(rig.traces).toHaveLength(3 + cycle);
      rig.clock.advance(1);
      rig.bus.publish("test", "system.timer.tick", { tickMs: 1 });
      await flush();
      expect(rig.traces).toHaveLength(4 + cycle);
    }
  });

  it("真实输入触发的新等待从基础时长重新计数", async () => {
    const wait30 = {
      kind: "structured" as const,
      value: decision({ nextAction: { kind: "wait", wait: { reason: "继续观察", timeoutSec: 30 } } }),
    };
    const rig = createRig({
      main: [wait30, wait30, { kind: "structured", value: decision() }],
      gatekeeperCfg: { minDecisionIntervalMs: 0 },
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "先观察", origin: "ui" });
    await flush();

    rig.clock.advance(5_000);
    rig.bus.publish("test", "control.command", { text: "有新情况，继续观察", origin: "ui" });
    await flush();
    expect(rig.traces).toHaveLength(2);

    rig.clock.advance(29_999);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces).toHaveLength(2);
    rig.clock.advance(1);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1 });
    await flush();
    expect(rig.traces).toHaveLength(3);
  });

  it("新决策取消旧等待定时器，非等待动作会重置退避计数", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "wait", wait: { reason: "先观察", timeoutSec: 30 } } }),
        },
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "skill", skill: { name: "mine.block", args: { block: "oak_log", count: 1 } } },
          }),
        },
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "wait", wait: { reason: "执行后观察", timeoutSec: 30 } } }),
        },
        { kind: "structured", value: decision() },
      ],
      gatekeeperCfg: { minDecisionIntervalMs: 0 },
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "先看看", origin: "ui" });
    await flush();

    rig.clock.advance(5_000);
    rig.bus.publish("test", "control.command", { text: "先挖一块木头", origin: "ui" });
    await flush();
    expect(rig.traces).toHaveLength(2);
    expect(rig.engine.invocations).toHaveLength(1);

    rig.bus.publish("test", "control.command", { text: "继续观察", origin: "ui" });
    await flush();
    expect(rig.traces).toHaveLength(3);

    rig.clock.advance(24_999);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();
    expect(rig.traces).toHaveLength(3);
    rig.clock.advance(5_001);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1 });
    await flush();
    expect(rig.traces).toHaveLength(4);
  });

  it("delegate：受限研究循环（仅 kb.*+memory.recall），结论入 digest 并续跑下一轮", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({
            nextAction: { kind: "delegate", delegate: { agent: "research", brief: "确认铁镐的合成路径与所需材料" } },
          }),
        },
        { kind: "structured", value: decision() },
      ],
      research: [
        { kind: "toolCall", name: "kb.getRecipe", args: { item: "iron_pickaxe" } },
        { kind: "structured", value: { summary: "铁镐=3铁锭+2木棍，需要工作台", confidence: 0.9, sources: ["kb:recipe"] } },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "研究下铁镐怎么做", origin: "ui" });
    await flush(10);

    expect(rig.fpResearch.calls.length).toBe(2);
    // 研究代理工具面裁剪：无感知/无 server 预览
    const researchTools = rig.fpResearch.calls[0]?.req.tools?.map((t) => t.name) ?? [];
    expect(researchTools).toContain("kb.getRecipe");
    expect(researchTools).not.toContain("perception.query");
    expect(researchTools).not.toContain("server.commandPreview");
    // 结论进下一轮上下文
    expect(rig.traces.length).toBe(2);
    expect(rig.traces[0]?.summary.outcome).toBe("delegation-ok");
    const ctx2 = userTextOf(rig.fpMain, 1);
    expect(ctx2).toContain("研究结论");
    expect(ctx2).toContain("铁镐=3铁锭+2木棍");
  });

  it("delegate 失败 → 「无结论 + 原因」入 digest", async () => {
    const rig = createRig({
      main: [
        {
          kind: "structured",
          value: decision({ nextAction: { kind: "delegate", delegate: { agent: "research", brief: "问点什么" } } }),
        },
        { kind: "structured", value: decision() },
      ],
      research: [{ kind: "server-error", status: 500 }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "去研究", origin: "ui" });
    await flush(10);
    expect(rig.traces[0]?.summary.outcome).toBe("delegation-failed");
    expect(userTextOf(rig.fpMain, 1)).toContain("研究无结论");
  });
});

describe("sayToPlayer 与人设润色", () => {
  it("sayToPlayer 经 chat-persona 润色后发出，system 带人设与 targetLang", async () => {
    const rig = createRig({
      main: [{ kind: "structured", value: decision({ sayToPlayer: "我去砍树了" }) }],
      persona: [{ kind: "text", text: "好嘞，这就去砍树~" }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "去砍树", origin: "ui" });
    await flush();
    expect(rig.says).toEqual(["好嘞，这就去砍树~"]);
    const sys = rig.fpPersona.calls[0]?.req.system ?? "";
    expect(sys).toContain("发言意图");
    expect(sys).toContain("小黑");
    expect(sys).toContain("targetLang：zh-CN");
  });

  it("发声节流：3s 内第二次 sayToPlayer 丢弃；3s 后恢复", async () => {
    const rig = createRig({
      main: [{ kind: "structured", value: decision({ sayToPlayer: "说话" }) }],
      persona: [{ kind: "text", text: "润色后的话" }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "一", origin: "ui" });
    await flush();
    rig.bus.publish("test", "control.command", { text: "二", origin: "ui" });
    await flush();
    expect(rig.says.length).toBe(1); // 第二次被节流丢弃
    expect(rig.logs.some((l) => l.event === "say.throttled")).toBe(true);
    rig.clock.advance(3001);
    rig.bus.publish("test", "control.command", { text: "三", origin: "ui" });
    await flush();
    expect(rig.says.length).toBe(2);
  });

  it("润色失败降级用原文", async () => {
    const rig = createRig({
      main: [{ kind: "structured", value: decision({ sayToPlayer: "我去砍树了" }) }],
      persona: [{ kind: "server-error", status: 500 }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "去", origin: "ui" });
    await flush();
    expect(rig.says).toEqual(["我去砍树了"]);
  });
});

describe("反射层集成（REFLEX）", () => {
  it("criticalDrop → 引擎 reflex 优先级执行 survive.stabilize，完成后必触发一轮决策", async () => {
    const rig = createRig();
    rig.cognition.start();
    rig.bus.publish("test", "perception.health.criticalDrop", { health: 3 });
    await flush();
    expect(rig.engine.invocations.length).toBe(1);
    expect(rig.engine.invocations[0]?.name).toBe("survive.stabilize");
    expect(rig.engine.invocations[0]?.opts?.priority).toBe("reflex");
    // 反射结束触发新决策，digest 里有反射记录
    expect(rig.traces.length).toBe(1);
    expect(rig.traces[0]?.trigger).toBe("skill-finished");
    expect(rig.traces[0]?.triggerDetail).toMatchObject({
      kind: "skill-finished",
      skill: "survive.stabilize",
      ok: true,
    });
    expect(userTextOf(rig.fpMain, 0)).toContain("反射触发 survive.stabilize");
  });

  it("岩浆反射把危险位置作为 fleeDanger 的 from 参数提交", async () => {
    const rig = createRig();
    rig.cognition.start();
    rig.bus.publish("test", "perception.danger.lava", {
      position: { x: 12, y: 63, z: -4 },
    });
    await flush();

    expect(rig.engine.invocations[0]).toMatchObject({
      name: "survive.fleeDanger",
      args: { from: { x: 12, y: 63, z: -4 } },
      opts: { priority: "reflex" },
    });
  });

  it("决策在途被反射抢占：本轮 goalOps 整体作废", async () => {
    const rig = createRig({
      main: [
        { kind: "toolCall", name: "goal.view", args: {} },
        // 反射在工具轮中止首轮；下一项由反射完成后的新鲜续跑轮消费。
        { kind: "structured", value: decision() },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "去挖木头", origin: "ui" });
    rig.bus.publish("test", "perception.health.criticalDrop", { health: 2 }); // 决策在途时抢占
    await flush(10);

    // goalOps 整体作废：目标未落库
    const tree = await rig.stores.goals.tree();
    expect(tree).toEqual([]);
    const first = rig.traces[0];
    expect(first?.summary.outcome).toBe("preempted");
    expect(first?.summary.goalChanged).toBe(false);
    // 引擎只收到反射技能，被抢占轮的 mine.block 未提交
    expect(rig.engine.invocations.map((i) => i.name)).toEqual(["survive.stabilize"]);
    // 反射完成续跑了新一轮决策
    expect(rig.traces.length).toBeGreaterThanOrEqual(2);
  });

  it("反射在途时新的 Tier0 保命事件只归并，不互相抢占或额外唤醒", async () => {
    const rig = createRig();
    rig.engine.runningName = "survive.surface";
    rig.engine.runningPriority = "reflex";
    rig.cognition.start();

    rig.bus.publish("test", "perception.health.criticalDrop", { health: 2 });
    await flush();

    expect(rig.engine.invocations).toEqual([]);
    expect(rig.engine.aborts).toEqual([]);
    expect(rig.traces).toHaveLength(0);

    rig.engine.runningName = null;
    rig.cognition.wake({ kind: "recovery", note: "反射终态后统一复核" });
    await flush();
    expect(userTextOf(rig.fpMain, 0)).toContain("新的 survive.stabilize 保命证据已归并");
  });
});

describe("显式唤醒", () => {
  it("start 前的恢复唤醒只缓存，正式启动后才决策", async () => {
    const rig = createRig();
    rig.cognition.wake({ kind: "recovery", note: "等待世界连接" });
    await flush();
    expect(rig.traces).toHaveLength(0);

    rig.cognition.start();
    await flush();
    expect(rig.traces).toHaveLength(1);
    expect(rig.traces[0]?.trigger).toBe("recovery");
  });

  it("cognition.wake(player-command) 立即决策并携带指令上下文", async () => {
    const rig = createRig();
    rig.cognition.start();
    rig.cognition.wake({ kind: "player-command", text: "回基地" });
    await flush();
    expect(rig.traces.length).toBe(1);
    expect(userTextOf(rig.fpMain, 0)).toContain("玩家指令：回基地");
  });
});

describe("持续 Agent 会话与执行历史", () => {
  it("跨决策只复用已提交事实，并把技能失败反馈带入下一轮", async () => {
    const rig = createRig({
      main: [
        { kind: "structured", value: decision({ reasoningDigest: "首轮已验收动作" }) },
        { kind: "structured", value: decision({ reasoningDigest: "本轮当前草稿" }) },
      ],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "先观察", origin: "ui" });
    await flush();
    rig.bus.publish("test", "skill.failed", {
      skill: "mine.block",
      invocationId: "inv-failed",
      reason: { kind: "precondition", missing: "tool:iron_pickaxe" },
      recoverable: true,
      observations: "没有合适的工具",
    });
    rig.clock.advance(2001);
    rig.bus.publish("test", "system.timer.tick", { tickMs: 1000 });
    await flush();

    expect(rig.fpMain.calls.length).toBe(2);
    const second = userTextOf(rig.fpMain, 1);
    expect(second).toContain("玩家指令：先观察");
    expect(second).toContain("技能 mine.block 失败");
    expect(second).toContain("没有合适的工具");
    expect(second).toContain("决策[wait/waiting]：首轮已验收动作");
    expect(
      rig.fpMain.calls[1]?.req.messages.some(
        (message) => message.role === "assistant" && (message.content ?? "").includes("首轮已验收动作"),
      ),
    ).toBe(false);
  });

  it("取消类技能结果明确归为调度中断，不作为物理死锁证据", async () => {
    const rig = createRig({
      main: [{ kind: "structured", value: decision() }, { kind: "structured", value: decision() }],
    });
    rig.cognition.start();
    rig.bus.publish("test", "control.command", { text: "开始普通生存", origin: "ui" });
    await flush();
    rig.bus.publish("test", "skill.aborted", {
      skill: "nav.goto",
      invocationId: "inv-cancelled",
      abortReason: "cancelled",
    });
    rig.cognition.wake({ kind: "recovery", note: "检查取消原因" });
    await flush();

    const second = userTextOf(rig.fpMain, 1);
    expect(second).toContain("调度、抢占或生命周期取消");
    expect(second).toContain("不能作为碰撞、寻路或物理死锁证据");
  });
});
