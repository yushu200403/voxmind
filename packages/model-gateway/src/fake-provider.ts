/**
 * 可编排假 Provider（8.11 契约测试核心）：按脚本依次产出文本/工具调用/结构化/
 * 非法 JSON/429/5xx/网络错误/挂起，耗尽后循环最后一项。
 * hang 用真实 setTimeout 并响应 AbortSignal（测试里 hang 5ms 配 timeoutMs 1ms 即可）。
 */
import type { Result } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import type { ChatRequest, ChatResponse, IModelProvider, ModelError, Usage } from "./contracts";

export interface FakeProviderScript {
  /** 依次消费的响应脚本；耗尽后循环最后一项。 */
  steps: Array<
    | { kind: "text"; text: string; inTok?: number; outTok?: number }
    | { kind: "toolCall"; name: string; args: unknown }
    | { kind: "structured"; value: unknown }
    | { kind: "invalid-json"; raw: string }
    | { kind: "rate-limited"; retryAfterMs?: number }
    | { kind: "server-error"; status: number }
    | { kind: "hang"; ms: number }
    | { kind: "network-error" }
  >;
}

export interface FakeCall {
  req: ChatRequest;
  model: string;
}

/** 契约 IModelProvider 的测试扩展：暴露收到的调用序列供断言。 */
export interface FakeProviderHandle extends IModelProvider {
  readonly calls: FakeCall[];
}

const DEFAULT_USAGE: Usage = { inputTokens: 10, outputTokens: 5 };

export function createFakeProvider(id: string, script: FakeProviderScript): FakeProviderHandle {
  let cursor = 0;
  const calls: FakeCall[] = [];

  return {
    id,
    adapter: "openai-chat-completions",
    capabilities: {
      tools: true,
      streaming: false,
      jsonMode: true,
      promptCache: false,
      forcedToolChoice: true,
    },
    calls,
    async chat(req, model, signal): Promise<Result<ChatResponse, ModelError>> {
      calls.push({ req, model });
      const step = script.steps[Math.min(cursor, script.steps.length - 1)];
      cursor += 1;
      if (step === undefined) return err({ kind: "provider-unavailable" });
      switch (step.kind) {
        case "text":
          return ok({
            text: step.text,
            finishReason: "stop",
            usage: { inputTokens: step.inTok ?? 10, outputTokens: step.outTok ?? 5 },
          });
        case "toolCall":
          return ok({
            toolCalls: [{ id: `call_${cursor}`, name: step.name, args: step.args }],
            finishReason: "tool_use",
            usage: DEFAULT_USAGE,
          });
        case "structured":
          // 强制工具路径（toolChoice: {name}）→ 以工具调用形式产出；否则正文 JSON
          if (typeof req.toolChoice === "object" && req.toolChoice !== null) {
            return ok({
              toolCalls: [{ id: `call_${cursor}`, name: req.toolChoice.name, args: step.value }],
              finishReason: "tool_use",
              usage: DEFAULT_USAGE,
            });
          }
          return ok({ text: JSON.stringify(step.value), finishReason: "stop", usage: DEFAULT_USAGE });
        case "invalid-json":
          return ok({ text: step.raw, finishReason: "stop", usage: DEFAULT_USAGE });
        case "rate-limited":
          return err({
            kind: "rate-limited",
            ...(step.retryAfterMs !== undefined ? { retryAfterMs: step.retryAfterMs } : {}),
          });
        case "server-error":
          return err({ kind: "server", status: step.status });
        case "network-error":
          return err({ kind: "network", detail: "fake network error" });
        case "hang": {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, step.ms);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          if (signal?.aborted === true) return err({ kind: "timeout" });
          return ok({
            text: "late response",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
      }
    },
  };
}
