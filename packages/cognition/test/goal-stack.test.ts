/**
 * GoalStack 测试：push 挂链 / complete / activePath / reprioritize / projectText / restore。
 * 全部走真 InMemory GoalRepo。
 */
import { describe, expect, it } from "vitest";
import { createInMemoryPlayerStores, type GoalNodeRow } from "@voxmind/persistence";
import { createGoalStack, type GoalOp } from "@voxmind/cognition";

function push(id: string, kind: GoalOp["node"]["kind"], desc: string, parentId?: string | null): GoalOp {
  return {
    op: "push",
    node: { id, kind, desc, ...(parentId !== undefined ? { parentId } : {}) },
  };
}

function setup() {
  const stores = createInMemoryPlayerStores();
  return { stack: createGoalStack({ repo: stores.goals }), repo: stores.goals };
}

describe("GoalStack", () => {
  it("push 无 parentId 时挂到当前最深 active 节点，activePath 从根到叶", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "通关"), push("m", "milestone", "铁器时代"), push("t", "task", "挖铁矿")], 1);
    const path = await stack.activePath();
    expect(path.map((n) => n.id)).toEqual(["g", "m", "t"]);
    expect(path.every((n) => n.status === "active")).toBe(true);
  });

  it("complete 收口叶子后 activePath 回缩；显式 parentId 生效", async () => {
    const { stack } = setup();
    await stack.apply(
      [push("g", "goal", "通关"), push("m", "milestone", "铁器时代"), push("t1", "task", "挖铁矿", "m")],
      1,
    );
    await stack.apply([{ op: "complete", node: { id: "t1", kind: "task", desc: "挖铁矿" } }], 2);
    const path = await stack.activePath();
    expect(path.map((n) => n.id)).toEqual(["g", "m"]);
    const tree = await stack.tree();
    expect(tree.find((n) => n.id === "t1")?.status).toBe("completed");
  });

  it("终态祖先下的活动后代会自动归档", async () => {
    const { stack } = setup();
    await stack.apply(
      [push("g", "goal", "通关"), push("m", "milestone", "基础工具"), push("t", "task", "制作木剑")],
      1,
    );
    await stack.apply([{ op: "complete", node: { id: "m", kind: "milestone", desc: "基础工具" } }], 2);
    const tree = await stack.tree();
    expect(tree.find((n) => n.id === "m")?.status).toBe("completed");
    expect(tree.find((n) => n.id === "t")?.status).toBe("abandoned");
    expect((await stack.activePath()).map((n) => n.id)).toEqual(["g"]);
  });

  it("重复 push 已存在节点时保留原父级", async () => {
    const { stack } = setup();
    await stack.apply(
      [push("g", "goal", "通关"), push("t1", "task", "任务一", "g"), push("t2", "task", "任务二", "g")],
      1,
    );
    await stack.apply([push("t1", "task", "任务一更新")], 2);
    const tree = await stack.tree();
    expect(tree.find((n) => n.id === "t1")?.parentId).toBe("g");
    expect(tree.find((n) => n.id === "t1")?.desc).toBe("任务一更新");
  });

  it("update 合并字段；abandon 置状态", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "旧描述")], 1);
    await stack.apply(
      [{ op: "update", node: { id: "g", kind: "goal", desc: "新描述", successCriteria: "杀掉末影龙" } }],
      2,
    );
    let tree = await stack.tree();
    expect(tree[0]?.desc).toBe("新描述");
    expect(tree[0]?.successCriteria).toBe("杀掉末影龙");
    await stack.apply([{ op: "abandon", node: { id: "g", kind: "goal", desc: "新描述" } }], 3);
    tree = await stack.tree();
    expect(tree[0]?.status).toBe("abandoned");
  });

  it("reprioritize 改 ord 插队：activePath 叶子切换", async () => {
    const { stack } = setup();
    await stack.apply(
      [push("g", "goal", "通关"), push("t1", "task", "任务一", "g"), push("t2", "task", "任务二", "g")],
      1,
    );
    expect((await stack.activePath()).map((n) => n.id)).toEqual(["g", "t2"]); // 后压入者优先
    await stack.apply([{ op: "reprioritize", node: { id: "t1", kind: "task", desc: "任务一" } }], 2);
    expect((await stack.activePath()).map((n) => n.id)).toEqual(["g", "t1"]);
  });

  it("projectText：状态标记 + 已完成只留最近 3 个 + 省略计数", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "通关"), push("m", "milestone", "铁器时代")], 1);
    for (let i = 1; i <= 5; i++) {
      await stack.apply([push(`t${i}`, "task", `子任务${i}`, "m")], i);
      await stack.apply([{ op: "complete", node: { id: `t${i}`, kind: "task", desc: `子任务${i}` } }], i);
    }
    await stack.apply([push("t6", "task", "进行中的任务", "m")], 9);
    const text = await stack.projectText();
    expect(text).toContain("▶ [goal] 通关");
    expect(text).toContain("▶ [task] 进行中的任务");
    // ts 最新的 3 个完成任务保留，最早的 t1/t2 省略
    expect(text).toContain("✔ [task] 子任务5");
    expect(text).toContain("✔ [task] 子任务3");
    expect(text).not.toContain("子任务1");
    expect(text).not.toContain("子任务2");
    expect(text).toContain("另有 2 个节点省略");
  });

  it("projectText 节点总量 ≤30 行（超出折叠为省略）", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "根")], 1);
    for (let i = 1; i <= 40; i++) await stack.apply([push(`s${i}`, "step", `步骤${i}`, "g")], 1 + i);
    const text = await stack.projectText();
    const lines = text.split("\n");
    expect(lines.length).toBeLessThanOrEqual(31); // 30 节点 + 1 行省略说明
    expect(text).toContain("个节点省略");
  });

  it("restore 整树替换（检查点恢复）", async () => {
    const { stack } = setup();
    await stack.apply([push("old", "goal", "旧目标")], 1);
    const nodes: GoalNodeRow[] = [
      { id: "n1", parentId: null, kind: "goal", desc: "恢复的目标", status: "active", attempts: 0, ord: 1, ts: 5 },
      { id: "n2", parentId: "n1", kind: "task", desc: "恢复的任务", status: "active", attempts: 2, ord: 2, ts: 6 },
    ];
    await stack.restore(nodes);
    const tree = await stack.tree();
    expect(tree.map((n) => n.id).sort()).toEqual(["n1", "n2"]);
    expect((await stack.activePath()).map((n) => n.id)).toEqual(["n1", "n2"]);
  });

  it("markStatus / bumpAttempts 透传仓储", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "目标")], 1);
    await stack.markStatus("g", "failed", "路被堵死");
    const tree = await stack.tree();
    expect(tree[0]?.status).toBe("failed");
    expect(tree[0]?.lastError).toBe("路被堵死");
    expect(await stack.bumpAttempts("g")).toBe(1);
    expect(await stack.bumpAttempts("g")).toBe(2);
  });
});
