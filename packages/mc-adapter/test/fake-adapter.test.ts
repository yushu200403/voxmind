/**
 * FakeAdapter 验收测试（10.6.3）：动作副作用 / actionLog / failNext / delayNext+tick /
 * 状态批 seq 与内容 / 事件注入 / 容器转移 / 中断。全部离线、不依赖真实时间。
 */
import { describe, expect, it } from "vitest";
import type { ActFailure, NormalizedMcEvent, WorldStateBatch } from "@voxmind/core";
import { createFakeAdapter } from "@voxmind/mc-adapter";

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const failInjected: ActFailure = {
  reason: { kind: "server-rejected", detail: "test-injected" },
  recoverable: true,
};

describe("动作副作用与 actionLog", () => {
  it("moveTo(pos) 更新自身位置并写 actionLog", async () => {
    const { adapter, ctl } = createFakeAdapter();
    const r = await adapter.act.moveTo({ kind: "pos", pos: { x: 10, y: 64, z: -5 } });
    expect(r.ok).toBe(true);
    expect(adapter.world.view().self()?.position).toEqual({ x: 10, y: 64, z: -5 });
    expect(ctl.actionLog()).toEqual([
      { action: "moveTo", args: { goal: { kind: "pos", pos: { x: 10, y: 64, z: -5 } } } },
    ]);
  });

  it("moveTo(block-reach) 在测试适配器中也归一化到目标方块位置", async () => {
    const { adapter } = createFakeAdapter();
    const r = await adapter.act.moveTo({
      kind: "block-reach",
      pos: { x: 4, y: 60, z: -2 },
      reach: 5,
    });
    expect(r.ok).toBe(true);
    expect(adapter.world.view().self()?.position).toEqual({ x: 4, y: 60, z: -2 });
  });

  it("moveTo(follow) 移动到实体处；实体不存在返回 precondition 失败", async () => {
    const { adapter, ctl } = createFakeAdapter();
    ctl.spawnEntity({ id: 7, kind: "cow", category: "passive", position: { x: 3, y: 64, z: 3 }, distance: 0 });
    const r1 = await adapter.act.moveTo({ kind: "follow", entityId: 7 });
    expect(r1.ok).toBe(true);
    expect(adapter.world.view().self()?.position).toEqual({ x: 3, y: 64, z: 3 });

    const r2 = await adapter.act.moveTo({ kind: "follow", entityId: 999 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.reason.kind).toBe("precondition");
  });

  it("moveTo(flee) 拉开与威胁点的距离", async () => {
    const { adapter } = createFakeAdapter({ self: { position: { x: 1, y: 64, z: 0 } } });
    const r = await adapter.act.moveTo({ kind: "flee", from: { x: 0, y: 64, z: 0 }, distance: 16 });
    expect(r.ok).toBe(true);
    const pos = adapter.world.view().self()?.position;
    expect(pos).toEqual({ x: 16, y: 64, z: 0 });
  });

  it("dig 移除方块并把同名掉落物加入背包；无方块处 dig 返回 precondition", async () => {
    const { adapter } = createFakeAdapter({
      blocks: [{ name: "oak_log", position: { x: 1, y: 64, z: 1 } }],
    });
    const r = await adapter.act.dig({ x: 1, y: 64, z: 1 });
    expect(r.ok).toBe(true);
    expect(adapter.world.view().blockAt({ x: 1, y: 64, z: 1 })).toBeNull();
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "oak_log", count: 1 }]);

    const r2 = await adapter.act.dig({ x: 9, y: 9, z: 9 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.reason.kind).toBe("precondition");
  });

  it("collectBlock 仅在显式能力开启时执行寻路、挖掘与拾取副作用", async () => {
    const pos = { x: 6, y: 12, z: 3 };
    const disabled = createFakeAdapter({ blocks: [{ name: "iron_ore", position: pos }] });
    expect(disabled.adapter.caps.has("collect-block")).toBe(false);
    const unsupported = await disabled.adapter.act.collectBlock(pos);
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error.reason.kind).toBe("unsupported");

    const enabled = createFakeAdapter({
      features: ["pathfinder", "collect-block", "offhand", "recipe-book"],
      blocks: [{ name: "iron_ore", position: pos }],
    });
    expect(enabled.adapter.caps.has("collect-block")).toBe(true);
    const collected = await enabled.adapter.act.collectBlock(pos);
    expect(collected.ok).toBe(true);
    expect(enabled.adapter.world.view().self()?.position).toEqual(pos);
    expect(enabled.adapter.world.view().blockAt(pos)).toBeNull();
    expect(enabled.adapter.world.view().inventory()?.items).toEqual([{ name: "iron_ore", count: 1 }]);
  });

  it("placeBlock 消耗物品并在 ref+face 处生成方块；没有物品则 precondition", async () => {
    const { adapter } = createFakeAdapter({
      inventory: [{ name: "cobblestone", count: 2 }],
      blocks: [{ name: "stone", position: { x: 0, y: 63, z: 0 } }],
    });
    const r = await adapter.act.placeBlock({ x: 0, y: 63, z: 0 }, { x: 0, y: 1, z: 0 }, "cobblestone");
    expect(r.ok).toBe(true);
    expect(adapter.world.view().blockAt({ x: 0, y: 64, z: 0 })?.name).toBe("cobblestone");
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "cobblestone", count: 1 }]);

    const r2 = await adapter.act.placeBlock({ x: 0, y: 63, z: 0 }, { x: 1, y: 0, z: 0 }, "dirt");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.reason).toEqual({ kind: "precondition", missing: "dirt" });
  });

  it("attack 触发 entityHurt 事件并磨损实体血量，打空实体返回 precondition", async () => {
    const { adapter, ctl } = createFakeAdapter();
    ctl.spawnEntity({ id: 5, kind: "zombie", category: "hostile", position: { x: 2, y: 64, z: 0 }, distance: 0, health: 4 });
    const events: NormalizedMcEvent[] = [];
    adapter.world.onEvent((e) => events.push(e));

    expect((await adapter.act.attack(5)).ok).toBe(true);
    expect(events).toEqual([{ kind: "entityHurt", entityId: 5, ts: 0 }]);
    // 4 血 -2 = 2，还活着
    expect(adapter.world.view().entities().find((e) => e.id === 5)?.health).toBe(2);
    expect((await adapter.act.attack(5)).ok).toBe(true); // 2-2=0 → 消失
    expect(adapter.world.view().entities()).toHaveLength(0);

    const r = await adapter.act.attack(5);
    expect(r.ok).toBe(false);
  });

  it("consume 减物品、加饱食（封顶 20）", async () => {
    const { adapter } = createFakeAdapter({
      self: { food: 15 },
      inventory: [{ name: "bread", count: 2 }],
    });
    expect((await adapter.act.consume("bread")).ok).toBe(true);
    expect(adapter.world.view().self()?.food).toBe(19);
    expect((await adapter.act.consume("bread")).ok).toBe(true);
    expect(adapter.world.view().self()?.food).toBe(20); // 封顶
    const r = await adapter.act.consume("bread"); // 吃完了
    expect(r.ok).toBe(false);
  });

  it("equip 设置 heldItem 与盔甲槽；背包没有则 precondition", async () => {
    const { adapter } = createFakeAdapter({
      inventory: [
        { name: "iron_sword", count: 1 },
        { name: "iron_helmet", count: 1 },
      ],
    });
    expect((await adapter.act.equip("iron_sword", "hand")).ok).toBe(true);
    expect((await adapter.act.equip("iron_helmet", "head")).ok).toBe(true);
    const inv = adapter.world.view().inventory();
    expect(inv?.heldItem).toEqual({ name: "iron_sword", count: 1 });
    expect(inv?.armor.head).toEqual({ name: "iron_helmet", count: 1 });

    const r = await adapter.act.equip("diamond_sword", "hand");
    expect(r.ok).toBe(false);
  });

  it("dropItem 不带 count 全丢，带 count 只丢部分；超量返回 precondition", async () => {
    const { adapter } = createFakeAdapter({ inventory: [{ name: "dirt", count: 10 }] });
    expect((await adapter.act.dropItem("dirt", 3)).ok).toBe(true);
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "dirt", count: 7 }]);
    const over = await adapter.act.dropItem("dirt", 99);
    expect(over.ok).toBe(false);
    expect((await adapter.act.dropItem("dirt")).ok).toBe(true);
    expect(adapter.world.view().inventory()?.items).toEqual([]);
  });

  it("sleep 需要床方块，成功后 isSleeping=true，wake 复位", async () => {
    const { adapter } = createFakeAdapter({
      blocks: [{ name: "red_bed", position: { x: 0, y: 64, z: 5 } }],
    });
    const noBed = await adapter.act.sleep({ x: 1, y: 1, z: 1 });
    expect(noBed.ok).toBe(false);
    expect((await adapter.act.sleep({ x: 0, y: 64, z: 5 })).ok).toBe(true);
    expect(adapter.world.view().self()?.isSleeping).toBe(true);
    expect((await adapter.act.wake()).ok).toBe(true);
    expect(adapter.world.view().self()?.isSleeping).toBe(false);
  });
});

describe("有界空间观察", () => {
  it("报告立足面、四向出口与近邻危险，不把一步上坡误判为阻塞", () => {
    const { adapter } = createFakeAdapter({
      self: { position: { x: 0, y: 64, z: 0 }, onGround: true },
      blocks: [
        { name: "stone", position: { x: 0, y: 63, z: 0 } },
        { name: "stone", position: { x: 0, y: 63, z: -1 } },
        { name: "stone", position: { x: -1, y: 64, z: 0 } },
        { name: "stone", position: { x: 1, y: 63, z: 0 } },
        { name: "stone", position: { x: 1, y: 64, z: 0 } },
        { name: "stone", position: { x: 1, y: 65, z: 0 } },
        { name: "stone", position: { x: 1, y: 66, z: 0 } },
        { name: "stone", position: { x: 0, y: 63, z: 1 } },
        { name: "lava", position: { x: 0, y: 64, z: 1 } },
      ],
    });

    const observed = adapter.world.view().spatialContext(2);
    expect(observed).not.toBeNull();
    expect(adapter.world.view().spatialContext(0)?.radius).toBe(1);
    expect(adapter.world.view().spatialContext(99)?.radius).toBe(4);
    expect(adapter.world.view().spatialContext(Number.NaN)?.radius).toBe(2);
    expect(adapter.world.view().spatialContext(Number.POSITIVE_INFINITY)?.radius).toBe(2);
    expect(observed?.bodyClearance).toBe("yes");
    expect(observed?.supportBlock?.name).toBe("stone");
    expect(observed?.exits.find((exit) => exit.direction === "north")).toMatchObject({
      step: "level",
      safe: "yes",
    });
    expect(observed?.exits.find((exit) => exit.direction === "west")).toMatchObject({
      step: "up",
      safe: "yes",
    });
    expect(observed?.exits.find((exit) => exit.direction === "east")?.safe).toBe("no");
    expect(observed?.exits.find((exit) => exit.direction === "south")).toMatchObject({
      safe: "no",
      hazard: { kind: "lava" },
    });
    expect(observed?.hazards[0]).toMatchObject({ kind: "lava" });
  });

  it("不会把栅栏或墙等高碰撞方块误判为普通台阶", () => {
    const { adapter } = createFakeAdapter({
      self: { position: { x: 0, y: 64, z: 0 }, onGround: true },
      blocks: [
        { name: "stone", position: { x: 0, y: 63, z: 0 } },
        { name: "oak_fence", position: { x: -1, y: 64, z: 0 } },
      ],
    });

    const west = adapter
      .world.view()
      .spatialContext(1)
      ?.exits.find((exit) => exit.direction === "west");
    expect(west?.safe).toBe("no");
  });

  it("目标检查区分遮挡、超距和目标不存在", () => {
    const { adapter, ctl } = createFakeAdapter({
      self: { position: { x: 0, y: 64, z: 0 } },
      blocks: [
        { name: "stone", position: { x: 0, y: 64, z: 3 } },
        { name: "cobblestone", position: { x: 0, y: 65, z: 1 } },
        { name: "iron_ore", position: { x: 0, y: 64, z: 8 } },
      ],
    });
    const view = adapter.world.view();

    expect(view.inspectTarget({ x: 0, y: 64, z: 3 }, "block")).toMatchObject({
      targetExists: "yes",
      withinReach: "yes",
      lineOfSight: "blocked",
      interactableNow: "no",
      blocker: { name: "cobblestone" },
    });

    ctl.removeBlock({ x: 0, y: 65, z: 1 });
    expect(view.inspectTarget({ x: 0, y: 64, z: 3 }, "block")).toMatchObject({
      lineOfSight: "clear",
      interactableNow: "yes",
    });
    expect(view.inspectTarget({ x: 0, y: 64, z: 8 }, "block")).toMatchObject({
      targetExists: "yes",
      withinReach: "no",
      interactableNow: "no",
    });
    expect(view.inspectTarget({ x: 4, y: 64, z: 0 }, "block")).toMatchObject({
      targetExists: "no",
      interactableNow: "no",
    });

    ctl.forceDisconnect("测试断线");
    expect(view.spatialContext()).toBeNull();
    expect(view.inspectTarget({ x: 0, y: 64, z: 3 }, "block")).toBeNull();
  });

  it("纯坐标实体保持未知，带实体 ID 时核验存在与消失", () => {
    const { adapter, ctl } = createFakeAdapter({
      self: { position: { x: 0, y: 64, z: 0 } },
      entities: [
        {
          id: 7,
          kind: "cow",
          category: "passive",
          position: { x: 1, y: 64, z: 0 },
          distance: 1,
        },
      ],
    });

    expect(adapter.world.view().inspectTarget({ x: 1, y: 64, z: 0 }, "entity")).toMatchObject({
      targetExists: "unknown",
      withinReach: "yes",
      interactableNow: "unknown",
    });
    expect(adapter.world.view().inspectTarget({ x: 1, y: 64, z: 0 }, "entity", 7)).toMatchObject({
      targetExists: "yes",
      withinReach: "yes",
      interactableNow: "yes",
    });
    ctl.despawnEntity(7);
    expect(adapter.world.view().inspectTarget({ x: 1, y: 64, z: 0 }, "entity", 7)).toMatchObject({
      targetExists: "no",
      interactableNow: "no",
    });
  });
});

describe("craft / smelt", () => {
  it("未注入配方表：每次模拟合成增加一个产物且不扣材料（聚焦流程模式）", async () => {
    const { adapter } = createFakeAdapter();
    expect((await adapter.act.craft("stick", 1)).ok).toBe(true);
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "stick", count: 1 }]);
  });

  it("注入配方表：按配方增减物品；缺料与缺配方返回 precondition", async () => {
    const { adapter } = createFakeAdapter(
      { inventory: [{ name: "oak_planks", count: 2 }] },
      {
        recipes: [
          { result: { name: "stick", count: 4 }, ingredients: [{ name: "oak_planks", count: 2 }] },
        ],
      },
    );
    expect((await adapter.act.craft("stick", 1)).ok).toBe(true);
    const items = adapter.world.view().inventory()?.items;
    expect(items).toEqual([{ name: "stick", count: 4 }]); // 木板耗尽

    const noMats = await adapter.act.craft("stick", 1);
    expect(noMats.ok).toBe(false);
    if (!noMats.ok) expect(noMats.error.reason.kind).toBe("precondition");

    const noRecipe = await adapter.act.craft("iron_pickaxe", 1);
    expect(noRecipe.ok).toBe(false);
    if (!noRecipe.ok) expect(noRecipe.error.reason).toEqual({ kind: "precondition", missing: "recipe:iron_pickaxe" });
  });

  it("requiresTable 配方缺工作台参数时返回 precondition:crafting_table", async () => {
    const { adapter, ctl } = createFakeAdapter({ inventory: [{ name: "oak_planks", count: 8 }] });
    ctl.setRecipes([
      {
        result: { name: "chest", count: 1 },
        ingredients: [{ name: "oak_planks", count: 8 }],
        requiresTable: true,
      },
    ]);
    const noTable = await adapter.act.craft("chest", 1);
    expect(noTable.ok).toBe(false);
    if (!noTable.ok) expect(noTable.error.reason).toEqual({ kind: "precondition", missing: "crafting_table" });

    const withTable = await adapter.act.craft("chest", 1, { craftingTable: { x: 0, y: 64, z: 1 } });
    expect(withTable.ok).toBe(true);
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "chest", count: 1 }]);
  });

  it("smelt 需要熔炉方块，消耗输入与燃料、产出熔炼物", async () => {
    const { adapter } = createFakeAdapter({
      inventory: [
        { name: "raw_iron", count: 3 },
        { name: "coal", count: 2 },
      ],
      blocks: [{ name: "furnace", position: { x: 0, y: 64, z: 2 } }],
    });
    const noFurnace = await adapter.act.smelt("raw_iron", 3, { x: 5, y: 5, z: 5 }, "coal");
    expect(noFurnace.ok).toBe(false);

    const r = await adapter.act.smelt("raw_iron", 3, { x: 0, y: 64, z: 2 }, "coal");
    expect(r.ok).toBe(true);
    const items = adapter.world.view().inventory()?.items;
    expect(items).toContainEqual({ name: "iron_ingot", count: 3 });
    expect(items).toContainEqual({ name: "coal", count: 1 });
    expect(items?.find((i) => i.name === "raw_iron")).toBeUndefined();
  });
});

describe("容器转移", () => {
  it("openContainer + deposit/withdraw 在背包与容器间转移；close 后拒绝操作", async () => {
    const { adapter, ctl } = createFakeAdapter({ inventory: [{ name: "iron_ingot", count: 10 }] });
    ctl.setContainer({ x: 0, y: 64, z: 3 }, [{ name: "bread", count: 5 }]);

    const opened = await adapter.act.openContainer({ x: 0, y: 64, z: 3 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const box = opened.value;
    expect(box.list()).toEqual([{ name: "bread", count: 5 }]);

    expect((await box.deposit("iron_ingot", 4)).ok).toBe(true);
    expect((await box.withdraw("bread", 2)).ok).toBe(true);
    expect(ctl.containerItems({ x: 0, y: 64, z: 3 })).toEqual([
      { name: "bread", count: 3 },
      { name: "iron_ingot", count: 4 },
    ]);
    const inv = adapter.world.view().inventory()?.items;
    expect(inv).toContainEqual({ name: "iron_ingot", count: 6 });
    expect(inv).toContainEqual({ name: "bread", count: 2 });

    // 超量取出 → precondition
    const over = await box.withdraw("bread", 99);
    expect(over.ok).toBe(false);

    await box.close();
    const afterClose = await box.deposit("iron_ingot", 1);
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) expect(afterClose.error.reason).toEqual({ kind: "precondition", missing: "container-open" });
  });

  it("openContainer 在既无容器也无方块处返回 precondition", async () => {
    const { adapter } = createFakeAdapter();
    const r = await adapter.act.openContainer({ x: 9, y: 9, z: 9 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason.kind).toBe("precondition");
  });
});

describe("failNext / delayNext / 中断", () => {
  it("failNext 只让下一次该动作失败，注入的失败原样返回，后续恢复成功", async () => {
    const { adapter, ctl } = createFakeAdapter({
      blocks: [
        { name: "stone", position: { x: 1, y: 1, z: 1 } },
        { name: "stone", position: { x: 2, y: 2, z: 2 } },
      ],
    });
    ctl.failNext("dig", failInjected);
    const r1 = await adapter.act.dig({ x: 1, y: 1, z: 1 });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toEqual(failInjected);
    // 注入失败时副作用不发生
    expect(adapter.world.view().blockAt({ x: 1, y: 1, z: 1 })?.name).toBe("stone");

    const r2 = await adapter.act.dig({ x: 2, y: 2, z: 2 });
    expect(r2.ok).toBe(true);
  });

  it("failNext 对不同动作名独立生效", async () => {
    const { adapter, ctl } = createFakeAdapter({
      blocks: [{ name: "stone", position: { x: 1, y: 1, z: 1 } }],
    });
    ctl.failNext("moveTo", failInjected);
    expect((await adapter.act.dig({ x: 1, y: 1, z: 1 })).ok).toBe(true);
    const r = await adapter.act.moveTo({ kind: "pos", pos: { x: 5, y: 64, z: 5 } });
    expect(r.ok).toBe(false);
  });

  it("delayNext：动作挂起直到 tick 推进到虚拟到点，副作用在结算时才发生", async () => {
    const { adapter, ctl } = createFakeAdapter({
      blocks: [{ name: "iron_ore", position: { x: 4, y: 12, z: 4 } }],
    });
    ctl.delayNext("dig", 500);
    let settled = false;
    const p = adapter.act.dig({ x: 4, y: 12, z: 4 }).then((r) => {
      settled = true;
      return r;
    });

    ctl.tick(499);
    await flush();
    expect(settled).toBe(false);
    expect(adapter.world.view().blockAt({ x: 4, y: 12, z: 4 })?.name).toBe("iron_ore"); // 副作用未发生

    ctl.tick(1); // 到点
    const r = await p;
    expect(r.ok).toBe(true);
    expect(adapter.world.view().blockAt({ x: 4, y: 12, z: 4 })).toBeNull();
    expect(adapter.world.view().inventory()?.items).toEqual([{ name: "iron_ore", count: 1 }]);
  });

  it("delayNext + timeoutMs：虚拟时间先到超时点则返回 timeout 失败且副作用不发生", async () => {
    const { adapter, ctl } = createFakeAdapter({
      blocks: [{ name: "stone", position: { x: 1, y: 1, z: 1 } }],
    });
    ctl.delayNext("dig", 1000);
    const p = adapter.act.dig({ x: 1, y: 1, z: 1 }, { timeoutMs: 300 });
    ctl.tick(300);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toEqual({ kind: "timeout" });
    expect(adapter.world.view().blockAt({ x: 1, y: 1, z: 1 })?.name).toBe("stone");
  });

  it("delayNext 与 failNext 叠加：延迟到点后返回注入的失败", async () => {
    const { adapter, ctl } = createFakeAdapter();
    ctl.failNext("moveTo", failInjected);
    ctl.delayNext("moveTo", 200);
    const p = adapter.act.moveTo({ kind: "pos", pos: { x: 1, y: 1, z: 1 } });
    ctl.tick(200);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toEqual(failInjected);
  });

  it("AbortSignal 中断挂起动作：返回 unknown/aborted 且副作用不发生", async () => {
    const { adapter, ctl } = createFakeAdapter({
      blocks: [{ name: "stone", position: { x: 1, y: 1, z: 1 } }],
    });
    ctl.delayNext("dig", 1000);
    const ac = new AbortController();
    const p = adapter.act.dig({ x: 1, y: 1, z: 1 }, { signal: ac.signal });
    ac.abort();
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toEqual({ kind: "unknown", detail: "aborted" });
    expect(adapter.world.view().blockAt({ x: 1, y: 1, z: 1 })?.name).toBe("stone");
  });

  it("已 abort 的 signal：动作立即返回 aborted", async () => {
    const { adapter } = createFakeAdapter();
    const ac = new AbortController();
    ac.abort();
    const r = await adapter.act.moveTo({ kind: "pos", pos: { x: 1, y: 1, z: 1 } }, { signal: ac.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toEqual({ kind: "unknown", detail: "aborted" });
  });

  it("stopAll 立即中断所有挂起动作（急停语义）", async () => {
    const { adapter, ctl } = createFakeAdapter();
    ctl.delayNext("moveTo", 5000);
    ctl.delayNext("dig", 5000);
    const p1 = adapter.act.moveTo({ kind: "pos", pos: { x: 1, y: 1, z: 1 } });
    const p2 = adapter.act.dig({ x: 2, y: 2, z: 2 });
    await adapter.act.stopAll();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (!r1.ok) expect(r1.error.reason).toEqual({ kind: "unknown", detail: "aborted" });
    if (!r2.ok) expect(r2.error.reason).toEqual({ kind: "unknown", detail: "aborted" });
  });
});

describe("状态批（onState）", () => {
  it("连接时先发布首个完整状态批，再通知 connected", async () => {
    const { adapter } = createFakeAdapter({ inventory: [{ name: "cobblestone", count: 8 }] });
    const batches: WorldStateBatch[] = [];
    let batchesSeenAtConnected = -1;
    adapter.world.onState((batch) => batches.push(batch));
    adapter.lifecycle.onConnected(() => {
      batchesSeenAtConnected = batches.length;
    });

    await adapter.lifecycle.disconnect();
    const result = await adapter.lifecycle.connect({
      host: "127.0.0.1",
      port: 25565,
      username: "test",
      auth: "offline",
      version: "1.21.1",
    });

    expect(result.ok).toBe(true);
    expect(batchesSeenAtConnected).toBe(1);
    expect(batches[0]?.inventory?.items).toEqual([{ name: "cobblestone", count: 8 }]);
  });

  it("tick 发布全量批：seq 递增、ts 随虚拟时间推进、内容齐全", () => {
    const { adapter, ctl } = createFakeAdapter({
      self: { health: 18 },
      inventory: [{ name: "bread", count: 3 }],
      entities: [{ id: 1, kind: "cow", category: "passive", position: { x: 4, y: 64, z: 0 }, distance: 0 }],
    });
    const batches: WorldStateBatch[] = [];
    adapter.world.onState((b) => batches.push(b));

    ctl.tick(250);
    ctl.tick(250);
    expect(batches).toHaveLength(2);
    expect(batches.map((b) => b.seq)).toEqual([1, 2]);
    expect(batches.map((b) => b.ts)).toEqual([250, 500]);

    const b = batches[1];
    expect(b?.self?.health).toBe(18);
    expect(b?.inventory?.items).toEqual([{ name: "bread", count: 3 }]);
    expect(b?.env?.dimension).toBe("overworld");
    expect(b?.entities).toHaveLength(1);
    expect(b?.entities?.[0]?.distance).toBe(4); // distance 按当前自身位置重算
  });

  it("批内容反映最新世界变更；退订后不再收到", () => {
    const { adapter, ctl } = createFakeAdapter();
    const batches: WorldStateBatch[] = [];
    const unsub = adapter.world.onState((b) => batches.push(b));

    ctl.setSelf({ health: 5 });
    ctl.setEnv({ weather: "thunder", phase: "night" });
    ctl.tick();
    expect(batches[0]?.self?.health).toBe(5);
    expect(batches[0]?.env?.weather).toBe("thunder");

    unsub();
    ctl.tick(100);
    expect(batches).toHaveLength(1);
  });
});

describe("事件注入与生命周期", () => {
  it("incomingChat 同时走 onEvent(chat) 与 chat.onMessage", () => {
    const { adapter, ctl } = createFakeAdapter();
    const events: NormalizedMcEvent[] = [];
    const msgs: Array<{ username: string; text: string; ts: number }> = [];
    adapter.world.onEvent((e) => events.push(e));
    adapter.chat.onMessage((m) => msgs.push(m));

    ctl.tick(1000);
    ctl.incomingChat("Alice", "你好");
    expect(events).toEqual([{ kind: "chat", username: "Alice", text: "你好", ts: 1000 }]);
    expect(msgs).toEqual([{ username: "Alice", text: "你好", ts: 1000 }]);
  });

  it("forceKick / forceDisconnect 更新状态并触发生命周期回调与归一化事件", () => {
    const { adapter, ctl } = createFakeAdapter();
    const events: NormalizedMcEvent[] = [];
    const kicked: string[] = [];
    const ended: Array<string | undefined> = [];
    adapter.world.onEvent((e) => events.push(e));
    adapter.lifecycle.onKicked((r) => kicked.push(r));
    adapter.lifecycle.onEnd((r) => ended.push(r));

    expect(adapter.lifecycle.status()).toBe("connected");
    ctl.forceKick("你被管理员踢出");
    expect(adapter.lifecycle.status()).toBe("kicked");
    expect(kicked).toEqual(["你被管理员踢出"]);

    ctl.forceDisconnect("网络断开");
    expect(adapter.lifecycle.status()).toBe("disconnected");
    expect(ended).toEqual(["网络断开"]);

    expect(events).toEqual([
      { kind: "kicked", reason: "你被管理员踢出", ts: 0 },
      { kind: "disconnected", reason: "网络断开", ts: 0 },
    ]);
  });

  it("damageSelf 扣血发 health 事件，扣到 0 追加 death 事件", () => {
    const { adapter, ctl } = createFakeAdapter({ self: { health: 6, position: { x: 1, y: 2, z: 3 } } });
    const events: NormalizedMcEvent[] = [];
    adapter.world.onEvent((e) => events.push(e));

    ctl.damageSelf(4);
    expect(events).toEqual([{ kind: "health", health: 2, food: 20, ts: 0 }]);
    ctl.damageSelf(5);
    expect(events).toHaveLength(3);
    expect(events[1]).toEqual({ kind: "health", health: 0, food: 20, ts: 0 });
    expect(events[2]).toEqual({ kind: "death", ts: 0, deathPosition: { x: 1, y: 2, z: 3 } });
  });

  it("say/command 记录 actionLog 且可被 failNext 注入失败", async () => {
    const { adapter, ctl } = createFakeAdapter();
    const r1 = await adapter.chat.say("hello");
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.value.echoed).toBe("hello");

    ctl.failNext("say", failInjected);
    const r2 = await adapter.chat.say("boom");
    expect(r2.ok).toBe(false);

    const r3 = await adapter.chat.command("/time set day");
    expect(r3.ok).toBe(true);
    expect(ctl.actionLog().map((l) => l.action)).toEqual(["say", "say", "command"]);
  });
});

describe("视图查询与 pathProbe", () => {
  it("findBlocks 按距离排序、受 maxDist/count 约束；blockAt 精确查询", () => {
    const { adapter } = createFakeAdapter({
      self: { position: { x: 0, y: 64, z: 0 } },
      blocks: [
        { name: "oak_log", position: { x: 30, y: 64, z: 0 } },
        { name: "oak_log", position: { x: 2, y: 64, z: 0 } },
        { name: "oak_log", position: { x: 500, y: 64, z: 0 } }, // 超 maxDist
        { name: "stone", position: { x: 1, y: 64, z: 0 } }, // 名称不匹配
      ],
    });
    const v = adapter.world.view();
    const found = v.findBlocks(["oak_log"], { maxDist: 100, count: 10 });
    expect(found.map((b) => b.position.x)).toEqual([2, 30]);
    expect(v.findBlocks(["oak_log"], { maxDist: 100, count: 1 })).toHaveLength(1);
    expect(v.blockAt({ x: 1, y: 64, z: 0 })?.name).toBe("stone");
    expect(v.isChunkLoaded({ x: 9999, y: 0, z: 9999 })).toBe(true);
  });

  it("pathProbe：距离 <200 → reachable，否则 unknown", async () => {
    const { adapter } = createFakeAdapter({ self: { position: { x: 0, y: 64, z: 0 } } });
    const v = adapter.world.view();
    await expect(v.pathProbe({ x: 100, y: 64, z: 0 }, 50)).resolves.toBe("reachable");
    await expect(v.pathProbe({ x: 500, y: 64, z: 0 }, 50)).resolves.toBe("unknown");
  });

  it("caps：pathfinder 可用、villager-trade 不可用、版本为 1.21.1", () => {
    const { adapter } = createFakeAdapter();
    expect(adapter.caps.has("pathfinder")).toBe(true);
    expect(adapter.caps.has("collect-block")).toBe(false);
    expect(adapter.caps.has("villager-trade")).toBe(false);
    expect(adapter.caps.mcVersion()).toBe("1.21.1");
  });

  it("默认世界设置合理：hp20/food20/overworld/survival/connected", () => {
    const { adapter } = createFakeAdapter();
    const self = adapter.world.view().self();
    expect(self?.health).toBe(20);
    expect(self?.food).toBe(20);
    expect(self?.dimension).toBe("overworld");
    expect(self?.gameMode).toBe("survival");
    expect(adapter.lifecycle.status()).toBe("connected");
    expect(adapter.world.view().inventory()?.freeSlots).toBe(36);
  });
});
