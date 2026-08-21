/**
 * 路由（8.3）：resolve → 预算护栏 → 主路由经治理执行 → fallback 链 → 计量；
 * chatStructured（8.5）：原生 JSON、具名 emit 或自动 emit/正文 JSON + 校验-重试环。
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
const DEFAULT_OUTPUT_RESERVE_TOKENS = 4096;

function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.6);
}

/** 预算预检使用请求的保守序列化估算，并把最大输出额度算入最坏情况。 */
function estimateCallTokens(req: ChatRequest): number {
  const input = estimateTokens(
    JSON.stringify({
      system: req.system ?? "",
      messages: req.messages,
      tools: req.tools ?? [],
      responseSchema: req.responseSchema ?? null,
    }),
  );
  return input + (req.maxTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS);
}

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

function responseEcho(resp: ChatResponse): Msg[] {
  const messages: Msg[] = [{
    role: "assistant",
    ...(resp.text !== undefined ? { content: resp.text } : {}),
    ...(resp.toolCalls !== undefined ? { toolCalls: resp.toolCalls } : {}),
  }];
  for (const call of resp.toolCalls ?? []) {
    messages.push({
      role: "tool",
      callId: call.id,
      name: call.name,
      content: "结构化结果校验失败；请根据下一条纠错消息重新生成。",
    });
  }
  return messages;
}

function adaptStructuredAuto(req: ChatRequest, schema: Record<string, unknown>): ChatRequest {
  const emitTool: ToolDef = {
    name: "emit",
    description: "只调用一次，并在参数中返回最终结构化结果。",
    parameters: schema,
  };
  const adapted: ChatRequest = {
    ...req,
    messages: [
      ...req.messages,
      {
        role: "user",
        content:
          "请调用 emit 工具返回符合下列 JSON Schema 的结果；若不调用工具，则仅返回有效 JSON，" +
          "不要使用 Markdown 代码块或补充解释。\n" +
          `JSON Schema:\n${JSON.stringify(schema)}`,
      },
    ],
    tools: [emitTool],
    toolChoice: "auto",
  };
  delete adapted.responseSchema;
  return adapted;
}

function adaptForcedToolChoiceAuto(req: ChatRequest): ChatRequest | null {
  const choice = req.toolChoice;
  if (choice === undefined || choice === "auto") return req;
  const tools = req.tools ?? [];
  if (tools.length === 0) return null;

  if (choice === "required") {
    return {
      ...req,
      toolChoice: "auto",
      messages: [
        ...req.messages,
        { role: "user", content: "本轮必须调用提供的一个工具，不要直接输出最终答案。" },
      ],
    };
  }

  const target = tools.find((tool) => tool.name === choice.name);
  if (target === undefined) return null;
  return {
    ...req,
    tools: [target],
    toolChoice: "auto",
    messages: [
      ...req.messages,
      { role: "user", content: `请调用 ${target.name} 工具，不要调用其他工具或直接输出最终答案。` },
    ],
  };
}

/** 按实际 Provider 能力转换结构化意图与强制工具选择。 */
function adaptProviderRequest(req: ChatRequest, provider: IModelProvider): ChatRequest | null {
  const schema = req.responseSchema;
  if (schema !== undefined) {
    if (provider.capabilities.jsonMode) {
      return provider.capabilities.forcedToolChoice
        ? req
        : adaptForcedToolChoiceAuto(req);
    }
    if (provider.capabilities.forcedToolChoice === false) {
      if (!provider.capabilities.tools) return null;
      return adaptStructuredAuto(req, schema);
    }
    if (!provider.capabilities.tools) return null;

    const emitTool: ToolDef = {
      name: "emit",
      description: "只调用一次，并在参数中返回最终结构化结果。",
      parameters: schema,
    };
    const adapted = { ...req };
    delete adapted.responseSchema;
    adapted.tools = [...(req.tools ?? []).filter((tool) => tool.name !== "emit"), emitTool];
    adapted.toolChoice = { name: "emit" };
    return adapted;
  }

  if (
    provider.capabilities.forcedToolChoice === false &&
    typeof req.toolChoice === "object" &&
    req.toolChoice.name === "emit"
  ) {
    const emitTool = req.tools?.find((tool) => tool.name === "emit");
    if (emitTool !== undefined) return adaptStructuredAuto(req, emitTool.parameters);
  }
  return provider.capabilities.forcedToolChoice ? req : adaptForcedToolChoiceAuto(req);
}

export function createRouter(deps: RouterDeps): IModelRouter {
  let routeTable: Record<string, RouteEntry> = { ...deps.config.current().model.routes };
  const tokenReservations = new Map<string, number>();

  const resolve = (key: RouteKey): RouteEntry | null => routeTable[key] ?? null;

  const adjustReservation = (key: string, delta: number): void => {
    const next = (tokenReservations.get(key) ?? 0) + delta;
    if (next <= 0) tokenReservations.delete(key);
    else tokenReservations.set(key, next);
  };

  /** 执行单个候选（主路由或 fallback）：治理 + 计量。 */
  async function executeCandidate(
    routeKey: RouteKey,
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
      const providerFacingReq = { ...req };
      delete providerFacingReq.routeAffinity;
      const providerReq = adaptProviderRequest(providerFacingReq, provider);
      if (providerReq === null) {
        deps.logger.warn("model.request-capability-unavailable", {
          endpointId: cand.endpointId,
          model: cand.model,
          isFallback,
          correlationId: req.metadata?.correlationId,
        });
        result = err({ kind: "provider-unavailable" });
      } else {
        result = await deps.governance.execute(
          cand.endpointId,
          (sig) => provider.chat(providerReq, cand.model, sig),
          {
            timeoutMs,
            retries,
            // 同一 OpenAI-compatible 端点常按 model 路由到不同上游容量池。
            // fallback 若使用同端点的另一模型，不能被主模型的熔断状态连坐。
            circuitKey: JSON.stringify([cand.adapter, cand.endpointId, cand.model, routeKey]),
            ...(signal !== undefined ? { signal } : {}),
          },
        );
      }
    }
    const latencyMs = deps.clock.monotonic() - started;
    if (!result.ok && signal?.aborted) return result;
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
    if (opts?.signal?.aborted) return err({ kind: "timeout" });
    const route = resolve(key);
    if (route === null) return err({ kind: "bad-request", detail: `unknown route key: ${key}` });

    // 路由级参数默认（请求显式值优先）
    const cfg = deps.config.current().model;
    const effReq: ChatRequest = {
      ...req,
      ...(req.temperature === undefined && route.params?.temperature !== undefined
        ? { temperature: route.params.temperature }
        : {}),
      ...(req.maxTokens === undefined && route.params?.maxTokens !== undefined
        ? { maxTokens: route.params.maxTokens }
        : {}),
      ...(req.thinkingLevel === undefined && route.params?.thinkingLevel !== undefined
        ? { thinkingLevel: route.params.thinkingLevel }
        : {}),
    };
    const estimatedCallTokens = estimateCallTokens(effReq);
    if (route.budget?.perCallTokens !== undefined && estimatedCallTokens > route.budget.perCallTokens) {
      deps.logger.warn("model.call-token-budget-exceeded", {
        key,
        estimatedTokens: estimatedCallTokens,
        limit: route.budget.perCallTokens,
        correlationId: req.metadata?.correlationId,
      });
      return err({ kind: "budget-exceeded" });
    }

    // 预算护栏（8.6/8.7）：Token 护栏不依赖价格表；美元护栏只在单价已知时执行。
    const playerId = req.metadata?.playerId;
    let playerReservationKey: string | undefined;
    let routeReservationKey: string | undefined;
    if (playerId !== undefined) {
      const since = deps.clock.now() - HOUR_MS;
      const totalSpent = deps.meter.spentSince(playerId, since);
      const totalTokenLimit = cfg.budgets.perPlayerPerHourTokens;
      playerReservationKey = `player\u0000${playerId}`;
      const playerReservedTokens = tokenReservations.get(playerReservationKey) ?? 0;
      if (totalSpent.tokens + playerReservedTokens + estimatedCallTokens > totalTokenLimit) {
        deps.logger.warn("model.token-budget-exceeded", {
          playerId,
          spentTokens: totalSpent.tokens,
          reservedTokens: playerReservedTokens,
          estimatedTokens: estimatedCallTokens,
          limit: totalTokenLimit,
        });
        return err({ kind: "budget-exceeded" });
      }
      const totalUsdLimit = cfg.budgets.perPlayerPerHourUsd;
      if (totalSpent.usdKnown && totalSpent.usd >= totalUsdLimit) {
        deps.logger.warn("model.budget-exceeded", {
          playerId,
          spentUsd: totalSpent.usd,
          limit: totalUsdLimit,
        });
        return err({ kind: "budget-exceeded" });
      }

      const routeSpent = deps.meter.spentSince(playerId, since, {
        ...(req.metadata?.agentId !== undefined ? { agentId: req.metadata.agentId } : {}),
      });
      routeReservationKey = `route\u0000${playerId}\u0000${req.metadata?.agentId ?? key}`;
      const routeReservedTokens = tokenReservations.get(routeReservationKey) ?? 0;
      if (
        route.budget?.perHourTokens !== undefined &&
        routeSpent.tokens + routeReservedTokens + estimatedCallTokens > route.budget.perHourTokens
      ) {
        deps.logger.warn("model.route-token-budget-exceeded", {
          key,
          playerId,
          spentTokens: routeSpent.tokens,
          reservedTokens: routeReservedTokens,
          estimatedTokens: estimatedCallTokens,
          limit: route.budget.perHourTokens,
        });
        return err({ kind: "budget-exceeded" });
      }
      if (
        route.budget?.perHourUsd !== undefined &&
        routeSpent.usdKnown &&
        routeSpent.usd >= route.budget.perHourUsd
      ) {
        deps.logger.warn("model.route-budget-exceeded", {
          key,
          playerId,
          spentUsd: routeSpent.usd,
          limit: route.budget.perHourUsd,
        });
        return err({ kind: "budget-exceeded" });
      }
    }

    if (playerReservationKey !== undefined) {
      adjustReservation(playerReservationKey, estimatedCallTokens);
    }
    if (routeReservationKey !== undefined && route.budget?.perHourTokens !== undefined) {
      adjustReservation(routeReservationKey, estimatedCallTokens);
    }
    try {
      const candidates: Candidate[] = [
        { adapter: route.adapter, endpointId: route.endpointId, model: route.model },
        ...(route.fallbacks ?? []),
      ];
      const affinity = req.routeAffinity;
      const affinityIndex =
        affinity === undefined
          ? -1
          : candidates.findIndex(
              (candidate) =>
                candidate.adapter === affinity.adapter &&
                candidate.endpointId === affinity.endpointId &&
                candidate.model === affinity.model,
            );
      // 只向后跳过本轮工具循环中已经失败过的候选；未知/过期提示退回正常主路由。
      const startIndex = affinityIndex >= 0 ? affinityIndex : 0;
      let last = await executeCandidate(
        key,
        candidates[startIndex]!,
        route,
        effReq,
        startIndex > 0,
        opts?.signal,
      );
      if (last.ok) return last;
      if (opts?.signal?.aborted) return last;
      if (!shouldFallback(last.error)) return last;

      for (let index = startIndex + 1; index < candidates.length; index += 1) {
        if (opts?.signal?.aborted) return last;
        const r = await executeCandidate(key, candidates[index]!, route, effReq, index > 0, opts?.signal);
        if (r.ok) return r;
        last = r;
        // fallback 自身遇到不可转移错误（auth/bad-request 等）就不再向后试
        if (!shouldFallback(r.error)) return r;
      }
      return last;
    } finally {
      if (playerReservationKey !== undefined) {
        adjustReservation(playerReservationKey, -estimatedCallTokens);
      }
      if (routeReservationKey !== undefined && route.budget?.perHourTokens !== undefined) {
        adjustReservation(routeReservationKey, -estimatedCallTokens);
      }
    }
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

    const maxRetries = opts?.maxValidateRetries ?? 2;
    let messages: Msg[] = [...req.messages];
    let routeAffinity = req.routeAffinity;
    let attempts = 0;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      attempts = attempt;
      const attemptReq: ChatRequest = {
        ...req,
        messages,
        responseSchema: jsonSchema,
        ...(routeAffinity !== undefined ? { routeAffinity } : {}),
      };
      const r = await chat(key, attemptReq, opts?.signal !== undefined ? { signal: opts.signal } : undefined);
      if (!r.ok) return r; // 传输层错误原样上抛（重试/熔断/fallback 已在 chat 内做完）
      routeAffinity = r.value.used;

      const candidate = extractStructured(r.value.response);
      if (candidate.ok) {
        const parsed = schema.safeParse(candidate.value);
        if (parsed.success) return ok({ value: parsed.data, outcome: r.value });
        // 校验失败：把 zod 错误文本回灌为新 user 消息重试
        messages = [
          ...messages,
          ...responseEcho(r.value.response),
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
          ...responseEcho(r.value.response),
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
