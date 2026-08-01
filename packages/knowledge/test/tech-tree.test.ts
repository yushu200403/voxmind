/**
 * C 层科技树测试（docs/07.11：常见进度参考 + CI 机器校验）。
 * CI 校验：item 节点 id 与全部 needsItems 名称对照 gameData.exists 真值，
 * requires 引用闭合，hint 弱引用可解析——防手写 canonical 名拼写幻觉（docs/07.5.3）。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createGameData, type IGameData } from "@voxmind/game-data";
import type { IKnowledgeBase } from "../src/index";
import { createKnowledgeBase } from "../src/index";
import { TECH_NODES } from "../src/data/tech-tree";

let g: IGameData;
let kb: IKnowledgeBase;
beforeAll(() => {
  g = createGameData();
  kb = createKnowledgeBase({ gameData: g });
});

describe("科技树资产 CI 校验", () => {
  it("规模 ≥40 节点，id 无重复", () => {
    expect(TECH_NODES.length).toBeGreaterThanOrEqual(40);
    expect(new Set(TECH_NODES.map((n) => n.id)).size).toBe(TECH_NODES.length);
  });

  it("全部 item 节点 id 通过 gameData.exists 真值校验", () => {
    for (const n of TECH_NODES) {
      if (n.kind === "item") expect(g.exists(n.id), `item 节点 ${n.id}`).toBe(true);
    }
  });

  it("全部 needsItems 名称通过 gameData.exists 真值校验", () => {
    for (const n of TECH_NODES) {
      for (const req of n.needsItems ?? []) {
        expect(g.exists(req.name), `${n.id} 的 needsItems ${req.name}`).toBe(true);
        expect(req.count).toBeGreaterThan(0);
      }
    }
  });

  it("requires 引用闭合：全部指向存在的节点 id", () => {
    const ids = new Set(TECH_NODES.map((n) => n.id));
    for (const n of TECH_NODES) {
      for (const r of n.requires) expect(ids.has(r), `${n.id} requires ${r}`).toBe(true);
    }
  });

  it("hint 弱引用全部可被 B 层 read 解析（本包语料自洽）", () => {
    for (const n of TECH_NODES) {
      if (n.hint !== undefined) {
        expect(kb.docs.read(n.hint), `${n.id} hint ${n.hint}`).not.toBeNull();
      }
    }
  });
});

describe("pathTo（拓扑有序前置链）", () => {
  it("pathTo('defeat_dragon')：每个节点的 requires 都出现在它之前", () => {
    const path = kb.tech.pathTo("defeat_dragon");
    expect(path).not.toBeNull();
    if (path === null) throw new Error("unreachable");
    const idx = new Map(path.map((n, i) => [n.id, i]));
    for (const n of path) {
      for (const r of n.requires) {
        const ri = idx.get(r);
        const ni = idx.get(n.id);
        expect(ri, `${n.id} 的前置 ${r} 必须在链内`).toBeDefined();
        expect(ni).toBeDefined();
        if (ri !== undefined && ni !== undefined) expect(ri).toBeLessThan(ni);
      }
    }
    const ids = path.map((n) => n.id);
    expect(ids).toContain("nether_access");
    expect(ids).toContain("ender_eye");
    expect(ids[ids.length - 1]).toBe("defeat_dragon");
  });

  it("目标可用中文名解析：pathTo('铁镐') 终点为 iron_pickaxe", () => {
    const path = kb.tech.pathTo("铁镐");
    expect(path?.[path.length - 1]?.id).toBe("iron_pickaxe");
  });

  it("不存在的目标 → null", () => {
    expect(kb.tech.pathTo("generator")).toBeNull();
  });
});

describe("nextAchievable（参考图候选）", () => {
  it("空背包空能力 → 含 crafting_table 起点", () => {
    const next = kb.tech.nextAchievable({}, new Set<string>());
    expect(next.map((n) => n.id)).toContain("crafting_table");
  });

  it("白色羊毛不以木剑为伪前置", () => {
    const wool = kb.tech.node("white_wool");
    expect(wool?.requires).toEqual([]);
    expect(kb.tech.nextAchievable({}, new Set<string>()).map((n) => n.id)).toContain("white_wool");
  });

  it("有工作台后解锁 wooden 起点工具", () => {
    const next = kb.tech.nextAchievable({ crafting_table: 1 }, new Set<string>());
    const ids = next.map((n) => n.id);
    expect(ids).toContain("wooden_pickaxe");
    expect(ids).toContain("wooden_sword");
    expect(ids).not.toContain("iron_pickaxe"); // 前置未满足
  });

  it("item 前置按 needsItems 数量判定：黑曜石不足 10 时不列出 nether_access", () => {
    const few = kb.tech.nextAchievable({ obsidian: 5, flint_and_steel: 1 }, new Set<string>());
    expect(few.map((n) => n.id)).not.toContain("nether_access");
    const enough = kb.tech.nextAchievable({ obsidian: 10, flint_and_steel: 1 }, new Set<string>());
    expect(enough.map((n) => n.id)).toContain("nether_access");
  });

  it("capability 前置看能力集合：nether_access 达成后 blaze_rod 可推进", () => {
    const next = kb.tech.nextAchievable({ iron_sword: 1 }, new Set(["nether_access"]));
    expect(next.map((n) => n.id)).toContain("blaze_rod");
  });
});

describe("validateGoal / node", () => {
  it("validateGoal('generator') → invalid + reason", () => {
    const v = kb.tech.validateGoal("generator");
    expect(v.valid).toBe(false);
    expect(v.reason).toContain("generator");
  });

  it("树节点与树外真实物品都算合法目标", () => {
    expect(kb.tech.validateGoal("defeat_dragon").valid).toBe(true);
    expect(kb.tech.validateGoal("铁镐").valid).toBe(true);
    expect(kb.tech.validateGoal("cobweb").valid).toBe(true); // 真实存在但不在树上
  });

  it("node：精确 id 与中文名均可解析，未知返回 null", () => {
    expect(kb.tech.node("iron_pickaxe")?.kind).toBe("item");
    expect(kb.tech.node("末影之眼")?.id).toBe("ender_eye");
    expect(kb.tech.node("no_such_node")).toBeNull();
  });
});
