/**
 * OpenAI Responses 适配器：input item 模型 / instructions / output 数组解析。
 * 8.7.1：不使用 previous_response_id（默认关闭远端会话状态依赖），显式 store:false。
 * [CANARY-VERIFY] item/工具字段形状按官方 REST 文档编写，真实端点金丝雀验证（8.11）。
 * @doc docs/08-model-layer.md#821-必须实现的协议适配器
 */
import type { Result } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import type {
  ChatRequest,
  ChatResponse,
  FinishReason,
  IModelProvider,
  ModelError,
  ToolCall,
  Usage,
} from "../contracts";
import {
  type AdapterDeps,
  type JsonObj,
  asArr,
  asNum,
  asStr,
  isObj,
  joinUrl,
  postJson,
  resolveApiKey,
  tryParseJson,
} from "./http";

function mapToolChoice(tc: NonNullable<ChatRequest["toolChoice"]>): unknown {
  if (tc === "auto" || tc === "required") return tc;
  return { type: "function", name: tc.name };
}

function buildInput(req: ChatRequest): JsonObj[] {
  const input: JsonObj[] = [];
  for (const m of req.messages) {
    if (m.role === "user") {
      input.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      if (m.content !== undefined) input.push({ role: "assistant", content: m.content });
      for (const c of m.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.args ?? null),
        });
      }
    } else {
      input.push({ type: "function_call_output", call_id: m.callId, output: m.content });
    }
  }
  return input;
}

function parseResponse(json: unknown): Result<ChatResponse, ModelError> {
  if (!isObj(json)) return err({ kind: "network", detail: "malformed responses response" });
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const item of asArr(json["output"])) {
    if (!isObj(item)) continue;
    const type = asStr(item["type"]);
    if (type === "message") {
      for (const part of asArr(item["content"])) {
        if (!isObj(part)) continue;
        if (asStr(part["type"]) === "output_text") {
          const t = asStr(part["text"]);
          if (t !== undefined) texts.push(t);
        }
      }
    } else if (type === "function_call") {
      const name = asStr(item["name"]);
      if (name === undefined) continue;
      toolCalls.push({
        id: asStr(item["call_id"]) ?? `call_${toolCalls.length}`,
        name,
        args: tryParseJson(asStr(item["arguments"]) ?? "null"),
      });
    }
  }
  const usageObj = isObj(json["usage"]) ? json["usage"] : {};
  const details = isObj(usageObj["input_tokens_details"]) ? usageObj["input_tokens_details"] : {};
  const cached = asNum(details["cached_tokens"]);
  const usage: Usage = {
    inputTokens: asNum(usageObj["input_tokens"]) ?? 0,
    outputTokens: asNum(usageObj["output_tokens"]) ?? 0,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
  const status = asStr(json["status"]);
  const incomplete = isObj(json["incomplete_details"]) ? json["incomplete_details"] : {};
  const finishReason: FinishReason =
    toolCalls.length > 0
      ? "tool_use"
      : status === "incomplete" && asStr(incomplete["reason"]) === "max_output_tokens"
        ? "length"
        : status === "incomplete" && asStr(incomplete["reason"]) === "content_filter"
          ? "content_filter"
          : "stop";
  const text = texts.join("");
  return ok({
    ...(text !== "" ? { text } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason,
    usage,
  });
}

export function createOpenAiResponsesAdapter(deps: AdapterDeps): IModelProvider {
  const { endpoint, fetchImpl } = deps;
  return {
    id: `openai-responses@${deps.endpointId}`,
    adapter: "openai-responses",
    capabilities: {
      tools: true,
      streaming: false,
      jsonMode: true,
      promptCache: true,
      forcedToolChoice: true,
    },
    async chat(req, model, signal): Promise<Result<ChatResponse, ModelError>> {
      const keyR = resolveApiKey(endpoint);
      if (!keyR.ok) return keyR;
      const body: JsonObj = {
        model,
        ...(req.system !== undefined ? { instructions: req.system } : {}),
        input: buildInput(req),
        // 8.7.1：标准化历史由 VoxMind 自行保存，不依赖远端会话状态
        store: false,
        ...(req.tools !== undefined && req.tools.length > 0
          ? {
              tools: req.tools.map((t) => ({
                type: "function",
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            }
          : {}),
        ...(req.toolChoice !== undefined ? { tool_choice: mapToolChoice(req.toolChoice) } : {}),
        ...(req.responseSchema !== undefined
          ? {
              text: {
                format: {
                  type: "json_schema",
                  name: "structured_output",
                  schema: req.responseSchema,
                },
              },
            }
          : {}),
        ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        // Responses API 无 stop 序列参数，req.stop 不映射 [CANARY-VERIFY]
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(keyR.value !== null ? { authorization: `Bearer ${keyR.value}` } : {}),
        ...(endpoint.headers ?? {}),
      };
      const r = await postJson(fetchImpl, joinUrl(endpoint.baseUrl, "responses"), headers, body, signal);
      if (!r.ok) return r;
      return parseResponse(r.value);
    },
  };
}
