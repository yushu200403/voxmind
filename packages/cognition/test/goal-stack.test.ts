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

  it("新的 goal 无 parentId 时始终成为根节点，不挂到旧活动叶子下", async () => {
    const { stack } = setup();
    await stack.apply([push("g1", "goal", "旧目标"), push("t1", "task", "旧任务")], 1);
    await stack.apply([push("g2", "goal", "新目标")], 2);
    const tree = await stack.tree();
    expect(tree.find((node) => node.id === "g2")?.parentId).toBeNull();
    expect((await stack.activePath()).map((node) => node.id)).toEqual(["g2"]);
  });

  it("拒绝非 goal 活动根与倒置层级，整批变更不落库", async () => {
    const { stack } = setup();
    await expect(stack.apply([push("bad-root", "task", "错误根任务")], 1)).rejects.toThrow(
      "活动根节点 bad-root 必须是 goal",
    );
    expect(await stack.tree()).toEqual([]);

    await stack.apply([push("g", "goal", "正常目标"), push("t", "task", "正常任务")], 2);
    await expect(stack.apply([push("m", "milestone", "倒置里程碑")], 3)).rejects.toThrow("目标层级倒置");
    expect((await stack.tree()).map((node) => node.id).sort()).toEqual(["g", "t"]);
  });

  it("活动路径最多使用 goal→milestone→task→step 四层", async () => {
    const { stack } = setup();
    await stack.apply(
      [
        push("g", "goal", "目标"),
        push("m", "milestone", "里程碑"),
        push("t", "task", "任务"),
        push("s", "step", "步骤"),
      ],
      1,
    );
    expect((await stack.activePath()).map((node) => node.id)).toEqual(["g", "m", "t", "s"]);
    await expect(stack.apply([push("overflow", "step", "第五层")], 2)).rejects.toThrow("目标层级倒置");
  });

  it("终结未知节点会原子失败，不静默伪装清理成功", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "目标")], 1);
    await expect(
      stack.apply(
        [
          { op: "abandon", node: { id: "missing", kind: "task", desc: "不存在" } },
          push("m", "milestone", "不应落库"),
        ],
        2,
      ),
    ).rejects.toThrow("不能放弃不存在的目标节点：missing");
    expect((await stack.tree()).map((node) => node.id)).toEqual(["g"]);
  });

  it("同一父节点下同类活动分支最多两个，第三个会整批拒绝", async () => {
    const { stack } = setup();
    await stack.apply(
      [
        push("g", "goal", "目标"),
        push("t1", "task", "任务一", "g"),
        push("t2", "task", "任务二", "g"),
      ],
      1,
    );
    await expect(stack.apply([push("t3", "task", "任务三", "g")], 2)).rejects.toThrow(
      "同一父节点下最多保留 2 个同类活动分支",
    );
    expect((await stack.tree()).map((node) => node.id).sort()).toEqual(["g", "t1", "t2"]);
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
    for (let i = 1; i <= 40; i++) {
      await stack.apply([push(`s${i}`, "step", `步骤${i}`, "g")], 1 + i);
      await stack.apply(
        [{ op: "complete", node: { id: `s${i}`, kind: "step", desc: `步骤${i}` } }],
        1 + i,
      );
    }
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

  it("restore 拒绝非法活动结构且不覆盖当前目标树", async () => {
    const { stack } = setup();
    await stack.apply([push("old", "goal", "当前目标")], 1);
    const invalid: GoalNodeRow[] = [
      { id: "bad", parentId: null, kind: "task", desc: "非法根", status: "active", attempts: 0, ord: 1, ts: 2 },
    ];

    await expect(stack.restore(invalid)).rejects.toThrow("活动根节点 bad 必须是 goal");
    expect((await stack.tree()).map((node) => node.id)).toEqual(["old"]);
  });

  it("markStatus 原子归档活动后代，未知 ID 报错；bumpAttempts 透传仓储", async () => {
    const { stack } = setup();
    await stack.apply([push("g", "goal", "目标"), push("t", "task", "子任务", "g")], 1);
    await stack.markStatus("g", "failed", "路被堵死");
    const tree = await stack.tree();
    expect(tree.find((node) => node.id === "g")).toMatchObject({ status: "failed", lastError: "路被堵死" });
    expect(tree.find((node) => node.id === "t")?.status).toBe("abandoned");
    await expect(stack.markStatus("missing", "failed")).rejects.toThrow("不能更新不存在的目标节点");
    expect(await stack.bumpAttempts("g")).toBe(1);
    expect(await stack.bumpAttempts("g")).toBe(2);
  });
});
