/**
 * M0 可行性闸门探针（Wave F 实现）：F-01~F-10 逐项探针，读 TEST_MC_HOST/TEST_MC_PORT
 * 连接外部预配置 1.21.1 测试服务器（VoxMind 不启动/管理服务器，docs/00.4）。
 * 用法：& node tsx scripts/test-mc-client/src/main.ts [--probe F-01|...|F-10|all] [--full]
 * 未配置 TEST_MC_HOST 时：连服类探针（F-01~F-07）明确打印 SKIP（不伪装通过）；
 * F-08（minecraft-data 加载）与 F-10（进程监督）离线可跑；F-09（模型协议）需
 * VOXMIND_E2E_LLM=1 与 config/local.json 端点配置。
 * 每项探针输出 PASS/FAIL/SKIP + 结构化证据，汇总打印表格、写 last-run.json、
 * 并按结果生成 support-matrix 更新建议（全部相关项 PASS 才建议 verified）。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseCliArgs } from "./cli";
import { NO_SERVER_REASON, readTestEnv, REPO_ROOT, runProbe } from "./probe";
import type { ProbeContext, ProbeId, ProbeResult } from "./probe";
import { PROBES } from "./probes/registry";
import { buildReport, buildSupportMatrixAdvice, renderTable, writeReportJson } from "./report";

const LAST_RUN_JSON = path.join(REPO_ROOT, "scripts", "test-mc-client", "last-run.json");

async function run(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(2);
  }
  const { probe, full } = parsed.value;

  const env = readTestEnv(process.env);
  const results: ProbeResult[] = [];
  const ctx: ProbeContext = {
    env,
    full,
    repoRoot: REPO_ROOT,
    log: (msg) => console.log(msg),
    prior: (id: ProbeId) => results.find((r) => r.id === id),
  };

  const selected = probe === "all" ? PROBES : PROBES.filter((p) => p.id === probe);
  console.log(
    `VoxMind M0 可行性闸门探针（${selected.length} 项，--full=${String(full)}）` +
      (env.host === undefined
        ? `\n注意：${NO_SERVER_REASON} → 连服类探针将 SKIP`
        : `\n目标服务器：${env.host}:${env.port}（用户名 ${env.username}，offline）`),
  );

  for (const def of selected) {
    console.log(`\n▶ ${def.id} ${def.title}`);
    const r = await runProbe(def, ctx);
    results.push(r);
    const reasonSuffix =
      r.status === "SKIP" && typeof r.evidence["reason"] === "string"
        ? `：${String(r.evidence["reason"])}`
        : "";
    console.log(`  → ${r.status}（${r.durationMs}ms）${reasonSuffix}`);
  }

  const report = buildReport(results, { full });
  console.log(`\n${renderTable(report)}\n`);
  console.log(buildSupportMatrixAdvice(results));
  try {
    writeReportJson(report, LAST_RUN_JSON);
    console.log(`\n完整结构化证据已写入：${LAST_RUN_JSON}`);
  } catch (e) {
    console.error(`last-run.json 写入失败：${e instanceof Error ? e.message : String(e)}`);
  }

  // mineflayer/socket 偶留存活句柄：显式退出，退出码 = 是否有 FAIL
  process.exit(report.summary.fail > 0 ? 1 : 0);
}

// 仅作为入口直跑时执行（被测试 import 时不执行）；Windows 盘符大小写不敏感比较
const argv1 = process.argv[1];
const isMainEntry =
  argv1 !== undefined &&
  pathToFileURL(path.resolve(argv1)).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMainEntry) {
  run().catch((e: unknown) => {
    console.error(`探针脚本未预期崩溃：${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    process.exit(1);
  });
}
