/**
 * IPC 模型代理路由（docs/08 · 8.3.1）：IModelRouter over 父进程链路。
 * 本进程不持有 API Key——chat 把归一化 ChatRequest 包成 Envelope{kind:'request',
 * payload: ModelProxyRequest} 发给 runtime-host（中继到控制面集中 Gateway），
 * 按 envelope id 在 pending 表等 ModelProxyResponse（kind:'response'）回填。
 *  - 超时：clock 到期列表 + tick()（按 routeKey 计算完整请求预算，再加 15s 裕量；
 *    真正的模型超时/重试/熔断在控制面 Gateway 内完成，这里只兜「链路失联」）；
 *  - chatStructured：校验环在 Runtime 侧本地完成（zod schema 不可序列化，8.5）——
 *    每轮都携带 responseSchema，由控制面按实际 Provider 能力选择原生 JSON、强制工具或
 *    auto 工具；本地从正文 JSON / emit 参数提取候选并执行 zod 校验；
 *    zod safeParse 失败带错误文本重试（默认 ≤2 次）；
 *  - resolve() 只读查询 Runtime 已持有的非密钥路由元数据，供反射策略等模块做能力发现；
 *    updateRoutes() 仍为 no-op，真正的路由执行与热更权威保持在控制面。
 * @doc docs/08-model-layer.md#85-结构化输出可靠性关键
 */
import { z, type ZodType } from "zod";
import type { Clock, IdGenerator, ILogger, Result } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import type { RouteEntry } from "@voxmind/config";
import type {
  ChatOutcome,
  ChatRequest,
  ChatResponse,
  IModelRouter,
  ModelError,
  Msg,
  RouteKey,
} from "@voxmind/model-gateway";
import type { Envelope, ModelProxyCancel, ModelProxyRequest } from "@voxmind/protocol";
import { makeEnvelope, parseModelProxyResponse } from "@voxmind/protocol";

/** 链路裕量：控制面 Gateway 自身有超时/重试，这里只兜「响应彻底没回来」。 */
const PROXY_TIMEOUT_MARGIN_MS = 15_000;
/** 防止异常热配置让 IPC pending 无界滞留；链路裕量不计入此上限。 */
export const MAX_PROXY_REQUEST_BUDGET_MS = 15 * 60_000;
const RETRY_BACKOFF_BASE_MS = 200;
const RETRY_BACKOFF_CAP_MS = 4_000;
const RETRY_BACKOFF_JITTER_RATIO = 0.2;
const DEFAULT_VALIDATE_RETRIES = 2;

interface RequestBudgetRoute {
  timeoutMs?: number | undefined;
  retries?: number | undefined;
  fallbacks?: readonly unknown[] | undefined;
}

/**
 * 控制面一次 route chat 的串行最坏上界：主候选与 fallback 均复用相同超时/重试策略。
 * 退避参数须与 model-gateway/governance.ts 保持一致。
 */
export function calculateProxyRequestBudgetMs(
  defaults: Readonly<{ timeoutMs: number; retries: number }>,
  route: RequestBudgetRoute | undefined,
): number {
  const timeoutMs = route?.timeoutMs ?? defaults.timeoutMs;
  const retries = route?.retries ?? defaults.retries;
  const candidateCount = 1 + (route?.fallbacks?.length ?? 0);
  const uncappedRetryCount = Math.min(retries, 5);
  const uncappedBackoffMs =
    RETRY_BACKOFF_BASE_MS *
    (2 ** uncappedRetryCount - 1) *
    (1 + RETRY_BACKOFF_JITTER_RATIO);
  const cappedBackoffMs =
    Math.max(0, retries - uncappedRetryCount) *
    RETRY_BACKOFF_CAP_MS *
    (1 + RETRY_BACKOFF_JITTER_RATIO);
  const perCandidateMs = timeoutMs * (retries + 1) + uncappedBackoffMs + cappedBackoffMs;
  const totalMs = candidateCount * perCandidateMs;
  return Number.isFinite(totalMs)
    ? Math.min(MAX_PROXY_REQUEST_BUDGET_MS, Math.ceil(totalMs))
    : MAX_PROXY_REQUEST_BUDGET_MS;
}

const MODEL_ERROR_KINDS: ReadonlySet<string> = new Set([
  "timeout",
  "rate-limited",
  "server",
  "auth",
  "bad-request",
  "content-filtered",
  "structured-invalid",
  "budget-exceeded",
  "provider-unavailable",
  "network",
]);

/** ChatOutcome 反序列化边界的最小形状校验（不复刻全字段，只保证消费面可用）。 */
const OutcomeShapeSchema = z.looseObject({
  response: z.looseObject({
    text: z.string().optional(),
    toolCalls: z
      .array(z.looseObject({ id: z.string(), name: z.string(), args: z.unknown() }))
      .optional(),
    finishReason: z.string(),
    usage: z.looseObject({ inputTokens: z.number(), outputTokens: z.number() }),
  }),
  used: z.looseObject({ adapter: z.string(), endpointId: z.string(), model: z.string() }),
});

// ── 结构化候选提取（与 model-gateway/router.ts 8.5 同口径的本地实现）──────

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

/** 优先 emit 工具调用参数（args 为字符串时再解一层 JSON），其次正文 JSON。 */
function extractStructured(
  resp: ChatResponse,
): { ok: true; value: unknown } | { ok: false; detail: string } {
  const emitCall = resp.toolCalls?.find((c) => c.name === "emit");
  if (emitCall !== undefined) {
    if (typeof emitCall.args === "string") return parseJsonLoose(emitCall.args);
    return { ok: true, value: emitCall.args };
  }
  if (resp.text !== undefined) return parseJsonLoose(resp.text);
  return { ok: false, detail: "response contained no structured payload (no text, no emit tool call)" };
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

// ── 契约 ──────────────────────────────────────────────

export interface ProxyRouterDeps {
  /** 上行链路（parentLink.send 包装）。 */
  send: (envelope: Envelope) => void;
  playerId: string;
  clock: Clock;
  idGen: IdGenerator;
  logger: ILogger;
  /** Runtime 配置中的非密钥路由视图；仅用于能力发现，不在本地执行模型调用。 */
  resolveRoute: (key: RouteKey) => RouteEntry | null;
  /** 整条路由请求预算 ms（每次调用按 routeKey 实读热配置）。 */
  requestBudgetMs: (key: RouteKey) => number;
}

export interface IpcProxyRouter extends IModelRouter {
  /** 父进程 kind='response' 消息入口（runtime 消息分派调用）。 */
  handleResponse(payload: unknown): void;
  /** clock 驱动的超时扫描（runtime.tick() 周期调用）。 */
  tick(): void;
  /** 在途请求数（观测/测试）。 */
  pendingCount(): number;
}

interface PendingEntry {
  due: number;
  resolve: (r: Result<ChatOutcome, ModelError>) => void;
  correlationId?: string;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export function createProxyRouter(deps: ProxyRouterDeps): IpcProxyRouter {
  const logger = deps.logger.child({ module: "proxy-router" });
  const pending = new Map<string, PendingEntry>();

  const takePending = (id: string): PendingEntry | undefined => {
    const entry = pending.get(id);
    if (entry === undefined) return undefined;
    pending.delete(id);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    return entry;
  };

  const sendCancel = (forId: string, correlationId?: string): void => {
    const payload: ModelProxyCancel = { op: "model.chat.cancel", forId };
    try {
      deps.send(
        makeEnvelope("request", payload, {
          clock: deps.clock,
          idGen: deps.idGen,
          ...(correlationId !== undefined ? { correlationId } : {}),
        }),
      );
    } catch (e) {
      logger.warn("proxy.cancel-send-failed", {
        forId,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const cancelPending = (id: string): boolean => {
    const entry = takePending(id);
    if (entry === undefined) return false;
    sendCancel(id, entry.correlationId);
    entry.resolve(err({ kind: "timeout" }));
    return true;
  };

  const chat = (
    key: RouteKey,
    req: ChatRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<ChatOutcome, ModelError>> => {
    if (opts?.signal?.aborted) return Promise.resolve(err({ kind: "timeout" }));
    return new Promise<Result<ChatOutcome, ModelError>>((resolve) => {
      const payload: ModelProxyRequest = {
        op: "model.chat",
        routeKey: key,
        playerId: deps.playerId,
        chatReq: req as unknown as Record<string, unknown>,
      };
      const corr = req.metadata?.correlationId;
      const env = makeEnvelope("request", payload, {
        clock: deps.clock,
        idGen: deps.idGen,
        ...(corr !== undefined ? { correlationId: corr } : {}),
      });
      // 先登记再发送：应答可能在 send 内同步回灌（测试脚本/同进程链路）。
      const requestedBudgetMs = deps.requestBudgetMs(key);
      const requestBudgetMs =
        Number.isFinite(requestedBudgetMs) && requestedBudgetMs > 0
          ? Math.min(requestedBudgetMs, MAX_PROXY_REQUEST_BUDGET_MS)
          : MAX_PROXY_REQUEST_BUDGET_MS;
      const entry: PendingEntry = {
        due: deps.clock.now() + requestBudgetMs + PROXY_TIMEOUT_MARGIN_MS,
        resolve,
        ...(corr !== undefined ? { correlationId: corr } : {}),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      };
      if (opts?.signal !== undefined) {
        entry.onAbort = () => {
          cancelPending(env.id);
        };
      }
      pending.set(env.id, entry);
      if (entry.signal !== undefined && entry.onAbort !== undefined) {
        entry.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      try {
        deps.send(env);
      } catch (e) {
        takePending(env.id);
        const detail = e instanceof Error ? e.message : String(e);
        logger.warn("proxy.send-failed", { routeKey: key, detail });
        resolve(err({ kind: "network", detail: `ipc send failed: ${detail}` }));
      }
    });
  };

  async function chatStructured<T>(
    key: RouteKey,
    req: ChatRequest,
    schema: ZodType<T>,
    opts?: { signal?: AbortSignal; maxValidateRetries?: number },
  ): Promise<Result<{ value: T; outcome: ChatOutcome }, ModelError>> {
    let jsonSchema: Record<string, unknown>;
    try {
      jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return err({ kind: "bad-request", detail: `schema not convertible to JSON Schema: ${detail}` });
    }
    const maxRetries = opts?.maxValidateRetries ?? DEFAULT_VALIDATE_RETRIES;
    let messages: Msg[] = [...req.messages];
    let routeAffinity = req.routeAffinity;
    let attempts = 0;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      attempts = attempt;
      // 每轮保留结构化意图，让控制面针对实际主路由/fallback Provider 独立适配。
      const attemptReq: ChatRequest = {
        ...req,
        messages,
        responseSchema: jsonSchema,
        ...(routeAffinity !== undefined ? { routeAffinity } : {}),
      };
      const r = await chat(key, attemptReq, opts?.signal !== undefined ? { signal: opts.signal } : undefined);
      if (!r.ok) return r; // 传输层错误原样上抛
      routeAffinity = r.value.used;

      const candidate = extractStructured(r.value.response);
      let failText: string;
      if (candidate.ok) {
        const parsed = schema.safeParse(candidate.value);
        if (parsed.success) return ok({ value: parsed.data, outcome: r.value });
        failText = `failed schema validation:\n${z.prettifyError(parsed.error)}`;
      } else {
        failText = `was not parseable: ${candidate.detail}`;
      }
      messages = [
        ...messages,
        ...responseEcho(r.value.response),
        {
          role: "user",
          content:
            `Your previous reply ${failText}\n` +
            `Respond again with only a valid result matching the required JSON schema.`,
        },
      ];
      logger.warn("proxy.structured-invalid-attempt", {
        key,
        attempt,
        correlationId: req.metadata?.correlationId,
      });
    }
    return err({ kind: "structured-invalid", attempts });
  }

  return {
    // 只暴露 Runtime 已收到的非密钥路由元数据；调用仍始终经 IPC 交给控制面。
    resolve: deps.resolveRoute,
    chat,
    chatStructured,
    updateRoutes(): void {
      logger.debug("proxy.update-routes.noop", { note: "路由在控制面维护，Runtime 侧无路由表" });
    },

    handleResponse(payload: unknown): void {
      const parsed = parseModelProxyResponse(payload);
      if (!parsed.ok) {
        logger.warn("proxy.response.invalid", { code: parsed.error.code });
        return;
      }
      const resp = parsed.value;
      const entry = takePending(resp.forId);
      if (entry === undefined) {
        logger.debug("proxy.response.orphan", { forId: resp.forId });
        return;
      }
      if (resp.ok) {
        const shape = OutcomeShapeSchema.safeParse(resp.outcome);
        if (!shape.success) {
          entry.resolve(err({ kind: "bad-request", detail: "malformed ChatOutcome from gateway" }));
          return;
        }
        entry.resolve(ok(resp.outcome as unknown as ChatOutcome));
        return;
      }
      const kind = (resp.error as { kind?: unknown } | undefined)?.kind;
      entry.resolve(
        err(
          typeof kind === "string" && MODEL_ERROR_KINDS.has(kind)
            ? (resp.error as unknown as ModelError)
            : { kind: "provider-unavailable" },
        ),
      );
    },

    tick(): void {
      const now = deps.clock.now();
      for (const [id, entry] of [...pending]) {
        if (entry.due <= now) {
          logger.warn("proxy.request.timeout", { id });
          cancelPending(id);
        }
      }
    },

    pendingCount: () => pending.size,
  };
}
