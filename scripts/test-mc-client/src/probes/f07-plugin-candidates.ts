/**
 * F-07 插件候选：pathfinder 直接引用 F-06 结果；其他插件在没有独立真服场景时
 * 诚实 SKIP。已接入候选可有离线契约测试，但不能据此进入 verified。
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

const adapterRequire = createRequire(
  new URL("../../../../packages/mc-adapter/package.json", import.meta.url),
);
const OFFLINE_CONTRACT_TESTED = new Set<string>(["mineflayer-collectblock", "mineflayer-tool"]);

function isInstalled(pkg: string): boolean {
  try {
    if (pkg === "mineflayer-tool") {
      const collectBlockEntry = adapterRequire.resolve("mineflayer-collectblock");
      createRequire(collectBlockEntry).resolve(pkg);
    } else {
      adapterRequire.resolve(pkg);
    }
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
        ? OFFLINE_CONTRACT_TESTED.has(pkg)
          ? "installed-offline-tested：已接入并通过离线契约测试，但尚无 F-07 真服场景，不得计入 verified"
          : "installed-but-untested：已安装但尚无独立自动化验证，不得计入 verified"
        : "candidate-not-installed：尚未接入当前 Adapter",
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
