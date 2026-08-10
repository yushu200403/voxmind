/**
 * Anthropic Messages 适配器：system 顶级字段、content blocks、tool_use/tool_result 块。
 * max_tokens 必填（未指定给 4096）；头部 x-api-key + anthropic-version: 2023-06-01。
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
} from "./http";

const DEFAULT_MAX_TOKENS = 4096;

function mapToolChoice(tc: NonNullable<ChatRequest["toolChoice"]>): unknown {
  if (tc === "auto") return { type: "auto" };
  if (tc === "required") return { type: "any" };
  return { type: "tool", name: tc.name };
}

/** Anthropic 要求 user/assistant 交替；连续同角色消息合并 content blocks。 */
function buildMessages(req: ChatRequest): JsonObj[] {
  const out: Array<{ role: "user" | "assistant"; content: JsonObj[] }> = [];
  const push = (role: "user" | "assistant", blocks: JsonObj[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const m of req.messages) {
    if (m.role === "user") {
      push("user", [{ type: "text", text: m.content }]);
    } else if (m.role === "assistant") {
      const blocks: JsonObj[] = [];
      if (m.content !== undefined && m.content !== "") blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.args ?? {} });
      }
      push("assistant", blocks);
    } else {
      push("user", [{ type: "tool_result", tool_use_id: m.callId, content: m.content }]);
    }
  }
  return out.map((m) => ({ role: m.role, content: m.content }));
}

function parseResponse(json: unknown): Result<ChatResponse, ModelError> {
  if (!isObj(json)) return err({ kind: "network", detail: "malformed messages response" });
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of asArr(json["content"])) {
    if (!isObj(block)) continue;
    const type = asStr(block["type"]);
    if (type === "text") {
      const t = asStr(block["text"]);
      if (t !== undefined) texts.push(t);
    } else if (type === "tool_use") {
      const name = asStr(block["name"]);
      if (name === undefined) continue;
      toolCalls.push({
        id: asStr(block["id"]) ?? `call_${toolCalls.length}`,
        name,
        args: block["input"],
      });
    }
  }
  const u = isObj(json["usage"]) ? json["usage"] : {};
  // [CANARY-VERIFY] Anthropic 的 input_tokens 不含缓存读；归一化 inputTokens = 全部输入（含缓存读/写）
  const inTok = asNum(u["input_tokens"]) ?? 0;
  const cacheRead = asNum(u["cache_read_input_tokens"]);
  const cacheCreate = asNum(u["cache_creation_input_tokens"]) ?? 0;
  const usage: Usage = {
    inputTokens: inTok + (cacheRead ?? 0) + cacheCreate,
    outputTokens: asNum(u["output_tokens"]) ?? 0,
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
  };
  const sr = asStr(json["stop_reason"]);
  const finishReason: FinishReason =
    sr === "tool_use" || toolCalls.length > 0
      ? "tool_use"
      : sr === "max_tokens"
        ? "length"
        : sr === "refusal"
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

export function createAnthropicAdapter(deps: AdapterDeps): IModelProvider {
  const { endpoint, fetchImpl } = deps;
  return {
    id: `anthropic-messages@${deps.endpointId}`,
    adapter: "anthropic-messages",
    // Anthropic 无原生 JSON 模式：结构化输出走强制工具 emit（8.5 回退方案）
    capabilities: {
      tools: true,
      streaming: false,
      jsonMode: false,
      promptCache: true,
      forcedToolChoice: true,
    },
    async chat(req, model, signal): Promise<Result<ChatResponse, ModelError>> {
      const keyR = resolveApiKey(endpoint);
      if (!keyR.ok) return keyR;
      const body: JsonObj = {
        model,
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(req.system !== undefined ? { system: req.system } : {}),
        messages: buildMessages(req),
        ...(req.tools !== undefined && req.tools.length > 0
          ? {
              tools: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters,
              })),
            }
          : {}),
        ...(req.toolChoice !== undefined ? { tool_choice: mapToolChoice(req.toolChoice) } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.stop !== undefined && req.stop.length > 0 ? { stop_sequences: req.stop } : {}),
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(keyR.value !== null ? { "x-api-key": keyR.value } : {}),
        ...(endpoint.headers ?? {}),
      };
      const r = await postJson(fetchImpl, joinUrl(endpoint.baseUrl, "messages"), headers, body, signal);
      if (!r.ok) return r;
      return parseResponse(r.value);
    },
  };
}
