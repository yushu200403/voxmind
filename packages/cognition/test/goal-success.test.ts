import { describe, expect, it } from "vitest";
import { evaluateGoalSuccess } from "@voxmind/cognition";
import { createPerceptionStub } from "./helpers";

describe("结构化目标成功判据", () => {
  it("allOf 与 anyOf 只验证终态，不规定取得物品的路线", () => {
    const perception = createPerceptionStub({
      inventory: [
        { name: "stone_pickaxe", count: 1 },
        { name: "crafting_table", count: 1 },
      ],
    }).query;
    const result = evaluateGoalSuccess(
      {
        allOf: [{ kind: "inventory_at_least", item: "stone_pickaxe", count: 1 }],
        anyOf: [
          { kind: "inventory_at_least", item: "crafting_table", count: 1 },
          { kind: "nearby_block", block: "crafting_table", radius: 6 },
        ],
      },
      perception,
    );

    expect(result.satisfied).toBe(true);
    expect(result.evidence).toContain("背包 stone_pickaxe=1/1");
    expect(result.evidence).toContain("背包 crafting_table=1/1");
  });

  it("坐标谓词同时核对维度和三维距离", () => {
    const perception = createPerceptionStub({
      self: { position: { x: 10, y: 64, z: -5 }, dimension: "overworld" },
    }).query;
    expect(
      evaluateGoalSuccess(
        {
          allOf: [
            {
              kind: "position_near",
              x: 12,
              y: 64,
              z: -5,
              radius: 3,
              dimension: "overworld",
            },
          ],
        },
        perception,
      ).satisfied,
    ).toBe(true);
    expect(
      evaluateGoalSuccess(
        {
          allOf: [
            {
              kind: "position_near",
              x: 12,
              y: 64,
              z: -5,
              radius: 3,
              dimension: "the_nether",
            },
          ],
        },
        perception,
      ).satisfied,
    ).toBe(false);
  });

  it("环境时段可直接表达天亮/入夜，不需要拿位置事实替代", () => {
    const perception = createPerceptionStub().query;
    expect(
      evaluateGoalSuccess(
        { allOf: [{ kind: "environment_phase", phase: "day" }] },
        perception,
      ).satisfied,
    ).toBe(true);
    const night = evaluateGoalSuccess(
      { allOf: [{ kind: "environment_phase", phase: "night" }] },
      perception,
    );
    expect(night.satisfied).toBe(false);
    expect(night.evidence).toContain("当前时段 day/night");
  });
});
