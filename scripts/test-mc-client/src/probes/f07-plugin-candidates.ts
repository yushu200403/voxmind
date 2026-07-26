/**
 * F-07 插件候选：pathfinder 直接引用 F-06 结果；collectblock/pvp/tool/auto-eat/
 * armor-manager 未安装 → 诚实 SKIP（按 docs/00.3 政策：候选插件未进 support-matrix
 * verified 集合前不得成为依赖，因此仓库根本没有安装它们）。
 * @doc docs/00-feasibility-audit.md#03-现实依赖核验
 */
import { createRequire } from "node:module";
import type { ProbeDef } from "../probe";

const CANDIDATES = [
  "mineflayer-collectblock",
  "mineflayer-pvp",
  "mineflayer-tool",
  "mineflayer-auto-eat",
  "mineflayer-armor-manager",
] as const;

const require_ = createRequire(import.meta.url);

function isInstalled(pkg: string): boolean {
  try {
    require_.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

export const probeF07: ProbeDef = {
  id: "F-07",
  title: "插件候选逐一核验",
  requiresServer: true,
  run(ctx) {
    const f06 = ctx.prior("F-06");
    const pathfinderEntry = {
      plugin: "mineflayer-pathfinder",
      status: f06?.status ?? "SKIP",
      detail:
        f06 !== undefined
          ? `结果引用 F-06（${f06.status}）`
          : "F-06 未在本轮运行（单探针模式请先跑 F-06 或用 --probe all）",
    };
    const candidateEntries = CANDIDATES.map((pkg) => ({
      plugin: pkg,
      status: "SKIP" as const,
      detail: isInstalled(pkg)
        ? "installed-but-untested：已安装但无自动化契约测试，不得计入 verified"
        : "candidate-not-installed，按 00.3 政策未进 verified 不引入",
    }));

    // 总体状态：唯一被实测的插件是 pathfinder（F-06）；候选全部如实 SKIP。
    const status =
      pathfinderEntry.status === "PASS"
        ? ("PASS" as const)
        : pathfinderEntry.status === "FAIL"
          ? ("FAIL" as const)
          : ("SKIP" as const);
    return Promise.resolve({
      status,
      evidence: {
        plugins: [pathfinderEntry, ...candidateEntries],
        policy: "docs/00.3：每插件独立验证，未 verified 不得成为生产必需依赖；失效必须显式暴露",
      },
    });
  },
};
