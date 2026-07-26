/** 离线 SKIP 路径：无 TEST_MC_HOST → 连服探针 SKIP；无 VOXMIND_E2E_LLM → F-09 SKIP。 */
import { describe, expect, it } from "vitest";
import { NO_SERVER_REASON, readTestEnv, runProbe } from "../src/probe";
import type { ProbeId, ProbeMeta } from "../src/probe";
import { PROBES } from "../src/probes/registry";
import { offlineCtx } from "./helpers";

const meta = (id: ProbeId): ProbeMeta => {
  const m = PROBES.find((p) => p.id === id);
  if (m === undefined) throw new Error(`registry 缺 ${id}`);
  return m;
};

describe("offline SKIP paths", () => {
  it("无 TEST_MC_HOST 时 F-01 返回 SKIP + 明确原因", async () => {
    const r = await runProbe(meta("F-01"), offlineCtx());
    expect(r.id).toBe("F-01");
    expect(r.status).toBe("SKIP");
    expect(r.evidence["reason"]).toBe(NO_SERVER_REASON);
  });

  it("无 TEST_MC_HOST 时 F-02 同样 SKIP（不因 TEST_MS_AUTH 缺席误报 FAIL）", async () => {
    const r = await runProbe(meta("F-02"), offlineCtx());
    expect(r.status).toBe("SKIP");
  });

  it("未设 VOXMIND_E2E_LLM 时 F-09 返回 SKIP 并引用离线契约测试覆盖", async () => {
    const r = await runProbe(meta("F-09"), offlineCtx());
    expect(r.status).toBe("SKIP");
    expect(String(r.evidence["reason"])).toContain("VOXMIND_E2E_LLM");
    expect(String(r.evidence["offlineCoverage"])).toContain("FakeProvider");
  });

  it("readTestEnv 默认值：端口 25565、用户名 VoxProbe；非法端口回退默认", () => {
    expect(readTestEnv({})).toMatchObject({ host: undefined, port: 25565, username: "VoxProbe" });
    expect(readTestEnv({ TEST_MC_PORT: "abc" }).port).toBe(25565);
    expect(readTestEnv({ TEST_MC_HOST: "10.0.0.2", TEST_MC_PORT: "25570" })).toMatchObject({
      host: "10.0.0.2",
      port: 25570,
    });
  });
});
