/**
 * M1 内置技能测试（docs/05 · 5.5/5.8）：真实 game-data 配方接地 + FakeAdapter 世界编排。
 * 覆盖：craft 反幻觉闸（不存在物品/无配方/缺料清单/工作台）、执行后核验（背包增减量）、
 * gather/mine 采集与 resource-depleted、survive.eat 食物核验、store 存取往返、
 * nav 移动与失败映射、上浮/flee/retreat、collect.drops、注册表全量注册。
 */
import { describe, expect, it } from "vitest";
import { err, ok, type ActFailure } from "@voxmind/core";
import { BUILTIN_SKILL_NAMES, createSkillRegistry, registerBuiltinSkills } from "@voxmind/skills";
import { createRig } from "./helpers";

const actionNames = (rig: ReturnType<typeof createRig>): string[] =>
  rig.handle.ctl.actionLog().map((l) => l.action);

describe("registerBuiltinSkills", () => {
  it("注册全部内置技能，描述与 JSON schema 齐备；重复注册抛错", () => {
    const registry = createSkillRegistry();
    registerBuiltinSkills(registry);
    const list = registry.list();
    expect(list.map((d) => d.name)).toEqual([...BUILTIN_SKILL_NAMES]);
    for (const d of list) {
      expect(d.description.length).toBeGreaterThan(5);
      expect(d.argsJsonSchema["type"]).toBe("object");
    }
    expect(() => registerBuiltinSkills(registry)).toThrow(/already registered/);
  });
});

describe("通用原子交互", () => {
  it("block.interact 与指定方块交互一次，不自动移动", async () => {
    const position = { x: 2, y: 64, z: 0 };
    const rig = createRig({ world: { blocks: [{ name: "lever", position }] } });
    const result = await rig.engine.invoke("block.interact", { position });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["activateBlock"]);
  });

  it("block.interact 拒绝把激活动作伪装成原木采集", async () => {
    const position = { x: 2, y: 64, z: 0 };
    const rig = createRig({ world: { blocks: [{ name: "oak_log", position }] } });
    const result = await rig.engine.invoke("block.interact", { position });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("use-gather.wood:oak_log");
    } else {
      expect.fail(`expected precondition failure, got ${JSON.stringify(result)}`);
    }
    expect(actionNames(rig)).toEqual([]);
  });

  it("block.interact 拒绝用可放置方块交互，并指向 place.block", async () => {
    const position = { x: 2, y: 64, z: 0 };
    const rig = createRig({
      world: {
        inventory: [{ name: "crafting_table", count: 1 }],
        blocks: [{ name: "grass_block", position }],
      },
    });
    const result = await rig.engine.invoke("block.interact", {
      position,
      item: "crafting_table",
    });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("use-place.block:crafting_table");
    } else {
      expect.fail(`expected precondition failure, got ${JSON.stringify(result)}`);
    }
    expect(actionNames(rig)).toEqual([]);
  });

  it("entity.interact 可装备指定物品后与实体交互", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "shears", count: 1 }],
        entities: [
          { id: 12, kind: "sheep", category: "passive", position: { x: 2, y: 64, z: 0 }, distance: 2 },
        ],
      },
    });
    const result = await rig.engine.invoke("entity.interact", { entityId: 12, item: "shears" });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["equip", "activateEntity"]);
  });

  it("实体超出触及范围时返回距离事实，不自动靠近", async () => {
    const rig = createRig({
      world: {
        entities: [
          { id: 13, kind: "cow", category: "passive", position: { x: 5, y: 64, z: 0 }, distance: 5 },
        ],
      },
    });
    const result = await rig.engine.invoke("entity.interact", { entityId: 13 });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "out-of-range") {
      expect(result.reason).toMatchObject({ distance: 5, maxDistance: 3 });
    } else {
      expect.fail(`expected out-of-range, got ${JSON.stringify(result)}`);
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("目标实体不存在时返回 target-missing", async () => {
    const rig = createRig();
    const result = await rig.engine.invoke("combat.attack", { entityId: 404 });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "target-missing") {
      expect(result.reason.target).toBe("entity:404");
    } else {
      expect.fail(`expected target-missing, got ${JSON.stringify(result)}`);
    }
  });

  it("combat.attack 只攻击指定实体一次", async () => {
    const rig = createRig({
      world: {
        entities: [
          { id: 14, kind: "zombie", category: "hostile", position: { x: 2, y: 64, z: 0 }, distance: 2 },
        ],
      },
    });
    const result = await rig.engine.invoke("combat.attack", { entityId: 14 });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["attack"]);
  });

  it("combat.engage 会装备武器、追近并完成有界反击", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "iron_sword", count: 1 }],
        entities: [
          {
            id: 15,
            kind: "zombie",
            category: "hostile",
            position: { x: 5, y: 64, z: 0 },
            distance: 5,
            health: 2,
          },
        ],
      },
    });
    const result = await rig.engine.invoke("combat.engage", {
      entityId: 15,
      item: "iron_sword",
      minHealth: 10,
      maxHostiles: 1,
      maxAttacks: 2,
    });
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.value).toEqual({ entityId: 15, attacks: 1, resolved: true });
    }
    expect(actionNames(rig)).toEqual(["equip", "moveTo", "attack"]);
  });

  it("combat.engage 对当前无法安全处理的敌种直接拒绝，不冒充完整 PvP", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "iron_sword", count: 1 }],
        entities: [
          { id: 16, kind: "creeper", category: "hostile", position: { x: 2, y: 64, z: 0 }, distance: 2 },
        ],
      },
    });
    const result = await rig.engine.invoke("combat.engage", {
      entityId: 16,
      item: "iron_sword",
      minHealth: 10,
      maxHostiles: 1,
      maxAttacks: 2,
    });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("unsupported-combat:creeper");
    } else {
      expect.fail(`expected precondition failure, got ${JSON.stringify(result)}`);
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("combat.engage 在战斗中生命跌破脱战线时停止攻击并撤退", async () => {
    let attacked = false;
    const rig = createRig({
      world: {
        inventory: [{ name: "iron_sword", count: 1 }],
        entities: [
          { id: 17, kind: "zombie", category: "hostile", position: { x: 2, y: 64, z: 0 }, distance: 2, health: 20 },
        ],
      },
      actWrap: (act, handle) => ({
        ...act,
        async attack(entityId, opts) {
          const result = await act.attack(entityId, opts);
          if (result.ok && !attacked) {
            attacked = true;
            handle.ctl.setSelf({ health: 8 });
          }
          return result;
        },
      }),
    });
    const result = await rig.engine.invoke("combat.engage", {
      entityId: 17,
      item: "iron_sword",
      minHealth: 10,
      maxHostiles: 1,
      maxAttacks: 3,
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.reason.kind).toBe("interrupted-by-threat");
    }
    expect(actionNames(rig)).toEqual(["equip", "attack", "moveTo"]);
  });

  it("combat.engage 在追近途中受伤时不再攻击并撤退", async () => {
    let approached = false;
    const rig = createRig({
      world: {
        inventory: [{ name: "iron_sword", count: 1 }],
        entities: [
          { id: 18, kind: "zombie", category: "hostile", position: { x: 5, y: 64, z: 0 }, distance: 5, health: 20 },
        ],
      },
      actWrap: (act, handle) => ({
        ...act,
        async moveTo(goal, opts) {
          const result = await act.moveTo(goal, opts);
          if (result.ok && goal.kind === "follow" && !approached) {
            approached = true;
            handle.ctl.setSelf({ health: 8 });
          }
          return result;
        },
      }),
    });
    const result = await rig.engine.invoke("combat.engage", {
      entityId: 18,
      item: "iron_sword",
      minHealth: 10,
      maxHostiles: 1,
      maxAttacks: 3,
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.reason.kind).toBe("interrupted-by-threat");
    }
    expect(actionNames(rig)).toEqual(["equip", "moveTo", "moveTo"]);
  });

  it("item.use 可装备到副手后使用一次", async () => {
    const rig = createRig({ world: { inventory: [{ name: "shield", count: 1 }] } });
    const result = await rig.engine.invoke("item.use", { item: "shield", hand: "off-hand" });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["equip", "useItem"]);
  });

  it("item.use 缺少物品参数时明确失败且不执行动作", async () => {
    const rig = createRig();
    const result = await rig.engine.invoke("item.use", {});
    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.reason.kind).toBe("precondition");
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });
});

describe("craft.item（接地闸 + 核验）", () => {
  it("不存在的物品 'generator' 被前置拒绝，不执行任何动作", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("craft.item", { item: "generator", count: 1 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("unknown-item:generator");
    } else {
      expect.fail(`expected precondition failure, got ${JSON.stringify(r)}`);
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("存在但无配方的物品（ender_pearl）→ precondition no-recipe", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("craft.item", { item: "ender_pearl" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("no-recipe:ender_pearl");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("缺料时列出缺料清单（真实配方推导）", async () => {
    const rig = createRig({
      world: { blocks: [{ name: "crafting_table", position: { x: 1, y: 64, z: 1 } }] },
    });
    const r = await rig.engine.invoke("craft.item", { item: "wooden_pickaxe", count: 1 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toMatch(/^missing:/);
      expect(r.reason.missing).toContain("stick x2"); // 全部木镐配方都需要 2 根木棍
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("免工作台配方（torch）成功合成并核验背包增量", async () => {
    const rig = createRig({
      world: { inventory: [{ name: "coal", count: 1 }, { name: "stick", count: 1 }] },
      fake: { recipes: [{ result: { name: "torch", count: 4 }, ingredients: [{ name: "coal", count: 1 }, { name: "stick", count: 1 }] }] },
    });
    const r = await rig.engine.invoke("craft.item", { item: "torch", count: 4 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ crafted: 4 });
    const inv = rig.handle.adapter.world.view().inventory()?.items ?? [];
    expect(inv).toEqual([{ name: "torch", count: 4 }]); // 原料消耗、产物入包
    expect(rig.handle.ctl.actionLog().find((entry) => entry.action === "craft")?.args).toMatchObject({
      itemName: "torch",
      crafts: 1,
    });
  });

  it("目标数量不是单次产量整数倍时，仅执行满足目标所需的配方次数", async () => {
    const rig = createRig({
      world: { inventory: [{ name: "oak_log", count: 2 }] },
      fake: {
        recipes: [
          {
            result: { name: "oak_planks", count: 4 },
            ingredients: [{ name: "oak_log", count: 1 }],
          },
        ],
      },
    });

    const r = await rig.engine.invoke("craft.item", { item: "oak_planks", count: 5 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ crafted: 8 });
    expect(rig.handle.ctl.actionLog().find((entry) => entry.action === "craft")?.args).toMatchObject({
      itemName: "oak_planks",
      crafts: 2,
    });
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([{ name: "oak_planks", count: 8 }]);
  });

  it("requiresTable 配方无工作台 → precondition crafting_table", async () => {
    const rig = createRig({
      world: { inventory: [{ name: "oak_planks", count: 3 }, { name: "stick", count: 2 }] },
    });
    const r = await rig.engine.invoke("craft.item", { item: "wooden_pickaxe" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("crafting_table");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("requiresTable 配方：先走到工作台再合成，核验产物", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "oak_planks", count: 3 }, { name: "stick", count: 2 }],
        blocks: [{ name: "crafting_table", position: { x: 3, y: 64, z: 0 } }],
      },
      fake: {
        recipes: [
          {
            result: { name: "wooden_pickaxe", count: 1 },
            ingredients: [{ name: "oak_planks", count: 3 }, { name: "stick", count: 2 }],
            requiresTable: true,
          },
        ],
      },
    });
    const r = await rig.engine.invoke("craft.item", { item: "wooden_pickaxe", count: 1 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ crafted: 1 });
    expect(actionNames(rig)).toEqual(["moveTo", "craft"]);
    const craftArgs = rig.handle.ctl.actionLog()[1]?.args as { craftingTable?: unknown };
    expect(craftArgs.craftingTable).toEqual({ x: 3, y: 64, z: 0 });
  });

  it("服务器延迟同步合成结果时在有限窗口内等待背包增量", async () => {
    const rig = createRig({
      world: { inventory: [{ name: "oak_log", count: 1 }] },
      fake: {
        recipes: [
          {
            result: { name: "oak_planks", count: 4 },
            ingredients: [{ name: "oak_log", count: 1 }],
          },
        ],
      },
      actWrap: (act, handle) => ({
        ...act,
        async craft(itemName, crafts, opts) {
          const result = await act.craft(itemName, crafts, opts);
          if (!result.ok) return result;
          const synced = handle.adapter.world.view().inventory()?.items ?? [];
          handle.ctl.setInventory([]);
          setTimeout(() => {
            handle.ctl.setInventory(synced);
          }, 20);
          return result;
        },
      }),
    });

    const r = await rig.engine.invoke("craft.item", { item: "oak_planks", count: 4 });
    expect(r.status).toBe("success");
    expect(rig.handle.adapter.world.view().inventory()?.items).toContainEqual({
      name: "oak_planks",
      count: 4,
    });
  });
});

describe("gather.wood", () => {
  it("逐棵砍树直到达标，核验背包原木增量", async () => {
    const rig = createRig({
      world: {
        blocks: [
          { name: "oak_log", position: { x: 2, y: 64, z: 0 } },
          { name: "birch_log", position: { x: 5, y: 64, z: 0 } },
        ],
      },
    });
    const r = await rig.engine.invoke("gather.wood", { count: 2 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ gathered: 2 });
    const inv = rig.handle.adapter.world.view().inventory()?.items ?? [];
    expect(inv).toContainEqual({ name: "oak_log", count: 1 });
    expect(inv).toContainEqual({ name: "birch_log", count: 1 });
    expect(actionNames(rig).filter((a) => a === "dig")).toHaveLength(2);
    const move = rig.handle.ctl.actionLog().find((entry) => entry.action === "moveTo");
    expect(move?.args).toMatchObject({
      goal: { kind: "block-reach", reach: 5 },
    });
    // 有进度上报
    expect(rig.skillEvents.some((e) => e.type === "skill.progress")).toBe(true);
  });

  it("服务器延迟同步掉落物时在有限窗口内等待背包增量", async () => {
    const rig = createRig({
      world: {
        blocks: [{ name: "oak_log", position: { x: 2, y: 64, z: 0 } }],
      },
      actWrap: (act, handle) => ({
        ...act,
        async dig(pos, opts) {
          const result = await act.dig(pos, opts);
          if (!result.ok) return result;
          handle.ctl.setInventory([]);
          setTimeout(() => {
            handle.ctl.setInventory([{ name: "oak_log", count: 1 }]);
          }, 20);
          return ok({});
        },
      }),
    });

    const r = await rig.engine.invoke("gather.wood", { count: 1 });
    expect(r.status).toBe("success");
    expect(rig.handle.adapter.world.view().inventory()?.items).toContainEqual({
      name: "oak_log",
      count: 1,
    });
  });

  it("远距离挖掘未拾取时主动走到树干脚下收集掉落物", async () => {
    let dug = false;
    const rig = createRig({
      world: {
        blocks: [{ name: "oak_log", position: { x: 4, y: 66, z: 0 } }],
      },
      actWrap: (act, handle) => ({
        ...act,
        async dig(pos, opts) {
          const result = await act.dig(pos, opts);
          if (result.ok) {
            dug = true;
            handle.ctl.setInventory([]);
          }
          return result;
        },
        async moveTo(goal, opts) {
          const result = await act.moveTo(goal, opts);
          if (result.ok && dug) handle.ctl.setInventory([{ name: "oak_log", count: 1 }]);
          return result;
        },
      }),
    });

    const result = await rig.engine.invoke("gather.wood", { count: 1 });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["moveTo", "dig", "moveTo"]);
    expect(rig.handle.ctl.actionLog()[2]?.args).toMatchObject({
      goal: { kind: "pos", range: 0 },
    });
  });

  it("附近没有树 → resource-depleted", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("gather.wood", { count: 1 });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason.kind).toBe("resource-depleted");
  });

  it("采到一半资源耗尽 → resource-depleted 并如实报告进度", async () => {
    const rig = createRig({
      world: { blocks: [{ name: "oak_log", position: { x: 2, y: 64, z: 0 } }] },
    });
    const r = await rig.engine.invoke("gather.wood", { count: 3 });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason.kind).toBe("resource-depleted");
      expect(r.observations).toContain("1/3");
    }
  });
});

describe("mine.block", () => {
  it("未知方块名 → precondition unknown-item，不执行动作", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("mine.block", { block: "floating_rock", count: 1 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("unknown-block:floating_rock");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("定向挖掘并核验背包掉落物增量", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
        blocks: [
          { name: "stone", position: { x: 1, y: 63, z: 0 } },
          { name: "stone", position: { x: 2, y: 63, z: 0 } },
          { name: "stone", position: { x: 3, y: 63, z: 0 } },
        ],
      },
    });
    const r = await rig.engine.invoke("mine.block", { block: "stone", count: 2 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ mined: 2 });
    const inv = rig.handle.adapter.world.view().inventory()?.items ?? [];
    expect(inv).toContainEqual({ name: "stone", count: 2 });
    const move = rig.handle.ctl.actionLog().find((entry) => entry.action === "moveTo");
    expect(move?.args).toMatchObject({
      goal: { kind: "block-reach", reach: 5 },
    });
    expect(actionNames(rig).slice(0, 3)).toEqual(["equip", "moveTo", "dig"]);
  });

  it("掉落实体延迟生成时按实体 ID 跟随真实三维位置拾取", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
        blocks: [{ name: "stone", position: { x: 2, y: 60, z: 0 } }],
      },
      actWrap: (act, handle) => ({
        ...act,
        async dig(pos, opts) {
          const result = await act.dig(pos, opts);
          if (!result.ok) return result;
          handle.ctl.setInventory([{ name: "wooden_pickaxe", count: 1 }]);
          setTimeout(() => {
            handle.ctl.spawnEntity({
              id: 88,
              kind: "item",
              category: "other",
              position: { x: 2.4, y: 59, z: 0.2 },
              distance: 2,
            });
          }, 20);
          return ok({});
        },
        async moveTo(goal, opts) {
          const result = await act.moveTo(goal, opts);
          if (result.ok && goal.kind === "follow" && goal.entityId === 88) {
            handle.ctl.despawnEntity(88);
            handle.ctl.setInventory([
              { name: "wooden_pickaxe", count: 1 },
              { name: "cobblestone", count: 1 },
            ]);
          }
          return result;
        },
      }),
    });

    const result = await rig.engine.invoke("mine.block", { block: "stone", count: 1 });
    expect(result.status).toBe("success");
    const pickup = rig.handle.ctl.actionLog().find(
      (entry) =>
        entry.action === "moveTo" &&
        (entry.args as { goal?: { kind?: string } }).goal?.kind === "follow",
    );
    expect(pickup?.args).toMatchObject({ goal: { kind: "follow", entityId: 88, range: 0 } });
  });

  it("多数量采集取得部分进展后遇到超时，会把真实进度带入失败事件", async () => {
    let moves = 0;
    const rig = createRig({
      world: {
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
        blocks: [
          { name: "stone", position: { x: 1, y: 63, z: 0 } },
          { name: "stone", position: { x: 2, y: 63, z: 0 } },
        ],
      },
      actWrap: (act) => ({
        ...act,
        async moveTo(goal, opts) {
          moves += 1;
          if (moves === 2) {
            return err({ reason: { kind: "timeout" }, recoverable: true });
          }
          return act.moveTo(goal, opts);
        },
      }),
    });

    const result = await rig.engine.invoke("mine.block", { block: "stone", count: 2 });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.reason.kind).toBe("timeout");
      expect(result.observations).toContain("已挖 1/2");
    }
    const failedEvent = rig.skillEvents.find((event) => event.type === "skill.failed");
    expect(JSON.stringify(failedEvent?.payload)).toContain("已挖 1/2");
  });

  it("多把合格工具共存时优先装备低成本工具", async () => {
    const rig = createRig({
      world: {
        features: ["pathfinder", "collect-block", "offhand", "recipe-book"],
        inventory: [
          { name: "diamond_pickaxe", count: 1 },
          { name: "stone_pickaxe", count: 1 },
        ],
        blocks: [{ name: "iron_ore", position: { x: 1, y: 60, z: 0 } }],
      },
    });
    const result = await rig.engine.invoke("mine.block", { block: "iron_ore", count: 1 });
    expect(result.status).toBe("success");
    const equip = rig.handle.ctl.actionLog().find((entry) => entry.action === "equip");
    expect(equip?.args).toMatchObject({ itemName: "stone_pickaxe", dest: "hand" });
    expect(actionNames(rig)).not.toContain("collectBlock");
  });

  it("唯一合格工具且能力就绪时使用高阶采集原语", async () => {
    const rig = createRig({
      world: {
        features: ["pathfinder", "collect-block", "offhand", "recipe-book"],
        inventory: [{ name: "stone_pickaxe", count: 1 }],
        blocks: [{ name: "iron_ore", position: { x: 3, y: 60, z: 0 } }],
      },
    });
    const result = await rig.engine.invoke("mine.block", { block: "iron_ore", count: 1 });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["equip", "collectBlock"]);
    expect(rig.handle.adapter.world.view().inventory()?.items).toContainEqual({ name: "iron_ore", count: 1 });
  });

  it("高阶采集运行时不支持时回退到原生移动与挖掘", async () => {
    const rig = createRig({
      world: {
        features: ["pathfinder", "collect-block", "offhand", "recipe-book"],
        inventory: [{ name: "stone_pickaxe", count: 1 }],
        blocks: [{ name: "iron_ore", position: { x: 3, y: 60, z: 0 } }],
      },
    });
    rig.handle.ctl.failNext("collectBlock", {
      reason: { kind: "unsupported", detail: "plugin unavailable" },
      recoverable: true,
    });
    const result = await rig.engine.invoke("mine.block", { block: "iron_ore", count: 1 });
    expect(result.status).toBe("success");
    expect(actionNames(rig)).toEqual(["equip", "collectBlock", "moveTo", "dig"]);
  });

  it("目标方块挖完 → resource-depleted", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "stone_pickaxe", count: 1 }],
        blocks: [{ name: "iron_ore", position: { x: 1, y: 60, z: 0 } }],
      },
    });
    const r = await rig.engine.invoke("mine.block", { block: "iron_ore", count: 5 });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason.kind).toBe("resource-depleted");
      expect(r.observations).toContain("1/5");
    }
  });
});

describe("place.block", () => {
  it("把背包方块放在附近地面并核验背包与世界状态", async () => {
    const rig = createRig({
      world: {
        self: { position: { x: 0.5, y: 64, z: 0.5 } },
        inventory: [{ name: "crafting_table", count: 1 }],
        blocks: [{ name: "stone", position: { x: 2, y: 63, z: 0 } }],
      },
    });

    const r = await rig.engine.invoke("place.block", { item: "crafting_table" });
    expect(r.status).toBe("success");
    if (r.status === "success") {
      expect(r.value).toEqual({
        item: "crafting_table",
        position: { x: 2, y: 64, z: 0 },
      });
    }
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([]);
    expect(rig.perception.query.nearestBlock({ names: ["crafting_table"] }, 8)).toEqual({
      name: "crafting_table",
      position: { x: 2, y: 64, z: 0 },
    });
    expect(rig.handle.ctl.actionLog().find((entry) => entry.action === "placeBlock")?.args).toEqual({
      refPos: { x: 2, y: 63, z: 0 },
      face: { x: 0, y: 1, z: 0 },
      itemName: "crafting_table",
    });
  });

  it("兼容模型常用的 block 参数别名", async () => {
    const rig = createRig({
      world: {
        self: { position: { x: 0.5, y: 64, z: 0.5 } },
        inventory: [{ name: "crafting_table", count: 1 }],
        blocks: [{ name: "stone", position: { x: 2, y: 63, z: 0 } }],
      },
    });

    const r = await rig.engine.invoke("place.block", { block: "crafting_table" });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ item: "crafting_table" });
  });

  it("背包缺少方块时在前置校验阶段失败", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("place.block", { item: "crafting_table" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toContain("crafting_table");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("跳过已占用目标，只向有支撑且可替换的候选执行放置", async () => {
    const rig = createRig({
      world: {
        self: { position: { x: 0.5, y: 64, z: 0.5 } },
        inventory: [{ name: "crafting_table", count: 1 }],
        blocks: [
          { name: "stone", position: { x: 2, y: 63, z: 0 } },
          { name: "oak_planks", position: { x: 2, y: 64, z: 0 } },
          { name: "stone", position: { x: -2, y: 63, z: 0 } },
        ],
      },
    });

    const r = await rig.engine.invoke("place.block", { item: "crafting_table" });
    expect(r.status).toBe("success");
    expect(rig.handle.ctl.actionLog().filter((entry) => entry.action === "placeBlock")).toEqual([
      {
        action: "placeBlock",
        args: {
          refPos: { x: 2, y: 64, z: 0 },
          face: { x: 0, y: 1, z: 0 },
          itemName: "crafting_table",
        },
      },
    ]);
  });

  it("坡地同层无支撑时会在有限高度范围继续寻找", async () => {
    const rig = createRig({
      world: {
        self: { position: { x: 0.5, y: 64, z: 0.5 } },
        inventory: [{ name: "crafting_table", count: 1 }],
        blocks: [{ name: "stone", position: { x: 2, y: 62, z: 0 } }],
      },
    });

    const result = await rig.engine.invoke("place.block", { item: "crafting_table" });
    expect(result.status).toBe("success");
    expect(rig.handle.ctl.actionLog().find((entry) => entry.action === "placeBlock")?.args).toMatchObject({
      refPos: { x: 2, y: 62, z: 0 },
    });
  });
});

describe("survive.eat", () => {
  it("吃面包后核验 food 上升；装备→进食动作序列", async () => {
    const rig = createRig({
      world: { self: { food: 14 }, inventory: [{ name: "bread", count: 1 }] },
    });
    const r = await rig.engine.invoke("survive.eat", {});
    expect(r.status).toBe("success");
    if (r.status === "success") {
      expect(r.value).toMatchObject({ item: "bread", foodBefore: 14, foodAfter: 18 });
    }
    expect(actionNames(rig)).toEqual(["equip", "consume"]);
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([]); // 面包被吃掉
  });

  it("食物优先级：熟牛排优先于面包", async () => {
    const rig = createRig({
      world: {
        self: { food: 10 },
        inventory: [{ name: "bread", count: 1 }, { name: "cooked_beef", count: 1 }],
      },
    });
    const r = await rig.engine.invoke("survive.eat", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ item: "cooked_beef" });
  });

  it("背包无食物 → precondition no-food", async () => {
    const rig = createRig({ world: { self: { food: 6 }, inventory: [{ name: "stone", count: 8 }] } });
    const r = await rig.engine.invoke("survive.eat", {});
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("no-food");
    } else {
      expect.fail("expected precondition failure");
    }
  });
});

describe("survive.stabilize", () => {
  it("附近有敌对生物时优先撤退，不在威胁下进食", async () => {
    const rig = createRig({
      world: {
        self: { health: 3, food: 12, position: { x: 2, y: 64, z: 0 } },
        inventory: [{ name: "bread", count: 1 }],
      },
    });
    rig.handle.ctl.spawnEntity({
      id: 17,
      kind: "zombie",
      category: "hostile",
      position: { x: 0, y: 64, z: 0 },
      distance: 2,
    });

    const r = await rig.engine.invoke("survive.stabilize", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ action: "retreat", distance: 16 });
    expect(actionNames(rig)).toEqual(["moveTo"]);
  });

  it("安全且饥饿未满时进食", async () => {
    const rig = createRig({
      world: { self: { health: 3, food: 14 }, inventory: [{ name: "bread", count: 1 }] },
    });
    const r = await rig.engine.invoke("survive.stabilize", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") {
      expect(r.value).toMatchObject({ action: "eat", item: "bread", foodBefore: 14, foodAfter: 18 });
    }
    expect(actionNames(rig)).toEqual(["equip", "consume"]);
  });

  it("安全且达到自然恢复线时保持原地等待恢复", async () => {
    const rig = createRig({
      world: { self: { health: 3, food: 18 }, inventory: [{ name: "bread", count: 1 }] },
    });
    const r = await rig.engine.invoke("survive.stabilize", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ action: "recover", health: 3, food: 18 });
    expect(actionNames(rig)).toEqual([]);
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([{ name: "bread", count: 1 }]);
  });

  it("安全但缺少食物且无法自然恢复时明确失败", async () => {
    const rig = createRig({ world: { self: { health: 3, food: 10 } } });
    const r = await rig.engine.invoke("survive.stabilize", {}, { priority: "reflex" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("no-food");
    } else {
      expect.fail("应返回前置条件失败");
    }
    expect(actionNames(rig)).toEqual([]);
  });

  it("缺少正确采集工具时在前置检查阶段阻止挖掘", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
        blocks: [{ name: "iron_ore", position: { x: 1, y: 60, z: 0 } }],
      },
    });
    const result = await rig.engine.invoke("mine.block", { block: "iron_ore", count: 1 });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("harvest-tool:iron_ore");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });
});

describe("survive.surface", () => {
  it("水下时执行专用上浮动作并恢复空气", async () => {
    const rig = createRig({
      world: { self: { inWater: true, air: 90, position: { x: 0, y: 52, z: 0 } } },
    });
    const r = await rig.engine.invoke("survive.surface", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") {
      expect(r.value).toMatchObject({ surfaced: true, airBefore: 90, airAfter: 300 });
    }
    expect(actionNames(rig)).toEqual(["surface"]);
    expect(rig.handle.adapter.world.view().self()).toMatchObject({
      inWater: false,
      air: 300,
      position: { y: 53 },
    });
  });

  it("已离水时即使氧气尚未补满也直接成功，不发送动作", async () => {
    const rig = createRig({ world: { self: { inWater: false, air: 180 } } });
    const r = await rig.engine.invoke("survive.surface", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ surfaced: false });
    expect(rig.handle.ctl.actionLog()).toEqual([]);
  });

  it("上浮结果延迟同步到感知状态时在有限窗口内等待", async () => {
    const rig = createRig({
      world: { self: { inWater: true, air: 45, position: { x: 0, y: 52, z: 0 } } },
      actWrap: (act, handle) => ({
        ...act,
        async surface(opts) {
          const result = await act.surface(opts);
          if (!result.ok) return result;
          const surfaced = handle.adapter.world.view().self();
          handle.ctl.setSelf({ inWater: true, air: 45, position: { x: 0, y: 52, z: 0 } });
          setTimeout(() => {
            if (surfaced !== null) handle.ctl.setSelf(surfaced);
          }, 20);
          return result;
        },
      }),
    });

    const r = await rig.engine.invoke("survive.surface", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ surfaced: true, airBefore: 45, airAfter: 300 });
  });

  it("上浮动作失败时返回结构化失败，不伪装成功", async () => {
    const rig = createRig({ world: { self: { inWater: true, air: 45 } } });
    const failure: ActFailure = {
      reason: { kind: "blocked", detail: "head-blocked" },
      recoverable: true,
    };
    rig.handle.ctl.failNext("surface", failure);
    const r = await rig.engine.invoke("survive.surface", {}, { priority: "reflex" });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason).toEqual(failure.reason);
  });
});

describe("store.deposit / store.withdraw", () => {
  it("存取往返：deposit 后箱内可见，withdraw 后背包核验增量", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "cobblestone", count: 5 }],
        blocks: [{ name: "chest", position: { x: 1, y: 64, z: 0 } }],
      },
    });
    const r1 = await rig.engine.invoke("store.deposit", { item: "cobblestone", count: 5 });
    expect(r1.status).toBe("success");
    if (r1.status === "success") expect(r1.value).toEqual({ deposited: 5 });
    expect(rig.handle.ctl.containerItems({ x: 1, y: 64, z: 0 })).toEqual([{ name: "cobblestone", count: 5 }]);
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([]);

    const r2 = await rig.engine.invoke("store.withdraw", { item: "cobblestone", count: 3 });
    expect(r2.status).toBe("success");
    if (r2.status === "success") expect(r2.value).toEqual({ withdrawn: 3 });
    expect(rig.handle.adapter.world.view().inventory()?.items).toEqual([{ name: "cobblestone", count: 3 }]);
    expect(rig.handle.ctl.containerItems({ x: 1, y: 64, z: 0 })).toEqual([{ name: "cobblestone", count: 2 }]);
  });

  it("deposit 背包数量不足 → precondition 缺料清单", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "cobblestone", count: 2 }],
        blocks: [{ name: "chest", position: { x: 1, y: 64, z: 0 } }],
      },
    });
    const r = await rig.engine.invoke("store.deposit", { item: "cobblestone", count: 5 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("missing:cobblestone x3");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("附近无箱子 → precondition chest", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("store.withdraw", { item: "cobblestone", count: 1 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("chest");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("withdraw 箱内不足 → 结构化失败（容器层 precondition 透传）", async () => {
    const rig = createRig({
      world: { blocks: [{ name: "chest", position: { x: 1, y: 64, z: 0 } }] },
    });
    rig.handle.ctl.setContainer({ x: 1, y: 64, z: 0 }, [{ name: "cobblestone", count: 1 }]);
    const r = await rig.engine.invoke("store.withdraw", { item: "cobblestone", count: 8 });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason.kind).toBe("precondition");
  });
});

describe("nav.goto / nav.returnHome", () => {
  it("nav.goto 移动到目标并核验位置", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("nav.goto", { x: 10, y: 64, z: -5 });
    expect(r.status).toBe("success");
    expect(rig.handle.adapter.world.view().self()?.position).toEqual({ x: 10, y: 64, z: -5 });
  });

  it("nav.goto 接受模型常用的 target 坐标对象", async () => {
    const rig = createRig();
    const result = await rig.engine.invoke("nav.goto", {
      target: { x: 9, y: 73, z: 40 },
    });
    expect(result.status).toBe("success");
    expect(rig.handle.adapter.world.view().self()?.position).toEqual({ x: 9, y: 73, z: 40 });
  });

  it("nav.goto 寻路失败映射为 unreachable", async () => {
    const rig = createRig();
    const failure: ActFailure = { reason: { kind: "unreachable", target: { x: 9, y: 9, z: 9 } }, recoverable: true };
    rig.handle.ctl.failNext("moveTo", failure);
    const r = await rig.engine.invoke("nav.goto", { x: 9, y: 9, z: 9 });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason.kind).toBe("unreachable");
  });

  it("nav.goto 参数缺失被 schema 拒绝", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("nav.goto", { x: 1, y: 2 });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toMatch(/^invalid-args:/);
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("nav.returnHome 无任何地标 → precondition", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("nav.returnHome", {});
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("landmark:home/bed/spawn");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("nav.returnHome 按 home > bed 优先级回营", async () => {
    const rig = createRig();
    rig.perception.setLandmark({ kind: "bed", position: { x: 50, y: 64, z: 50 }, dimension: "overworld", observedAt: 0 });
    rig.perception.setLandmark({ kind: "home", position: { x: 7, y: 64, z: 7 }, dimension: "overworld", observedAt: 0 });
    const r = await rig.engine.invoke("nav.returnHome", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ kind: "home" });
    expect(rig.handle.adapter.world.view().self()?.position).toEqual({ x: 7, y: 64, z: 7 });
  });

  it("nav.returnHome 只有床地标时用床", async () => {
    const rig = createRig();
    rig.perception.setLandmark({ kind: "bed", position: { x: 50, y: 64, z: 50 }, dimension: "overworld", observedAt: 0 });
    const r = await rig.engine.invoke("nav.returnHome", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ kind: "bed" });
  });
});

describe("survive.fleeDanger / combat.retreat", () => {
  it("fleeDanger 从最近敌对生物反向拉开 16 格", async () => {
    const rig = createRig({ world: { self: { position: { x: 1, y: 64, z: 0 } } } });
    rig.handle.ctl.spawnEntity({ id: 9, kind: "zombie", category: "hostile", position: { x: 0, y: 64, z: 0 }, distance: 1 });
    const r = await rig.engine.invoke("survive.fleeDanger", {}, { priority: "reflex" });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ fled: true, distance: 16 });
  });

  it("fleeDanger 指定 from 坐标时直接背向逃离", async () => {
    const rig = createRig({ world: { self: { position: { x: 0, y: 64, z: 2 } } } });
    const r = await rig.engine.invoke("survive.fleeDanger", { from: { x: 0, y: 64, z: 0 } });
    expect(r.status).toBe("success");
    expect(rig.handle.adapter.world.view().self()?.position).toEqual({ x: 0, y: 64, z: 16 });
  });

  it("fleeDanger 无威胁 → 成功但如实报告未逃离", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("survive.fleeDanger", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ fled: false });
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("combat.retreat 无敌对 → 直接成功返回，不移动", async () => {
    const rig = createRig();
    rig.handle.ctl.spawnEntity({ id: 3, kind: "cow", category: "passive", position: { x: 2, y: 64, z: 0 }, distance: 2 });
    const r = await rig.engine.invoke("combat.retreat", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ retreated: false });
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("combat.retreat 有敌对 → 撤退拉开距离", async () => {
    const rig = createRig({ world: { self: { position: { x: 3, y: 64, z: 0 } } } });
    rig.handle.ctl.spawnEntity({ id: 4, kind: "skeleton", category: "hostile", position: { x: 0, y: 64, z: 0 }, distance: 3 });
    const r = await rig.engine.invoke("combat.retreat", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toMatchObject({ retreated: true, distance: 16 });
  });
});

describe("survive.sleep", () => {
  it("夜晚前往附近床位睡眠，并登记出生床地标", async () => {
    const bed = { x: 3, y: 64, z: 0 };
    const rig = createRig({
      world: {
        env: { timeOfDay: 13_000, phase: "night", weather: "clear" },
        blocks: [{ name: "red_bed", position: bed }],
      },
    });
    const result = await rig.engine.invoke("survive.sleep", {});
    expect(result.status).toBe("success");
    if (result.status === "success") expect(result.value).toEqual({ bed, spawnSet: true });
    expect(rig.handle.adapter.world.view().self()?.isSleeping).toBe(true);
    expect(rig.registeredLandmarks).toHaveLength(1);
    expect(rig.registeredLandmarks[0]).toMatchObject({ kind: "bed", position: bed, label: "出生床" });
    expect(actionNames(rig)).toEqual(["moveTo", "sleep"]);
  });

  it("下界拒绝睡眠，不触发床动作", async () => {
    const rig = createRig({
      world: {
        self: { dimension: "the_nether" },
        env: { dimension: "the_nether", timeOfDay: 13_000, phase: "night" },
        blocks: [{ name: "red_bed", position: { x: 2, y: 64, z: 0 } }],
      },
    });
    const result = await rig.engine.invoke("survive.sleep", {});
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("unsafe-bed-dimension:the_nether");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
  });

  it("附近有敌对生物时拒绝睡眠", async () => {
    const rig = createRig({
      world: {
        env: { timeOfDay: 13_000, phase: "night" },
        blocks: [{ name: "white_bed", position: { x: 2, y: 64, z: 0 } }],
        entities: [
          { id: 91, kind: "zombie", category: "hostile", position: { x: 5, y: 64, z: 0 }, distance: 5 },
        ],
      },
    });
    const result = await rig.engine.invoke("survive.sleep", {});
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("nearby-hostile");
    }
  });

  it("远距离显式坐标不是床时在睡眠动作前失败", async () => {
    const rig = createRig({
      world: { env: { timeOfDay: 13_000, phase: "night", weather: "clear" } },
    });
    const result = await rig.engine.invoke("survive.sleep", { bed: { x: 32, y: 64, z: 0 } });
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("bed-at-target");
    } else {
      expect.fail("expected precondition failure");
    }
    expect(actionNames(rig)).toEqual(["moveTo"]);
  });
});

describe("equip.bestArmor", () => {
  it("按槽位装备背包中等级最高的盔甲并核验结果", async () => {
    const rig = createRig({
      world: {
        inventory: [
          { name: "iron_helmet", count: 1 },
          { name: "diamond_helmet", count: 1 },
          { name: "iron_chestplate", count: 1 },
          { name: "leather_boots", count: 1 },
        ],
      },
    });
    const result = await rig.engine.invoke("equip.bestArmor", {});
    expect(result.status).toBe("success");
    const armor = rig.handle.adapter.world.view().inventory()?.armor;
    expect(armor?.head?.name).toBe("diamond_helmet");
    expect(armor?.chest?.name).toBe("iron_chestplate");
    expect(armor?.feet?.name).toBe("leather_boots");
    expect(actionNames(rig)).toEqual(["equip", "equip", "equip"]);
  });

  it("背包和装备槽都没有盔甲时明确失败", async () => {
    const rig = createRig();
    const result = await rig.engine.invoke("equip.bestArmor", {});
    expect(result.status).toBe("failed");
    if (result.status === "failed" && result.reason.kind === "precondition") {
      expect(result.reason.missing).toBe("no-armor");
    } else {
      expect.fail("expected precondition failure");
    }
  });
});

describe("collect.drops", () => {
  it("逐个走到掉落物位置（模拟自动拾取），以背包变化如实报告", async () => {
    const rig = createRig({
      actWrap: (act, handle) => ({
        ...act,
        moveTo: async (goal, o) => {
          const r = await act.moveTo(goal, o);
          if (r.ok) {
            // 模拟原版自动拾取：走到掉落物身边 → 实体消失、物品入包
            for (const e of handle.adapter.world.view().entities()) {
              if (e.kind === "item" && e.distance <= 1.5) {
                handle.ctl.despawnEntity(e.id);
                const items = handle.adapter.world.view().inventory()?.items ?? [];
                handle.ctl.setInventory([...items, { name: "stick", count: 1 }]);
              }
            }
          }
          return r;
        },
      }),
    });
    rig.handle.ctl.spawnEntity({ id: 101, kind: "item", category: "other", position: { x: 3, y: 64, z: 0 }, distance: 3 });
    rig.handle.ctl.spawnEntity({ id: 102, kind: "item", category: "other", position: { x: 0, y: 64, z: 4 }, distance: 4 });
    const r = await rig.engine.invoke("collect.drops", { radius: 16 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ visitedDrops: 2, itemsGained: 2 });
    expect(actionNames(rig).filter((a) => a === "moveTo")).toHaveLength(2);
  });

  it("没有掉落物时成功返回 0", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("collect.drops", {});
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ visitedDrops: 0, itemsGained: 0 });
  });
});

describe("smelt.item", () => {
  it("熔炼 raw_iron → iron_ingot：找熔炉、耗燃料、核验产物增量", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "raw_iron", count: 2 }, { name: "coal", count: 1 }],
        blocks: [{ name: "furnace", position: { x: 2, y: 64, z: 0 } }],
      },
    });
    const r = await rig.engine.invoke("smelt.item", { item: "iron_ingot", count: 2 });
    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.value).toEqual({ smelted: 2, output: "iron_ingot" });
    const inv = rig.handle.adapter.world.view().inventory()?.items ?? [];
    expect(inv).toEqual([{ name: "iron_ingot", count: 2 }]); // 原料与燃料被消耗
  });

  it("背包无燃料 → precondition no-fuel", async () => {
    const rig = createRig({
      world: {
        inventory: [{ name: "raw_iron", count: 1 }],
        blocks: [{ name: "furnace", position: { x: 2, y: 64, z: 0 } }],
      },
    });
    const r = await rig.engine.invoke("smelt.item", { item: "raw_iron" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("no-fuel");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("附近无熔炉 → precondition furnace", async () => {
    const rig = createRig({
      world: { inventory: [{ name: "raw_iron", count: 1 }, { name: "coal", count: 1 }] },
    });
    const r = await rig.engine.invoke("smelt.item", { item: "raw_iron" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("furnace");
    } else {
      expect.fail("expected precondition failure");
    }
  });

  it("不可熔炼物品 → precondition no-smelting", async () => {
    const rig = createRig();
    const r = await rig.engine.invoke("smelt.item", { item: "diamond_sword" });
    expect(r.status).toBe("failed");
    if (r.status === "failed" && r.reason.kind === "precondition") {
      expect(r.reason.missing).toBe("no-smelting:diamond_sword");
    } else {
      expect.fail("expected precondition failure");
    }
  });
});
