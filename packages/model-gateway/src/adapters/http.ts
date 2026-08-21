/**
 * 适配器共用 HTTP 工具：POST JSON + HTTP 状态归一化为 ModelError + 密钥解析。
 * 模型 HTTP 只准出现在本包（架构铁律）；密钥仅经 process.env[apiKeyEnv] 读取，绝不入日志。
 * @doc docs/08-model-layer.md#88-错误模型modelerror
 */
import type { Result } from "@voxmind/core";
import { TimeoutError, err, ok } from "@voxmind/core";
import type { EndpointConfig } from "@voxmind/config";
import type { ModelError } from "../contracts";

/** 适配器构造依赖：协议翻译所需的最小集合。 */
export interface AdapterDeps {
  endpointId: string;
  endpoint: EndpointConfig;
  fetchImpl: typeof fetch;
}

export type JsonObj = Record<string, unknown>;

export function isObj(v: unknown): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Gemini/OpenAPI schema 子集：中转站会把 Chat Completions 的 schema 转成
 * function declaration，递归移除上游不接受的 JSON Schema 关键字。
 */
export function cleanSchemaForGeminiCompat(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanSchemaForGeminiCompat);
  if (!isObj(schema)) return schema;
  const out: JsonObj = {};
  for (const [k, v] of Object.entries(schema)) {
    if (
      k === "$schema" ||
      k === "additionalProperties" ||
      k === "$defs" ||
      k === "$ref" ||
      k === "propertyNames"
    ) {
      continue;
    }
    out[k] = cleanSchemaForGeminiCompat(v);
  }
  return out;
}

export function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function asStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** 工具调用参数：各家以 JSON 字符串传输，解析失败保留原文（交由 schema 校验环报错）。 */
export function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * 解析端点密钥：apiKeyEnv 未配置 → ok(null)（如本地端点无鉴权）；
 * 配置了但环境变量缺失/为空 → err(auth)。密钥只在本包内经环境变量读取。
 */
export function resolveApiKey(endpoint: EndpointConfig): Result<string | null, ModelError> {
  if (endpoint.apiKeyEnv === undefined) return ok(null);
  const key = process.env[endpoint.apiKeyEnv];
  if (key === undefined || key === "") return err({ kind: "auth" });
  return ok(key);
}

/** Retry-After 头：秒数 → ms；HTTP-date 形式不解析（返回 undefined）。 */
export function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (headerVal === null || headerVal === "") return undefined;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  return undefined;
}

function truncate(s: string, max = 500): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function isAbortish(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (e instanceof TimeoutError) return true;
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

/**
 * POST JSON 并归一化错误：
 * 401/403→auth、400→bad-request（兼容端点明确报告无 Provider 时除外）、429→rate-limited(读 Retry-After)、5xx→server、
 * 其他 4xx→bad-request、fetch 异常→network、AbortSignal 中断→timeout。
 */
export async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: JsonObj,
  signal?: AbortSignal,
): Promise<Result<unknown, ModelError>> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (e) {
    if (isAbortish(e, signal)) return err({ kind: "timeout" });
    const detail = e instanceof Error ? e.message : String(e);
    return err({ kind: "network", detail: truncate(detail) });
  }

  if (!res.ok) {
    const status = res.status;
    let text = "";
    try {
      text = await res.text();
    } catch {
      // 错误体读取失败不影响状态归一化
    }
    if (status === 401 || status === 403) return err({ kind: "auth" });
    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      return err({
        kind: "rate-limited",
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    if (status >= 500) return err({ kind: "server", status });
    // 部分 OpenAI-compatible 聚合端点会用 400 表示某模型当前无可用上游。
    // 这是候选容量问题而非请求格式问题，必须允许路由切到 fallback。
    if (status === 400 && /has no provider supported/i.test(text)) {
      return err({ kind: "provider-unavailable" });
    }
    // 400 与其他 4xx（404 路径错等）都归 bad-request：不可重试、带详情供修正
    return err({ kind: "bad-request", detail: truncate(`http ${status}: ${text}`) });
  }

  try {
    return ok((await res.json()) as unknown);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return err({ kind: "network", detail: `malformed response body: ${truncate(detail)}` });
  }
}
