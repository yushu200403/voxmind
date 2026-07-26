/** 探针注册表完整性：10 项、id 与 docs/00.4 一一对应且唯一、惰性加载可用。 */
import { describe, expect, it } from "vitest";
import { PROBE_IDS } from "../src/probe";
import { PROBES } from "../src/probes/registry";

describe("probe registry", () => {
  it("包含 F-01~F-10 共 10 项且顺序唯一", () => {
    expect(PROBES).toHaveLength(10);
    expect(PROBES.map((p) => p.id)).toEqual([...PROBE_IDS]);
    expect(new Set(PROBES.map((p) => p.id)).size).toBe(10);
  });

  it("每项都有标题与 load 函数；连服类探针标记 requiresServer", () => {
    for (const p of PROBES) {
      expect(p.title.length).toBeGreaterThan(0);
      expect(typeof p.load).toBe("function");
    }
    const serverIds = PROBES.filter((p) => p.requiresServer).map((p) => p.id);
    expect(serverIds).toEqual(["F-01", "F-02", "F-03", "F-04", "F-05", "F-06", "F-07"]);
  });

  it("全部 10 项实现模块可加载且 id/title/requiresServer 与元数据一致", async () => {
    for (const meta of PROBES) {
      const def = await meta.load();
      expect(def.id).toBe(meta.id);
      expect(def.title).toBe(meta.title);
      expect(def.requiresServer).toBe(meta.requiresServer);
      expect(typeof def.run).toBe("function");
    }
  });
});
