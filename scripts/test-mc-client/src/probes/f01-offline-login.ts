/**
 * F-01 offline 登录/断开/重连：connect/disconnect 循环（默认 3 次，--full 20 次），
 * 每次核验 status 变迁与 spawn；证据含每轮耗时、RSS 与失败原因（资源泄漏线索）。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { withTimeout } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { buildServerConfig, createProbeAdapter, CONNECT_TIMEOUT_MS, sleep } from "../mc-helpers";

interface CycleEvidence {
  cycle: number;
  connectMs: number;
  spawned: boolean;
  statusAfterConnect: string;
  statusAfterDisconnect: string;
  rssMB: number;
  error?: string;
}

export const probeF01: ProbeDef = {
  id: "F-01",
  title: "offline 登录/断开/重连循环",
  requiresServer: true,
  async run(ctx) {
    const cycles = ctx.full ? 20 : 3;
    const cfg = buildServerConfig(ctx.env);
    const adapter = createProbeAdapter();
    const results: CycleEvidence[] = [];
    const failures: string[] = [];
    const rssStartMB = Math.round(process.memoryUsage().rss / 1024 / 1024);

    for (let cycle = 1; cycle <= cycles; cycle++) {
      const t0 = performance.now();
      let spawned = false;
      let error: string | undefined;
      try {
        const r = await withTimeout(adapter.lifecycle.connect(cfg), CONNECT_TIMEOUT_MS, "connect");
        if (!r.ok) {
          error = `${r.error.code}: ${r.error.message}`;
        } else {
          spawned = adapter.world.view().self() !== null;
          if (adapter.lifecycle.status() !== "connected") {
            error = `connect 后 status=${adapter.lifecycle.status()}（预期 connected）`;
          } else if (!spawned) {
            error = "connect resolve 但 view.self() 为 null（spawn 未确认）";
          }
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      await adapter.lifecycle.disconnect();
      const statusAfterDisconnect = adapter.lifecycle.status();
      if (error === undefined && statusAfterDisconnect !== "disconnected") {
        error = `disconnect 后 status=${statusAfterDisconnect}（预期 disconnected）`;
      }
      const entry: CycleEvidence = {
        cycle,
        connectMs: Math.round(performance.now() - t0),
        spawned,
        statusAfterConnect: error === undefined ? "connected" : adapter.lifecycle.status(),
        statusAfterDisconnect,
        rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
        ...(error !== undefined ? { error } : {}),
      };
      results.push(entry);
      if (error !== undefined) failures.push(`cycle ${cycle}: ${error}`);
      ctx.log(`  F-01 cycle ${cycle}/${cycles}: ${error === undefined ? "ok" : `FAIL(${error})`}`);
      await sleep(1000); // 服务器释放会话
    }

    const rssEndMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
    return {
      status: failures.length === 0 ? "PASS" : "FAIL",
      evidence: {
        cycles,
        okCycles: cycles - failures.length,
        failures,
        rssStartMB,
        rssEndMB,
        rssGrowthMB: rssEndMB - rssStartMB,
        perCycle: results,
      },
    };
  },
};
