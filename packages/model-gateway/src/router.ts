/**
 * 路由（8.3）：resolve → 预算护栏 → 主路由经治理执行 → fallback 链 → 计量；
 * chatStructured（8.5）：原生 JSON 模式或强制工具 emit + 校验-重试环。
 * @doc docs/08-model-layer.md#83-路由imodelrouter按-agent-选型的核心
 * @doc docs/08-model-layer.md#85-结构化输出可靠性关键
 */
import { z, type ZodType } from "zod";
import type { Clock, ILogger, Result } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import type { IConfigStore, ModelAdapterId, RouteEntry } from "@voxmind/config";
import type {
  ChatOutcome,
  ChatRequest,
  ChatResponse,
  IModelMeter,
  IModelProvider,
  IModelRouter,
  ModelError,
  Msg,
  RouteKey,
  ToolDef,
  Usage,
} from "./contracts";
import { isRetryableModelError } from "./contracts";
import type { IGovernance } from "./governance";

const HOUR_MS = 3_600_000;

export interface RouterDeps {
  config: IConfigStore;
  clock: Clock;
  logger: ILogger;
  meter: IModelMeter;
  governance: IGovernance;
  getProvider: (adapter: ModelAdapterId, endpointId: string) => Result<IModelProvider, ModelError>;
}

interface Candidate {
  adapter: ModelAdapterId;
  endpointId: string;
  model: string;
}

interface ModelPrice {
  inPerMTok: number;
  outPerMTok: number;
  cachedInPerMTok?: number | undefined;
}

/** usage × 单价表；无单价 → undefined（不猜金额，8.7）。 */
export function computeCostUsd(usage: Usage, price: ModelPrice | undefined): number | undefined {
  if (price === undefined) return undefined;
  const cached = usage.cachedInputTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - cached);
  const cachedRate = price.cachedInPerMTok ?? price.inPerMTok;
  return (uncached * price.inPerMTok + cached * cachedRate + usage.outputTokens * price.outPerMTok) / 1e6;
}

/** 失败后是否值得转 fallback：熔断/宕机 或 可重试类耗尽（8.8）。 */
function shouldFallback(e: ModelError): boolean {
  return e.kind === "provider-unavailable" || isRetryableModelError(e);
}

function parseJsonLoose(text: string): { ok: true; value: unknown } | { ok: false; detail: string } {
  const t = text.trim();
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    // 宽松提取：截取首个 {/[ 到末个 }/] 再试（模型偶发裹说明文字/代码栅栏）
  }
  const start = t.search(/[[{]/);
  const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (start >= 0 && end > start) {
    try {
      return { ok: true, value: JSON.parse(t.slice(start, end + 1)) };
    } catch {
      // 提取后仍非法，落到统一错误
    }
  }
  return { ok: false, detail: `output is not valid JSON: ${t.slice(0, 200)}` };
}

/** 从响应提取结构化候选：优先 emit 工具调用参数，其次正文 JSON。 */
function extractStructured(
  resp: ChatResponse,
): { ok: true; value: unknown } | { ok: false; detail: string } {
  const emitCall = resp.toolCalls?.find((c) => c.name === "emit");
  if (emitCall !== undefined) return { ok: true, value: emitCall.args };
  if (resp.text !== undefined) return parseJsonLoose(resp.text);
  return { ok: false, detail: "response contained no structured payload (no text, no emit call)" };
}

function assistantEcho(resp: ChatResponse): Msg {
  return {
    role: "assistant",
    ...(resp.text !== undefined ? { content: resp.text } : {}),
    ...(resp.toolCalls !== undefined ? { toolCalls: resp.toolCalls } : {}),
  };
}

export function createRouter(deps: RouterDeps): IModelRouter {
  let routeTable: Record<string, RouteEntry> = { ...deps.config.current().model.routes };

  const resolve = (key: RouteKey): RouteEntry | null => routeTable[key] ?? null;

  /** 执行单个候选（主路由或 fallback）：治理 + 计量。 */
  async function executeCandidate(
    cand: Candidate,
    route: RouteEntry,
    req: ChatRequest,
    isFallback: boolean,
    signal?: AbortSignal,
  ): Promise<Result<ChatOutcome, ModelError>> {
    const cfg = deps.config.current().model;
    const timeoutMs = route.timeoutMs ?? cfg.defaults.timeoutMs;
    const retries = route.retries ?? cfg.defaults.retries;
    const providerR = deps.getProvider(cand.adapter, cand.endpointId);
    const started = deps.clock.monotonic();
    let result: Result<ChatResponse, ModelError>;
    if (!providerR.ok) {
      result = providerR;
    } else {
      const provider = providerR.value;
      result = await deps.governance.execute(
        cand.endpointId,
        (sig) => provider.chat(req, cand.model, sig),
        { timeoutMs, retries, ...(signal !== undefined ? { signal } : {}) },
      );
    }
    const latencyMs = deps.clock.monotonic() - started;
    const usage: Usage = result.ok ? result.value.usage : { inputTokens: 0, outputTokens: 0 };
    // 失败调用不产生 usage，计 0 美元（不能因错误记录把预算聚合拖成"未知"）
    const usd = result.ok ? computeCostUsd(usage, cfg.prices[cand.model]) : 0;
    deps.meter.record({
      agentId: req.metadata?.agentId ?? "unknown",
      playerId: req.metadata?.playerId ?? "unknown",
      adapter: cand.adapter,
      endpointId: cand.endpointId,
      model: cand.model,
      usage,
      ...(usd !== undefined ? { usd } : {}),
      latencyMs,
      outcome: result.ok ? (isFallback ? "fallback" : "ok") : "error",
      ts: deps.clock.now(),
    });
    if (!result.ok) {
      deps.logger.warn("model.call-failed", {
        endpointId: cand.endpointId,
        model: cand.model,
        error: result.error.kind,
        isFallback,
        correlationId: req.metadata?.correlationId,
      });
      return result;
    }
    return ok({
      response: result.value,
      used: { adapter: cand.adapter, endpointId: cand.endpointId, model: cand.model },
      ...(usd !== undefined ? { costUsd: usd } : {}),
    });
  }

  async function chat(
    key: RouteKey,
    req: ChatRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<ChatOutcome, ModelError>> {
    const route = resolve(key);
    if (route === null) return err({ kind: "bad-request", detail: `unknown route key: ${key}` });

    // 预算护栏（8.6/8.7）：窗口内已知花费 ≥ 上限才拦；金额未知只计 token 不拦
    const cfg = deps.config.current().model;
    const playerId = req.metadata?.playerId;
    if (playerId !== undefined) {
      const limit = cfg.budgets.perPlayerPerHourUsd;
      const spent = deps.meter.spentSince(playerId, deps.clock.now() - HOUR_MS);
      if (spent.usdKnown && spent.usd >= limit) {
        deps.logger.warn("model.budget-exceeded", { playerId, spentUsd: spent.usd, limit });
        return err({ kind: "budget-exceeded" });
      }
    }

    // 路由级参数默认（请求显式值优先）
    const effReq: ChatRequest = {
      ...req,
      ...(req.temperature === undefined && route.params?.temperature !== undefined
        ? { temperature: route.params.temperature }
        : {}),
      ...(req.maxTokens === undefined && route.params?.maxTokens !== undefined
        ? { maxTokens: route.params.maxTokens }
        : {}),
    };

    const main: Candidate = { adapter: route.adapter, endpointId: route.endpointId, model: route.model };
    let last = await executeCandidate(main, route, effReq, false, opts?.signal);
    if (last.ok) return last;
    if (!shouldFallback(last.error)) return last;

    for (const fb of route.fallbacks ?? []) {
      const r = await executeCandidate(fb, route, effReq, true, opts?.signal);
      if (r.ok) return r;
      last = r;
      // fallback 自身遇到不可转移错误（auth/bad-request 等）就不再向后试
      if (!shouldFallback(r.error)) return r;
    }
    return last;
  }

  async function chatStructured<T>(
    key: RouteKey,
    req: ChatRequest,
    schema: ZodType<T>,
    opts?: { signal?: AbortSignal; maxValidateRetries?: number },
  ): Promise<Result<{ value: T; outcome: ChatOutcome }, ModelError>> {
    const route = resolve(key);
    if (route === null) return err({ kind: "bad-request", detail: `unknown route key: ${key}` });

    let jsonSchema: Record<string, unknown>;
    try {
      jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return err({ kind: "bad-request", detail: `schema not convertible to JSON Schema: ${detail}` });
    }

    // 能力协商（8.5）：主路由 Provider 支持 jsonMode → 原生；否则强制工具 emit
    const providerR = deps.getProvider(route.adapter, route.endpointId);
    const useJsonMode = providerR.ok ? providerR.value.capabilities.jsonMode : true;
    const emitTool: ToolDef = {
      name: "emit",
      description: "Return the final structured result. Call exactly once with the result object.",
      parameters: jsonSchema,
    };

    const maxRetries = opts?.maxValidateRetries ?? 2;
    let messages: Msg[] = [...req.messages];
    let attempts = 0;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      attempts = attempt;
      const attemptReq: ChatRequest = useJsonMode
        ? { ...req, messages, responseSchema: jsonSchema }
        : { ...req, messages, tools: [...(req.tools ?? []), emitTool], toolChoice: { name: "emit" } };
      const r = await chat(key, attemptReq, opts?.signal !== undefined ? { signal: opts.signal } : undefined);
      if (!r.ok) return r; // 传输层错误原样上抛（重试/熔断/fallback 已在 chat 内做完）

      const candidate = extractStructured(r.value.response);
      if (candidate.ok) {
        const parsed = schema.safeParse(candidate.value);
        if (parsed.success) return ok({ value: parsed.data, outcome: r.value });
        // 校验失败：把 zod 错误文本回灌为新 user 消息重试
        messages = [
          ...messages,
          assistantEcho(r.value.response),
          {
            role: "user",
            content:
              `Your previous reply failed schema validation:\n${z.prettifyError(parsed.error)}\n` +
              `Respond again with only a valid result matching the required JSON schema.`,
          },
        ];
      } else {
        messages = [
          ...messages,
          assistantEcho(r.value.response),
          {
            role: "user",
            content:
              `Your previous reply was not parseable: ${candidate.detail}\n` +
              `Respond again with only a valid result matching the required JSON schema.`,
          },
        ];
      }
      deps.logger.warn("model.structured-invalid-attempt", {
        key,
        attempt,
        correlationId: req.metadata?.correlationId,
      });
    }
    return err({ kind: "structured-invalid", attempts });
  }

  return {
    resolve,
    chat,
    chatStructured,
    updateRoutes(routes: Record<string, RouteEntry>): void {
      routeTable = { ...routes };
      deps.logger.info("model.routes-updated", { keys: Object.keys(routes) });
    },
  };
}
