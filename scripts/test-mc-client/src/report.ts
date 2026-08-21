/**
 * 汇总报告：终端表格 + JSON 落盘（last-run.json）+ support-matrix 更新建议。
 * 建议政策（docs/00.4 / 10.4）：只有全部相关探针 PASS 才建议 candidate→verified。
 */
import { writeFileSync } from "node:fs";
import type { ProbeResult, ProbeStatus } from "./probe";

export interface RunReport {
  ranAt: string;
  full: boolean;
  results: ProbeResult[];
  summary: { pass: number; fail: number; skip: number; total: number };
}

export function summarize(results: ProbeResult[]): RunReport["summary"] {
  const count = (s: ProbeStatus): number => results.filter((r) => r.status === s).length;
  return { pass: count("PASS"), fail: count("FAIL"), skip: count("SKIP"), total: results.length };
}

export function buildReport(results: ProbeResult[], opts: { full: boolean; ranAt?: string }): RunReport {
  return {
    ranAt: opts.ranAt ?? new Date().toISOString(),
    full: opts.full,
    results,
    summary: summarize(results),
  };
}

function shortEvidence(r: ProbeResult): string {
  if (r.status === "SKIP") {
    const reason = r.evidence["reason"];
    return typeof reason === "string" ? reason : "skipped";
  }
  if (r.status === "FAIL") {
    for (const key of ["error", "uncaughtError", "failures"]) {
      const v = r.evidence[key];
      if (typeof v === "string") return v;
      if (Array.isArray(v) && v.length > 0) return String(v[0]);
    }
    return "见 last-run.json 详情";
  }
  return "ok";
}

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

export function renderTable(report: RunReport): string {
  const lines: string[] = [];
  const header = `${"探针".padEnd(6)} ${"状态".padEnd(5)} ${"耗时".padStart(8)}  证据摘要`;
  lines.push(header);
  lines.push("-".repeat(88));
  for (const r of report.results) {
    lines.push(
      `${r.id.padEnd(6)} ${r.status.padEnd(5)} ${`${r.durationMs}ms`.padStart(8)}  ${clip(shortEvidence(r), 60)}`,
    );
  }
  lines.push("-".repeat(88));
  const s = report.summary;
  lines.push(`PASS ${s.pass} / FAIL ${s.fail} / SKIP ${s.skip}（共 ${s.total}；--full=${String(report.full)}）`);
  return lines.join("\n");
}

/** 与 mineflayer 版本组合 verified 判定相关的探针（Microsoft 登录与模型协议不在其内）。 */
export const VERIFIED_RELEVANT_IDS = ["F-01", "F-03", "F-04", "F-05", "F-06", "F-07", "F-08"] as const;

function pendingPluginEvidence(result: ProbeResult | null): string[] {
  if (result?.id !== "F-07") return [];
  const plugins = result.evidence["plugins"];
  if (!Array.isArray(plugins)) return [];
  return plugins.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const plugin = Reflect.get(entry, "plugin");
    const status = Reflect.get(entry, "status");
    return typeof plugin === "string" && status !== "PASS" ? [`${plugin}=${String(status)}`] : [];
  });
}

export function buildSupportMatrixAdvice(results: ProbeResult[]): string {
  const relevant = VERIFIED_RELEVANT_IDS.map(
    (id) => results.find((r) => r.id === id) ?? null,
  );
  const missing = VERIFIED_RELEVANT_IDS.filter((_, i) => relevant[i] === null);
  const notPassed = relevant
    .filter((r): r is ProbeResult => r !== null && r.status !== "PASS")
    .map((r) => `${r.id}=${r.status}`);

  if (missing.length === 0 && notPassed.length === 0) {
    const pendingPlugins = pendingPluginEvidence(
      results.find((result) => result.id === "F-07") ?? null,
    );
    if (pendingPlugins.length > 0) {
      return [
        "support-matrix 更新建议：核心相关探针（F-01/F-03~F-08）全部 PASS，pathfinder 组合可刷新真服证据。",
        `F-07 子项尚未通过：${pendingPlugins.join("；")}。`,
        "包含这些插件的 candidate 组合必须保持 candidate，待各自真服场景 PASS 后再晋升 verified。",
      ].join("\n");
    }
    return [
      "support-matrix 更新建议：相关探针（F-01/F-03~F-08）全部 PASS。",
      "可将 packages/mc-adapter/support-matrix.json 中对应 candidate 组合晋升为 verified，",
      "并记录本次运行时间与服务器信息作为证据（10.4.1）。",
    ].join("\n");
  }
  const details = [
    ...notPassed.map((s) => `未通过：${s}`),
    ...missing.map((id) => `未运行：${id}`),
  ];
  return [
    "support-matrix 更新建议：保持 candidate，不得晋升 verified。",
    `阻塞项：${details.join("；")}`,
    "（政策 docs/00.4：只有相关项全部 PASS 才可 candidate→verified；SKIP 不算通过）",
  ].join("\n");
}

export function writeReportJson(report: RunReport, filePath: string): void {
  writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
