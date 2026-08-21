/**
 * 模型层契约：归一化请求/响应、Provider、路由、错误、计量。
 * @doc docs/08-model-layer.md#82-统一抽象imodelprovider
 * @doc docs/08-model-layer.md#88-错误模型modelerror
 */
import type { Result } from "@voxmind/core";
import type { ModelAdapterId, RouteEntry } from "@voxmind/config";

// ── 归一化消息与工具 ──────────────────────────────────
export interface ToolDef {
  name: string;
  description: string;
  /** 工具参数 JSON Schema（通常由 Zod 契约转换而来）。 */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export type Msg =
  | { role: "user"; content: string }
  | { role: "assistant"; content?: string; toolCalls?: ToolCall[] }
  | { role: "tool"; callId: string; name: string; content: string };

export interface CacheHint {
  /** 标注可缓存前缀边界：前 n 条消息（含 system）稳定可缓存。 */
  stablePrefixMessages: number;
}

export interface ChatRequest {
  system?: string;
  messages: Msg[];
  tools?: ToolDef[];
  toolChoice?: "auto" | "required" | { name: string };
  /** 结构化输出约束（原生 JSON、具名 emit 或自动 emit/正文 JSON 实现，8.5）。 */
  responseSchema?: Record<string, unknown>;
  maxTokens?: number;
  /** 供应商无关的思考强度；仅由明确声明兼容的端点映射。 */
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  temperature?: number;
  stop?: string[];
  cacheHints?: CacheHint[];
  metadata?: { agentId: string; correlationId: string; playerId: string };
  /**
   * 同一 Agent 工具循环内的路由亲和提示。只允许命中当前 route 配置中的候选；
   * 网关据此从上轮已成功候选继续，避免每轮重新等待已知超时的主模型。
   */
  routeAffinity?: { adapter: ModelAdapterId; endpointId: string; model: string };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  /** outputTokens 中属于隐藏推理的部分，不重复计费。 */
  reasoningTokens?: number;
}

export type FinishReason = "stop" | "tool_use" | "length" | "content_filter" | "error";

export interface ChatResponse {
  text?: string;
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
  usage: Usage;
}

export interface ChatChunk {
  textDelta?: string;
  done?: boolean;
}

// ── 错误模型（8.8）────────────────────────────────────
export type ModelError =
  | { kind: "timeout" }
  | { kind: "rate-limited"; retryAfterMs?: number }
  | { kind: "server"; status: number }
  | { kind: "auth" }
  | { kind: "bad-request"; detail: string }
  | { kind: "content-filtered"; detail: string }
  | { kind: "structured-invalid"; attempts: number }
  | { kind: "budget-exceeded" }
  | { kind: "provider-unavailable" }
  | { kind: "network"; detail: string };

export function isRetryableModelError(e: ModelError): boolean {
  return (
    e.kind === "timeout" ||
    e.kind === "rate-limited" ||
    e.kind === "server" ||
    e.kind === "network"
  );
}

// ── Provider ──────────────────────────────────────────
export interface ProviderCaps {
  tools: boolean;
  streaming: boolean;
  jsonMode: boolean;
  promptCache: boolean;
  /** false 表示上游只接受 auto/省略 tool_choice，不能强制 required 或指定工具。 */
  forcedToolChoice: boolean;
}

export interface IModelProvider {
  readonly id: string;
  readonly adapter: ModelAdapterId;
  capabilities: ProviderCaps;
  chat(req: ChatRequest, model: string, signal?: AbortSignal): Promise<Result<ChatResponse, ModelError>>;
}

export interface IEmbeddingProvider {
  readonly id: string;
  embed(texts: string[]): Promise<Result<number[][], ModelError>>;
}

// ── 路由（8.3）────────────────────────────────────────
export type RouteKey = string;

export interface ChatOutcome {
  response: ChatResponse;
  /** 实际使用的路由（含 fallback 后的落点）。 */
  used: { adapter: ModelAdapterId; endpointId: string; model: string };
  costUsd?: number;
}

export interface IModelRouter {
  resolve(key: RouteKey): RouteEntry | null;
  chat(key: RouteKey, req: ChatRequest, opts?: { signal?: AbortSignal }): Promise<Result<ChatOutcome, ModelError>>;
  /**
   * 结构化输出：schema 校验失败带错误重试（上限 attempts）；仍失败返回 structured-invalid。
   * 校验用 zod schema（调用方给），JSON Schema 由 zod 转换传给 Provider。
   */
  chatStructured<T>(
    key: RouteKey,
    req: ChatRequest,
    schema: import("zod").ZodType<T>,
    opts?: { signal?: AbortSignal; maxValidateRetries?: number },
  ): Promise<Result<{ value: T; outcome: ChatOutcome }, ModelError>>;
  /** 路由表热更（11 控制面 PATCH /routes）。 */
  updateRoutes(routes: Record<string, RouteEntry>): void;
}

// ── 计量（8.7）────────────────────────────────────────
export interface MeterRecord {
  agentId: string;
  playerId: string;
  adapter: string;
  endpointId: string;
  model: string;
  usage: Usage;
  usd?: number;
  latencyMs: number;
  outcome: "ok" | "error" | "fallback";
  ts: number;
}

export interface IModelMeter {
  record(r: MeterRecord): void;
  /** 窗口内按玩家聚合（预算护栏判定用）。 */
  spentSince(
    playerId: string,
    sinceTs: number,
    filter?: { agentId?: string; endpointId?: string; model?: string },
  ): { usd: number; usdKnown: boolean; tokens: number };
}

// ── 治理参数 ──────────────────────────────────────────
export interface GovernanceOpts {
  /** 每 Provider 并发上限（默认 4）。 */
  maxConcurrentPerEndpoint?: number;
  /** 熔断：连续失败阈值（默认 5）与冷却 ms（默认 30000）。 */
  breakerThreshold?: number;
  breakerCooldownMs?: number;
}
