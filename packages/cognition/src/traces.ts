/**
 * 决策追踪辅助（docs/03 · 3.13）：单轮决策的工具调用/用量/落点收集器。
 * 持久化（每玩家 200 条）由 player-runtime 经 traceSink 接 persistence 完成。
 */
import type { ChatOutcome } from "@voxmind/model-gateway";
import { preview } from "./util";

export const TOOL_RESULT_PREVIEW_LEN = 120;

export class TraceCollector {
  readonly toolCalls: Array<{ name: string; args: unknown; resultPreview: string }> = [];
  readonly usage: { inputTokens: number; outputTokens: number; reasoningTokens: number } = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  modelCalls = 0;
  modelRequestChars = 0;
  modelUsed: string | undefined;

  addRequest(inputChars: number): void {
    this.modelCalls += 1;
    this.modelRequestChars += inputChars;
  }

  addOutcome(o: ChatOutcome): void {
    this.usage.inputTokens += o.response.usage.inputTokens;
    this.usage.outputTokens += o.response.usage.outputTokens;
    this.usage.reasoningTokens += o.response.usage.reasoningTokens ?? 0;
    this.modelUsed = o.used.model;
  }

  addToolCall(name: string, args: unknown, result: string): void {
    this.toolCalls.push({ name, args, resultPreview: preview(result, TOOL_RESULT_PREVIEW_LEN) });
  }
}
