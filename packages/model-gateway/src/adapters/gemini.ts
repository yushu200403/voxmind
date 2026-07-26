/**
 * Gemini generateContent 适配器：contents/parts、systemInstruction、
 * functionDeclarations/functionCall/functionResponse、generationConfig。
 * URL {base}/models/{model}:generateContent，鉴权用 x-goog-api-key 头 [CANARY-VERIFY]
 * （官方文档当前推荐头部形式而非 ?key= 查询参数，避免密钥进 URL/日志）。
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

/**
 * Gemini 的 schema 是 OpenAPI 子集：不接受 $schema/additionalProperties/$defs/$ref 等
 * JSON Schema 关键字，递归剔除。[CANARY-VERIFY] 允许关键字集按官方文档核对。
 */
export function cleanSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanSchemaForGemini);
  if (!isObj(schema)) return schema;
  const out: JsonObj = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema" || k === "additionalProperties" || k === "$defs" || k === "$ref") continue;
    out[k] = cleanSchemaForGemini(v);
  }
  return out;
}

function mapToolConfig(tc: NonNullable<ChatRequest["toolChoice"]>): JsonObj {
  if (tc === "auto") return { functionCallingConfig: { mode: "AUTO" } };
  if (tc === "required") return { functionCallingConfig: { mode: "ANY" } };
  return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tc.name] } };
}

function buildContents(req: ChatRequest): JsonObj[] {
  const contents: JsonObj[] = [];
  for (const m of req.messages) {
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      const parts: JsonObj[] = [];
      if (m.content !== undefined && m.content !== "") parts.push({ text: m.content });
      for (const c of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: c.name, args: c.args ?? {} } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else {
      // functionResponse.response 必须是对象：内容非 JSON 对象时包一层
      const parsed = tryParseJson(m.content);
      const response = isObj(parsed) ? parsed : { result: m.content };
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: m.name, response } }],
      });
    }
  }
  return contents;
}

function parseResponse(json: unknown): Result<ChatResponse, ModelError> {
  if (!isObj(json)) return err({ kind: "network", detail: "malformed generateContent response" });
  const candidate = asArr(json["candidates"])[0];
  if (!isObj(candidate)) {
    const feedback = isObj(json["promptFeedback"]) ? json["promptFeedback"] : {};
    const blockReason = asStr(feedback["blockReason"]);
    if (blockReason !== undefined) {
      return err({ kind: "content-filtered", detail: `prompt blocked: ${blockReason}` });
    }
    return err({ kind: "network", detail: "generateContent response has no candidates" });
  }
  const content = isObj(candidate["content"]) ? candidate["content"] : {};
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const part of asArr(content["parts"])) {
    if (!isObj(part)) continue;
    const t = asStr(part["text"]);
    if (t !== undefined) texts.push(t);
    const fc = isObj(part["functionCall"]) ? part["functionCall"] : undefined;
    if (fc !== undefined) {
      const name = asStr(fc["name"]);
      if (name === undefined) continue;
      // Gemini 不返回调用 id，生成确定性 id 供 tool_result 往返
      toolCalls.push({ id: `call_${toolCalls.length}`, name, args: fc["args"] ?? {} });
    }
  }
  const u = isObj(json["usageMetadata"]) ? json["usageMetadata"] : {};
  const cached = asNum(u["cachedContentTokenCount"]);
  const usage: Usage = {
    inputTokens: asNum(u["promptTokenCount"]) ?? 0,
    outputTokens: asNum(u["candidatesTokenCount"]) ?? 0,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
  const fr = asStr(candidate["finishReason"]);
  const finishReason: FinishReason =
    toolCalls.length > 0
      ? "tool_use"
      : fr === "MAX_TOKENS"
        ? "length"
        : fr === "SAFETY" || fr === "RECITATION" || fr === "PROHIBITED_CONTENT" || fr === "BLOCKLIST"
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

export function createGeminiAdapter(deps: AdapterDeps): IModelProvider {
  const { endpoint, fetchImpl } = deps;
  return {
    id: `gemini-generate-content@${deps.endpointId}`,
    adapter: "gemini-generate-content",
    capabilities: { tools: true, streaming: false, jsonMode: true, promptCache: false },
    async chat(req, model, signal): Promise<Result<ChatResponse, ModelError>> {
      const keyR = resolveApiKey(endpoint);
      if (!keyR.ok) return keyR;
      const generationConfig: JsonObj = {
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
        ...(req.stop !== undefined && req.stop.length > 0 ? { stopSequences: req.stop } : {}),
        ...(req.responseSchema !== undefined
          ? {
              responseMimeType: "application/json",
              responseSchema: cleanSchemaForGemini(req.responseSchema),
            }
          : {}),
      };
      const body: JsonObj = {
        ...(req.system !== undefined
          ? { systemInstruction: { parts: [{ text: req.system }] } }
          : {}),
        contents: buildContents(req),
        ...(req.tools !== undefined && req.tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: req.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parameters: cleanSchemaForGemini(t.parameters),
                  })),
                },
              ],
            }
          : {}),
        ...(req.toolChoice !== undefined ? { toolConfig: mapToolConfig(req.toolChoice) } : {}),
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(keyR.value !== null ? { "x-goog-api-key": keyR.value } : {}),
        ...(endpoint.headers ?? {}),
      };
      const r = await postJson(
        fetchImpl,
        joinUrl(endpoint.baseUrl, `models/${model}:generateContent`),
        headers,
        body,
        signal,
      );
      if (!r.ok) return r;
      return parseResponse(r.value);
    },
  };
}
