/**
 * F-06 pathfinder：moveTo 32 格外目标，perf_hooks monitorEventLoopDelay 全程采样
 * 事件循环延迟（判据 p99 ≤ 100ms，docs/18.3）；随后验证 stopAll 能及时中断在途寻路。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Vec3 } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { sleep, withConnectedAdapter } from "../mc-helpers";

const LAG_P99_BUDGET_MS = 100;
const MOVE_TIMEOUT_MS = 120_000;
const STOP_RESOLVE_BUDGET_MS = 5_000;

export const probeF06: ProbeDef = {
  id: "F-06",
  title: "pathfinder 长距寻路 + 事件循环延迟 + 急停",
  requiresServer: true,
  run(ctx) {
    return withConnectedAdapter(ctx.env, async (adapter) => {
      if (!adapter.caps.has("pathfinder")) {
        return {
          status: "FAIL" as const,
          evidence: { error: "pathfinder 插件未加载（caps.has('pathfinder')=false）" },
        };
      }
      const self = adapter.world.view().self();
      if (self === null) throw new Error("spawn 后 view.self() 为 null");
      const start: Vec3 = { ...self.position };
      const target: Vec3 = { x: start.x + 32, y: start.y, z: start.z };

      // —— 长距寻路 + 事件循环延迟采样 ——
      const histogram = monitorEventLoopDelay({ resolution: 10 });
      histogram.enable();
      const t0 = performance.now();
      const moveResult = await adapter.act.moveTo(
        { kind: "pos", pos: target, range: 3 },
        { timeoutMs: MOVE_TIMEOUT_MS },
      );
      const moveMs = Math.round(performance.now() - t0);
      histogram.disable();

      const toMs = (ns: number): number => Math.round((ns / 1e6) * 10) / 10;
      const lag = {
        meanMs: toMs(histogram.mean),
        p50Ms: toMs(histogram.percentile(50)),
        p99Ms: toMs(histogram.percentile(99)),
        maxMs: toMs(histogram.max),
        samples: histogram.count,
      };
      const lagOk = lag.p99Ms <= LAG_P99_BUDGET_MS;

      const arrived = adapter.world.view().self();
      const distanceLeft =
        arrived !== null
          ? Math.round(
              Math.hypot(
                arrived.position.x - target.x,
                arrived.position.y - target.y,
                arrived.position.z - target.z,
              ) * 10,
            ) / 10
          : null;

      // —— stopAll 中断测试：往回走，2s 后急停，期待 moveTo 迅速以 aborted 收尾 ——
      const backPromise = adapter.act.moveTo(
        { kind: "pos", pos: start, range: 1 },
        { timeoutMs: MOVE_TIMEOUT_MS },
      );
      await sleep(2000);
      const tStop = performance.now();
      await adapter.act.stopAll();
      const raced = await Promise.race([
        backPromise.then((r) => ({ timedOut: false as const, result: r })),
        sleep(STOP_RESOLVE_BUDGET_MS).then(() => ({ timedOut: true as const })),
      ]);
      const stopMs = Math.round(performance.now() - tStop);
      const stopTest = raced.timedOut
        ? { ok: false, detail: `stopAll 后 ${STOP_RESOLVE_BUDGET_MS}ms 内 moveTo 未收尾` }
        : {
            ok: true,
            resolveMs: stopMs,
            resolvedAs: raced.result.ok
              ? "ok（2s 内已抵达）"
              : `err:${raced.result.error.reason.kind}`,
          };

      const movePassed = moveResult.ok;
      return {
        status: movePassed && lagOk && stopTest.ok ? ("PASS" as const) : ("FAIL" as const),
        evidence: {
          move: {
            ok: moveResult.ok,
            ms: moveMs,
            distance: 32,
            distanceLeft,
            ...(moveResult.ok ? {} : { failure: moveResult.error.reason.kind }),
          },
          eventLoopLag: { ...lag, budgetP99Ms: LAG_P99_BUDGET_MS, withinBudget: lagOk },
          stopAll: stopTest,
          note: "跨水域/挖掘搭路等地形族测试需在真机按 0.4 剧本补测；此探针覆盖平原长距 + 中断",
        },
      };
    });
  },
};
