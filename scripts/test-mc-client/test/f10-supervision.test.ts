/**
 * F-10 真实运行：runtime-host 真 fork 心跳子进程（dummy-player fixture）→
 * SIGKILL 强杀 → 断言退避后 respawn 恢复 running → 优雅停止。真实进程测试，60s 超时。
 */
import { describe, expect, it } from "vitest";
import { runF10 } from "../src/probes/f10-process-supervision";

describe("F-10 process supervision (real fork)", () => {
  it("强杀后 host 退避 respawn，状态轨迹含 crashed→restarting→running", { timeout: 60_000 }, async () => {
    const r = await runF10({ kills: 1 });
    expect(r.evidence["statusTrail"]).toBeDefined();
    expect(r.status).toBe("PASS");
    expect(r.evidence["crashDetected"]).toBe(true);
    expect(r.evidence["restartingObserved"]).toBe(true);
    const respawns = r.evidence["respawns"] as Array<{ respawnMs: number }>;
    expect(respawns).toHaveLength(1);
    const first = respawns[0];
    expect(first).toBeDefined();
    if (first !== undefined) {
      expect(first.respawnMs).toBeGreaterThan(0);
      expect(first.respawnMs).toBeLessThan(30_000);
    }
    const trail = (r.evidence["statusTrail"] as Array<{ status: string }>).map((e) => e.status);
    expect(trail).toContain("crashed");
    expect(trail).toContain("restarting");
    expect(trail.filter((s) => s === "running").length).toBeGreaterThanOrEqual(2);
    expect(trail[trail.length - 1]).toBe("stopped");
  });
});
