/** F-08 真实运行：minecraft-data 1.21.1 离线加载与核心名单核验必须 PASS。 */
import { describe, expect, it } from "vitest";
import { runProbe } from "../src/probe";
import { PROBES } from "../src/probes/registry";
import { offlineCtx } from "./helpers";

describe("F-08 version data (real run)", () => {
  it("离线真实跑 PASS：20 个核心名 + 关键配方 + 策展熔炼/燃料/食物", async () => {
    const metaF08 = PROBES.find((p) => p.id === "F-08");
    if (metaF08 === undefined) throw new Error("registry 缺 F-08");
    const r = await runProbe(metaF08, offlineCtx());
    expect(r.status).toBe("PASS");
    expect(r.evidence["mcVersion"]).toBe("1.21.1");
    expect(r.evidence["missing"]).toEqual([]);
    expect(r.evidence["recipesMissing"]).toEqual([]);
    const recipeCounts = r.evidence["recipeCounts"] as Record<string, number>;
    expect(recipeCounts["iron_pickaxe"]).toBeGreaterThan(0);
    expect(recipeCounts["white_bed"]).toBeGreaterThan(0);
    expect(recipeCounts["ender_eye"]).toBeGreaterThan(0);
    expect(r.evidence["smeltingIronIngot"]).toEqual({ input: "raw_iron", output: "iron_ingot" });
  });
});
