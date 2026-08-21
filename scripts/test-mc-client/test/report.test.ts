/** 报告聚合、JSON 落盘与 support-matrix 建议政策。 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProbeResult } from "../src/probe";
import {
  buildReport,
  buildSupportMatrixAdvice,
  renderTable,
  writeReportJson,
} from "../src/report";

const mk = (id: ProbeResult["id"], status: ProbeResult["status"]): ProbeResult => ({
  id,
  status,
  evidence: status === "SKIP" ? { reason: "测试原因" } : {},
  durationMs: 5,
});

const ALL_PASS: ProbeResult[] = [
  mk("F-01", "PASS"),
  mk("F-02", "SKIP"),
  mk("F-03", "PASS"),
  mk("F-04", "PASS"),
  mk("F-05", "PASS"),
  mk("F-06", "PASS"),
  mk("F-07", "PASS"),
  mk("F-08", "PASS"),
  mk("F-09", "SKIP"),
  mk("F-10", "PASS"),
];

describe("report aggregation", () => {
  it("summarize/renderTable 统计与展示一致", () => {
    const report = buildReport(ALL_PASS, { full: false, ranAt: "2026-07-26T00:00:00Z" });
    expect(report.summary).toEqual({ pass: 8, fail: 0, skip: 2, total: 10 });
    const table = renderTable(report);
    expect(table).toContain("F-01");
    expect(table).toContain("PASS 8 / FAIL 0 / SKIP 2");
  });

  it("JSON 落盘后可原样读回", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "voxmind-report-"));
    const file = path.join(dir, "last-run.json");
    const report = buildReport(ALL_PASS, { full: true, ranAt: "2026-07-26T00:00:00Z" });
    writeReportJson(report, file);
    const roundTrip: unknown = JSON.parse(readFileSync(file, "utf8"));
    expect(roundTrip).toEqual(report);
  });

  it("相关项全 PASS → 建议晋升 verified；F-02/F-09 的 SKIP 不阻塞", () => {
    const advice = buildSupportMatrixAdvice(ALL_PASS);
    expect(advice).toContain("verified");
    expect(advice).not.toContain("保持 candidate");
  });

  it("F-07 总体 PASS 但插件子项 SKIP → 对应候选仍保持 candidate", () => {
    const withPendingPlugin = ALL_PASS.map((result) =>
      result.id === "F-07"
        ? {
            ...result,
            evidence: {
              plugins: [
                { plugin: "mineflayer-pathfinder", status: "PASS" },
                { plugin: "mineflayer-collectblock", status: "SKIP" },
              ],
            },
          }
        : result,
    );
    const advice = buildSupportMatrixAdvice(withPendingPlugin);
    expect(advice).toContain("mineflayer-collectblock=SKIP");
    expect(advice).toContain("必须保持 candidate");
  });

  it("任一相关项非 PASS（含 SKIP）→ 保持 candidate", () => {
    const withFail = ALL_PASS.map((r) => (r.id === "F-06" ? mk("F-06", "FAIL") : r));
    expect(buildSupportMatrixAdvice(withFail)).toContain("保持 candidate");
    const withSkip = ALL_PASS.map((r) => (r.id === "F-01" ? mk("F-01", "SKIP") : r));
    const advice = buildSupportMatrixAdvice(withSkip);
    expect(advice).toContain("保持 candidate");
    expect(advice).toContain("F-01=SKIP");
  });
});
