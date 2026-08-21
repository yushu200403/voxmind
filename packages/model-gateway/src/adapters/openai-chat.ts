/**
 * OpenAI Chat Completions 适配器（项目默认协议）：只做协议翻译，不含治理。
 * 归一化 ChatRequest ↔ POST {base}/chat/completions。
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
  cleanSchemaForGeminiCompat,
  isObj,
  joinUrl,
  postJson,
  resolveApiKey,
  tryParseJson,
} from "./http";

const OPENAI_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

interface ToolNameCodec {
  encode(name: string): string;
  decode(name: string): string;
}

/**
 * 内部技能名允许点号，OpenAI function name 协议不允许。每次请求构造无碰撞映射，
 * 保留本来合法的名称，并在响应进入领域层前还原，避免 Provider 兼容性泄漏。
 */
function createToolNameCodec(req: ChatRequest): ToolNameCodec {
  const names = new Set<string>();
  for (const tool of req.tools ?? []) names.add(tool.name);
  for (const message of req.messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) names.add(call.name);
    }
  }
  if (typeof req.toolChoice === "object") names.add(req.toolChoice.name);

  const originalToWire = new Map<string, string>();
  const wireToOriginal = new Map<string, string>();
  // 先保留原本合规的名称，确保不被规范化后的别名抢占。
  for (const name of names) {
    if (!OPENAI_TOOL_NAME.test(name)) continue;
    originalToWire.set(name, name);
    wireToOriginal.set(name, name);
  }
  for (const name of names) {
    if (originalToWire.has(name)) continue;
    const normalized = name.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool";
    let suffix = 0;
    let wire = normalized.slice(0, 64);
    while (wireToOriginal.has(wire)) {
      suffix += 1;
      const tail = `_${suffix}`;
      wire = `${normalized.slice(0, 64 - tail.length)}${tail}`;
    }
    originalToWire.set(name, wire);
    wireToOriginal.set(wire, name);
  }
  return {
    encode: (name) => originalToWire.get(name) ?? name,
    decode: (name) => wireToOriginal.get(name) ?? name,
  };
}

function mapToolChoice(
  tc: NonNullable<ChatRequest["toolChoice"]>,
  encodeName: (name: string) => string,
): unknown {
  if (tc === "auto" || tc === "required") return tc;
  return { type: "function", function: { name: encodeName(tc.name) } };
}

function buildMessages(req: ChatRequest, encodeName: (name: string) => string): JsonObj[] {
  const messages: JsonObj[] = [];
  if (req.system !== undefined) messages.push({ role: "system", content: req.system });
  for (const m of req.messages) {
    if (m.role === "user") {
      messages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      messages.push({
        role: "assistant",
        content: m.content ?? null,
        ...(m.toolCalls !== undefined && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: encodeName(c.name), arguments: JSON.stringify(c.args ?? null) },
              })),
            }
          : {}),
      });
    } else {
      messages.push({ role: "tool", tool_call_id: m.callId, content: m.content });
    }
  }
  return messages;
}

function parseResponse(
  json: unknown,
  decodeName: (name: string) => string,
): Result<ChatResponse, ModelError> {
  if (!isObj(json)) return err({ kind: "network", detail: "malformed chat-completions response" });
  const choice = asArr(json["choices"])[0];
  if (!isObj(choice)) {
    return err({ kind: "network", detail: "chat-completions response has no choices" });
  }
  const msg = isObj(choice["message"]) ? choice["message"] : {};
  const text = asStr(msg["content"]);
  const toolCalls: ToolCall[] = [];
  for (const tc of asArr(msg["tool_calls"])) {
    if (!isObj(tc)) continue;
    const fn = isObj(tc["function"]) ? tc["function"] : {};
    const name = asStr(fn["name"]);
    if (name === undefined) continue;
    toolCalls.push({
      id: asStr(tc["id"]) ?? `call_${toolCalls.length}`,
      name: decodeName(name),
      args: tryParseJson(asStr(fn["arguments"]) ?? "null"),
    });
  }
  const usageObj = isObj(json["usage"]) ? json["usage"] : {};
  const details = isObj(usageObj["prompt_tokens_details"]) ? usageObj["prompt_tokens_details"] : {};
  const completionDetails = isObj(usageObj["completion_tokens_details"])
    ? usageObj["completion_tokens_details"]
    : {};
  const cached = asNum(details["cached_tokens"]);
  const reasoning = asNum(completionDetails["reasoning_tokens"]);
  const usage: Usage = {
    inputTokens: asNum(usageObj["prompt_tokens"]) ?? 0,
    outputTokens: asNum(usageObj["completion_tokens"]) ?? 0,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
  const fr = asStr(choice["finish_reason"]);
  const finishReason: FinishReason =
    toolCalls.length > 0 || fr === "tool_calls"
      ? "tool_use"
      : fr === "length"
        ? "length"
        : fr === "content_filter"
          ? "content_filter"
          : "stop";
  return ok({
    ...(text !== undefined ? { text } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason,
    usage,
  });
}

export function createOpenAiChatAdapter(deps: AdapterDeps): IModelProvider {
  const { endpoint, fetchImpl } = deps;
  return {
    id: `openai-chat-completions@${deps.endpointId}`,
    adapter: "openai-chat-completions",
    capabilities: {
      tools: true,
      streaming: false,
      jsonMode: endpoint.capabilities?.jsonMode ?? true,
      promptCache: true,
      forcedToolChoice: endpoint.capabilities?.forcedToolChoice ?? true,
    },
    async chat(req, model, signal): Promise<Result<ChatResponse, ModelError>> {
      const keyR = resolveApiKey(endpoint);
      if (!keyR.ok) return keyR;
      const toolNames = createToolNameCodec(req);
      const body: JsonObj = {
        model,
        messages: buildMessages(req, toolNames.encode),
        ...(req.tools !== undefined && req.tools.length > 0
          ? {
              tools: req.tools.map((t) => ({
                type: "function",
                function: {
                  name: toolNames.encode(t.name),
                  description: t.description,
                  parameters: cleanSchemaForGeminiCompat(t.parameters),
                },
              })),
            }
          : {}),
        ...(req.toolChoice !== undefined
          ? { tool_choice: mapToolChoice(req.toolChoice, toolNames.encode) }
          : {}),
        ...(req.responseSchema !== undefined
          ? {
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: "structured_output",
                  schema: cleanSchemaForGeminiCompat(req.responseSchema),
                },
              },
            }
          : {}),
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        ...(req.thinkingLevel !== undefined && endpoint.capabilities?.reasoningEffort === true
          ? { reasoning_effort: req.thinkingLevel }
          : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.stop !== undefined && req.stop.length > 0 ? { stop: req.stop } : {}),
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(keyR.value !== null ? { authorization: `Bearer ${keyR.value}` } : {}),
        ...(endpoint.headers ?? {}),
      };
      const r = await postJson(
        fetchImpl,
        joinUrl(endpoint.baseUrl, "chat/completions"),
        headers,
        body,
        signal,
      );
      if (!r.ok) return r;
      return parseResponse(r.value, toolNames.decode);
    },
  };
}
