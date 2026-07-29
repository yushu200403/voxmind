/**
 * 计量（8.7）：内存环形缓冲 + meterSink 回调（控制面落库用）+ 窗口聚合。
 * usd 未知（无单价）的记录使聚合 usdKnown=false —— 预算护栏只在金额可知时拦截。
 * @doc docs/08-model-layer.md#87-成本治理
 */
import type { IModelMeter, MeterRecord } from "./contracts";

export function createMeter(opts?: {
  /** 环形容量（默认 4096 条）。 */
  capacity?: number;
  sink?: (r: MeterRecord) => void;
}): IModelMeter {
  const capacity = opts?.capacity ?? 4096;
  const ring: MeterRecord[] = [];
  let head = 0;

  return {
    record(r: MeterRecord): void {
      if (ring.length < capacity) {
        ring.push(r);
      } else {
        ring[head] = r;
        head = (head + 1) % capacity;
      }
      opts?.sink?.(r);
    },
    spentSince(
      playerId: string,
      sinceTs: number,
      filter?: { agentId?: string; endpointId?: string; model?: string },
    ): { usd: number; usdKnown: boolean; tokens: number } {
      let usd = 0;
      let tokens = 0;
      let usdKnown = true;
      for (const r of ring) {
        if (r.playerId !== playerId || r.ts < sinceTs) continue;
        if (filter?.agentId !== undefined && r.agentId !== filter.agentId) continue;
        if (filter?.endpointId !== undefined && r.endpointId !== filter.endpointId) continue;
        if (filter?.model !== undefined && r.model !== filter.model) continue;
        tokens += r.usage.inputTokens + r.usage.outputTokens;
        if (r.usd === undefined) usdKnown = false;
        else usd += r.usd;
      }
      return { usd, usdKnown, tokens };
    },
  };
}
