/**
 * 子 Agent 委派（docs/03 · 3.8）：受限研究循环。
 *  - 路由键 'research'；仅 kb.* + memory.recall 工具（ToolRegistry 已按 agent 裁剪）；
 *  - ≤3 步工具调用，最终要求 JSON{summary,confidence,sources}；
 *  - 失败/超预算 → 「无结论 + 原因」，主决策据此走保守分支（不卡死）。
 */
import { z } from "zod";
import type { ILogger } from "@voxmind/core";
import type { IModelRouter, Msg, ToolDef } from "@voxmind/model-gateway";
import type { IToolRegistry } from "./contracts";
import { errMsg, parseJsonWithSchema } from "./util";

export const ResearchOutputSchema = z.object({
  summary: z.string(),
  confidence: z.number().min(0).max(1),
  sources: z.array(z.string()),
});

export interface DelegationOutcome {
  ok: boolean;
  summary: string;
  confidence?: number;
  sources?: string[];
  reason?: string;
}

const RESEARCH_SYSTEM = [
  "你是《我的世界》1.21.1 生存 AI 的只读研究子代理。给你一个研究任务简报，用 kb.*（结构化事实/攻略全文/科技树）与 memory.recall 工具核实事实后给出结论。",
  "硬约束：涉及存在性/配方/路径的判断必须先查工具，禁止凭记忆断言；工具查不到就如实说不确定。",
  '最终只输出 JSON：{"summary":"≤120字中文结论","confidence":0.0~1.0,"sources":["kb:...","memory:..."]}。不要输出其他内容。',
].join("\n");

export async function runResearchDelegation(
  deps: {
    router: IModelRouter;
    toolRegistry: IToolRegistry;
    logger: ILogger;
    playerId: string;
  },
  delegate: { agent: string; brief: string },
  correlationId: string,
  opts: { signal: AbortSignal; maxToolSteps: number; maxModelRounds: number },
): Promise<DelegationOutcome> {
  const logger = deps.logger.child({ module: "delegation" });
  const tools: ToolDef[] = deps.toolRegistry
    .forAgent("research")
    .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  const messages: Msg[] = [{ role: "user", content: `研究任务：${delegate.brief}` }];

  let steps = 0;
  let modelRounds = 0;
  let forcedFinal = false;
  for (;;) {
    if (opts.signal.aborted) return { ok: false, summary: "", reason: "研究已取消" };
    if (modelRounds >= opts.maxModelRounds) {
      return { ok: false, summary: "", reason: `已达模型往返上限（${opts.maxModelRounds}）` };
    }
    const useTools = !forcedFinal && modelRounds < opts.maxModelRounds - 1;
    if (!useTools) forcedFinal = true;
    modelRounds += 1;
    const r = await deps.router.chat("research", {
      system: RESEARCH_SYSTEM,
      messages,
      ...(useTools ? { tools } : {}),
      metadata: { agentId: "research", correlationId, playerId: deps.playerId },
    }, { signal: opts.signal });
    if (!r.ok) {
      logger.warn("delegation.model-error", { error: r.error.kind, brief: delegate.brief });
      return { ok: false, summary: "", reason: `模型调用失败（${r.error.kind}）` };
    }
    const resp = r.value.response;
    const calls = resp.toolCalls ?? [];
    if (useTools && calls.length > 0) {
      steps += 1;
      messages.push({
        role: "assistant",
        ...(resp.text !== undefined ? { content: resp.text } : {}),
        toolCalls: calls,
      });
      for (const tc of calls) {
        if (opts.signal.aborted) return { ok: false, summary: "", reason: "研究已取消" };
        let content: string;
        try {
          content = await deps.toolRegistry.invoke("research", tc.name, tc.args, { correlationId });
        } catch (e) {
          content = errMsg(e);
        }
        messages.push({ role: "tool", callId: tc.id, name: tc.name, content });
      }
      if (steps >= opts.maxToolSteps) {
        forcedFinal = true;
        messages.push({
          role: "user",
          content: '已达研究步数上限：请直接输出最终 JSON {"summary":"...","confidence":0.0~1.0,"sources":["..."]}。',
        });
      }
      continue;
    }
    const parsed = parseJsonWithSchema(resp.text ?? "", ResearchOutputSchema);
    if (parsed.ok) {
      return {
        ok: true,
        summary: parsed.value.summary,
        confidence: parsed.value.confidence,
        sources: parsed.value.sources,
      };
    }
    return { ok: false, summary: "", reason: `结论结构化失败：${parsed.error}` };
  }
}
