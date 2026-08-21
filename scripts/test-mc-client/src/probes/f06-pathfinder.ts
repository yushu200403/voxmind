/**
 * F-06 pathfinder：优先用可见生物脚下的真实地面坐标，再用几何基准方向，
 * 通过分片 pathProbe 选择约 32 格可达目标并执行 moveTo；
 * perf_hooks monitorEventLoopDelay 全程采样
 * 事件循环延迟（判据 p99 ≤ 100ms，docs/18.3）；随后验证 stopAll 能及时中断在途寻路。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Vec3 } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { sleep, withConnectedAdapter } from "../mc-helpers";

const LAG_P99_BUDGET_MS = 100;
const MOVE_TIMEOUT_MS = 60_000;
const STOP_RESOLVE_BUDGET_MS = 5_000;
const TARGET_PROBE_BUDGET_MS = 2_000;
const WORLD_SETTLE_MS = 1_500;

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
      // spawn 只表示登录完成，不表示 32–40 格目标区块已全部到达客户端。
      await sleep(WORLD_SETTLE_MS);
      const self = adapter.world.view().self();
      if (self === null) throw new Error("spawn 后 view.self() 为 null");
      const start: Vec3 = { ...self.position };
      const observedTargets = adapter.world.view().entities()
        .map((entity) => ({
          entity,
          horizontalDistance: Math.hypot(
            entity.position.x - start.x,
            entity.position.z - start.z,
          ),
        }))
        .filter(
          ({ entity, horizontalDistance }) =>
            (entity.category === "passive" || entity.category === "neutral") &&
            horizontalDistance >= 28 &&
            horizontalDistance <= 48,
        )
        .sort((a, b) => Math.abs(a.horizontalDistance - 32) - Math.abs(b.horizontalDistance - 32))
        .slice(0, 12)
        .map(({ entity }) => ({
          source: `entity:${entity.kind}#${entity.id}`,
          pos: { ...entity.position },
        }));
      const rootHalf = 1 / Math.sqrt(2);
      const directions = [
        { label: "+x", dx: 1, dz: 0 },
        { label: "-x", dx: -1, dz: 0 },
        { label: "+z", dx: 0, dz: 1 },
        { label: "-z", dx: 0, dz: -1 },
        { label: "+x+z", dx: rootHalf, dz: rootHalf },
        { label: "+x-z", dx: rootHalf, dz: -rootHalf },
        { label: "-x+z", dx: -rootHalf, dz: rootHalf },
        { label: "-x-z", dx: -rootHalf, dz: -rootHalf },
      ] as const;
      const anchor = {
        x: Math.floor(start.x) + 0.5,
        z: Math.floor(start.z) + 0.5,
      };
      const distances = [32, 31, 33, 30, 34, 29, 35, 28, 36, 37, 38, 39, 40];
      const geometricTargets: Array<{ source: string; pos: Vec3 }> = distances
        .flatMap((distance) =>
          directions.map((direction) => ({
            source: `geometry:${direction.label}@${distance}`,
            pos: {
              x: Math.floor(anchor.x + direction.dx * distance) + 0.5,
              y: start.y,
              z: Math.floor(anchor.z + direction.dz * distance) + 0.5,
            },
          })),
        );
      // 动态实体只适合作为后备：它可能站在栅栏、树叶、水边等 Pathfinder
      // 能预规划、却会在实际物理推进中反复重算的位置。固定方块中心才是可复现基准。
      const targetCandidates = [...geometricTargets, ...observedTargets];
      const targetProbes: Array<{ source: string; target: Vec3; result: string }> = [];
      let target: Vec3 | null = null;
      for (const candidate of targetCandidates) {
        const result = await adapter.world.view().pathProbe(candidate.pos, TARGET_PROBE_BUDGET_MS);
        targetProbes.push({ source: candidate.source, target: candidate.pos, result });
        if (result === "reachable") {
          target = candidate.pos;
          break;
        }
      }
      if (target === null) {
        return {
          status: "FAIL" as const,
          evidence: {
            error: "28–40 格方块中心与可见生物候选中未找到预算内可达目标（unknown 可能表示区块未加载或规划超时）",
            start,
            worldSettleMs: WORLD_SETTLE_MS,
            targetProbeBudgetMs: TARGET_PROBE_BUDGET_MS,
            targetProbes,
          },
        };
      }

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

      // pathfinder.stop() 要到下一个 physics tick 才发出 path_stop；先跨过该 tick，
      // 否则新的 goto 会误收旧 path_stop 并立刻以 PathStopped 失败。
      await sleep(100);
      // 急停可能发生在跳跃途中；再有限等待重新落地，然后启动复位寻路。
      let settledOnGround = adapter.world.view().self()?.onGround === true;
      for (let i = 0; !settledOnGround && i < 20; i++) {
        await sleep(100);
        settledOnGround = adapter.world.view().self()?.onGround === true;
      }

      // 急停只验证中断语义；随后必须重新走回起点，避免多次探针把持久玩家位置越推越远。
      const cleanupStarted = performance.now();
      const cleanupResult = await adapter.act.moveTo(
        { kind: "pos", pos: start, range: 0 },
        { timeoutMs: MOVE_TIMEOUT_MS },
      );
      await adapter.act.stopAll();
      await sleep(250);
      const cleanupPosition = adapter.world.view().self()?.position;
      const cleanupPositionOk =
        cleanupPosition !== undefined &&
        Math.floor(cleanupPosition.x) === Math.floor(start.x) &&
        Math.floor(cleanupPosition.y) === Math.floor(start.y) &&
        Math.floor(cleanupPosition.z) === Math.floor(start.z);
      const cleanup = {
        ok: cleanupResult.ok && cleanupPositionOk,
        ms: Math.round(performance.now() - cleanupStarted),
        position: cleanupPosition ?? null,
        ...(cleanupResult.ok && cleanupPositionOk
          ? {}
          : {
              failure: cleanupResult.ok
                ? "position-not-restored"
                : cleanupResult.error.reason.kind,
              ...(!cleanupResult.ok && "detail" in cleanupResult.error.reason
                ? { failureDetail: cleanupResult.error.reason.detail }
                : {}),
            }),
        settledOnGround,
      };

      const movePassed = moveResult.ok;
      return {
        status: movePassed && lagOk && stopTest.ok && cleanup.ok ? ("PASS" as const) : ("FAIL" as const),
        evidence: {
          move: {
            ok: moveResult.ok,
            ms: moveMs,
            distance: Math.round(Math.hypot(
              start.x - target.x,
              start.y - target.y,
              start.z - target.z,
            ) * 10) / 10,
            start,
            target,
            targetProbes,
            worldSettleMs: WORLD_SETTLE_MS,
            distanceLeft,
            ...(moveResult.ok
              ? {}
              : {
                  failure: moveResult.error.reason.kind,
                  failureDetail:
                    "detail" in moveResult.error.reason
                      ? moveResult.error.reason.detail
                      : moveResult.error.observations,
                }),
          },
          eventLoopLag: { ...lag, budgetP99Ms: LAG_P99_BUDGET_MS, withinBudget: lagOk },
          stopAll: stopTest,
          cleanup,
          note: "跨水域/挖掘搭路等地形族测试需在真机按 0.4 剧本补测；此探针优先使用稳定方块中心，并以可见生物脚下坐标作后备，覆盖预算内预探测后的可达长距目标 + 中断",
        },
      };
    });
  },
};
