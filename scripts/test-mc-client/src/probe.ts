/**
 * 探针公共类型与运行器：每个探针输出 {id, status, evidence, durationMs}；
 * 异常一律捕获成 FAIL，不崩整个脚本；未配置 TEST_MC_HOST 时连服类探针统一 SKIP。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ProbeStatus = "PASS" | "FAIL" | "SKIP";

export const PROBE_IDS = [
  "F-01",
  "F-02",
  "F-03",
  "F-04",
  "F-05",
  "F-06",
  "F-07",
  "F-08",
  "F-09",
  "F-10",
] as const;
export type ProbeId = (typeof PROBE_IDS)[number];

export interface ProbeResult {
  id: ProbeId;
  status: ProbeStatus;
  /** 结构化证据（绝不含密钥；SKIP 时含 reason）。 */
  evidence: Record<string, unknown>;
  durationMs: number;
}

/** 探针相关环境变量的一次性读取（平台边界；读完转为明确值传入）。 */
export interface TestEnv {
  /** 未配置 → 连服类探针全 SKIP。 */
  host: string | undefined;
  port: number;
  username: string;
  /** TEST_MS_AUTH=1 才跑 Microsoft 登录（F-02）。 */
  msAuth: boolean;
  /** TEST_MC_OP=1 表示测试账户有管理员权限（F-03 命令子项）。 */
  op: boolean;
  /** VOXMIND_E2E_LLM=1 才跑真实模型调用（F-09）。 */
  e2eLlm: boolean;
}

export function readTestEnv(env: Record<string, string | undefined>): TestEnv {
  const rawPort = env["TEST_MC_PORT"];
  const parsedPort = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : NaN;
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 25565;
  const host = env["TEST_MC_HOST"];
  return {
    host: host !== undefined && host !== "" ? host : undefined,
    port,
    username: env["TEST_MC_USERNAME"] ?? "VoxProbe",
    msAuth: env["TEST_MS_AUTH"] === "1",
    op: env["TEST_MC_OP"] === "1",
    e2eLlm: env["VOXMIND_E2E_LLM"] === "1",
  };
}

export interface ProbeContext {
  env: TestEnv;
  /** --full：完整轮次（F-01 20 次循环等）。 */
  full: boolean;
  repoRoot: string;
  /** 进度输出（脚本入口用 console，测试可静音）。 */
  log: (msg: string) => void;
  /** 之前已跑探针的结果（F-07 引用 F-06）。 */
  prior: (id: ProbeId) => ProbeResult | undefined;
}

export interface ProbeDef {
  id: ProbeId;
  title: string;
  /** true 时未配置 TEST_MC_HOST 由运行器统一 SKIP。 */
  requiresServer: boolean;
  run(ctx: ProbeContext): Promise<{ status: ProbeStatus; evidence: Record<string, unknown> }>;
}

/**
 * 注册表元数据：实现模块惰性加载。连服探针的实现 import @voxmind/mc-adapter →
 * mineflayer-pathfinder（CJS），其 `goals` named export 在真实 Node ESM（tsx 直跑）
 * 下不可见（cjs-module-lexer 探不到 `goals: require(...)`，本机实测 2026-07-26）；
 * 惰性加载保证离线探针（F-08/F-09/F-10）不受牵连，加载失败也只 FAIL 单项不崩脚本。
 */
export interface ProbeMeta {
  id: ProbeId;
  title: string;
  requiresServer: boolean;
  load(): Promise<ProbeDef>;
}

export const NO_SERVER_REASON = "未配置测试服务器（TEST_MC_HOST 未设置）";

/** src/probe.ts → 仓库根（scripts/test-mc-client/src 向上 3 级）。 */
export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

export async function runProbe(meta: ProbeMeta, ctx: ProbeContext): Promise<ProbeResult> {
  if (meta.requiresServer && ctx.env.host === undefined) {
    return {
      id: meta.id,
      status: "SKIP",
      evidence: { reason: NO_SERVER_REASON },
      durationMs: 0,
    };
  }
  const t0 = performance.now();
  try {
    const def = await meta.load();
    const partial = await def.run(ctx);
    return { id: meta.id, ...partial, durationMs: Math.round(performance.now() - t0) };
  } catch (e) {
    // 探针加载/执行的未捕获异常 → FAIL（绝不让单个探针崩掉整个脚本）
    const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    return {
      id: meta.id,
      status: "FAIL",
      evidence: { uncaughtError: detail },
      durationMs: Math.round(performance.now() - t0),
    };
  }
}
