/**
 * 反幻觉接地闸测试（docs/07.11：喂入幻觉目标断言被否决且给出合理替代）+ status()。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createGameData } from "@voxmind/game-data";
import type { IKnowledgeBase } from "../src/index";
import { createKnowledgeBase } from "../src/index";

let kb: IKnowledgeBase;
beforeAll(() => {
  kb = createKnowledgeBase({ gameData: createGameData() });
});

describe("接地闸：否决幻觉目标", () => {
  it("「发电机」被拒：reason 说明不存在 + suggestions 非空", () => {
    const v = kb.guard.check("发电机");
    expect(v.allowed).toBe(false);
    expect(v.reason).toContain("发电机");
    expect(v.reason).toContain("不存在");
    expect(v.suggestions !== undefined && v.suggestions.length > 0).toBe(true);
  });

  it("'generator' 被拒且给出替代建议", () => {
    const v = kb.guard.check("generator");
    expect(v.allowed).toBe(false);
    expect(v.suggestions !== undefined && v.suggestions.length > 0).toBe(true);
  });

  it("「红石计算机」被拒，建议含同义词 redstone", () => {
    const v = kb.guard.check("红石计算机");
    expect(v.allowed).toBe(false);
    expect(v.suggestions).toContain("redstone");
  });
});

describe("接地闸：放行真实目标", () => {
  it("'iron_pickaxe'（科技树节点）放行，canonical 回填", () => {
    expect(kb.guard.check("iron_pickaxe")).toEqual({ allowed: true, canonical: "iron_pickaxe" });
  });

  it("'defeat_dragon'（milestone 节点）放行", () => {
    expect(kb.guard.check("defeat_dragon").allowed).toBe(true);
  });

  it("中文名放行并归一：铁镐 → iron_pickaxe", () => {
    expect(kb.guard.check("铁镐")).toEqual({ allowed: true, canonical: "iron_pickaxe" });
  });

  it("树外真实物品放行（配方缺失不在闸内拦，交技能层）：ender pearl", () => {
    const v = kb.guard.check("ender pearl");
    expect(v.allowed).toBe(true);
    expect(v.canonical).toBe("ender_pearl");
  });
});

describe("status（KB 产物版本信息）", () => {
  it("mcVersion 1.21.1、docCount 24、buildId 确定性", () => {
    const s = kb.status();
    expect(s.mcVersion).toBe("1.21.1");
    expect(s.docCount).toBe(24);
    expect(s.buildId).toBe("kb-1.21.1-c24-t41");
    expect(kb.status()).toEqual(s); // 同一实例两次调用一致
  });
});
