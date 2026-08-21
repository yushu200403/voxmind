/**
 * @voxmind/model-gateway 契约测试（8.11）：全部走 FakeProvider（extraProviders 注入），
 * 覆盖文本/工具往返、结构化环、重试/超时/熔断/fallback/预算/热更/计量。
 * 不依赖真实时间（ManualClock + immediateSleeper）与网络。
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ManualClock,
  err,
  immediateSleeper,
  noopLogger,
  ok,
  seededRng,
  type Result,
} from "@voxmind/core";
import { loadConfig, type IConfigStore, type RouteEntry } from "@voxmind/config";
import {
  createFakeProvider,
  createGovernance,
  createModelGateway,
  type ChatRequest,
  type FakeProviderScript,
  type GovernanceOpts,
  type IModelProvider,
  type MeterRecord,
  type ModelGatewayHandle,
} from "@voxmind/model-gateway";

function unwrapOk<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

function unwrapErr<T, E>(r: Result<T, E>): E {
  if (r.ok) throw new Error(`expected err, got ok: ${JSON.stringify(r.value)}`);
  return r.error;
}

function fake(id: string, steps: FakeProviderScript["steps"]) {
  return createFakeProvider(id, { steps });
}

function route(endpointId: string, extra?: Partial<RouteEntry>): RouteEntry {
  return { adapter: "openai-chat-completions", endpointId, model: "m-test", retries: 0, ...extra };
}

function rq(text = "hello", playerId?: string): ChatRequest {
  return {
    messages: [{ role: "user", content: text }],
    ...(playerId !== undefined
      ? { metadata: { agentId: "agent-1", correlationId: "corr-1", playerId } }
      : {}),
  };
}

interface SetupOpts {
  routes: Record<string, RouteEntry>;
  endpoints?: Record<string, { baseUrl: string; apiKeyEnv?: string }>;
  prices?: Record<string, { inPerMTok: number; outPerMTok: number; cachedInPerMTok?: number }>;
  budgets?: { perPlayerPerHourUsd: number; perPlayerPerHourTokens?: number };
  providers?: Record<string, IModelProvider>;
  governance?: GovernanceOpts;
  fetchImpl?: typeof fetch;
  meterSink?: (r: MeterRecord) => void;
}

function setup(opts: SetupOpts): { store: IConfigStore; clock: ManualClock; gw: ModelGatewayHandle } {
  const store = unwrapOk(
    loadConfig({
      env: {},
      overrides: [
        {
          model: {
            routes: opts.routes,
            ...(opts.endpoints !== undefined ? { endpoints: opts.endpoints } : {}),
            ...(opts.prices !== undefined ? { prices: opts.prices } : {}),
            ...(opts.budgets !== undefined ? { budgets: opts.budgets } : {}),
          },
        },
      ],
    }),
  );
  const clock = new ManualClock();
  const gw = createModelGateway({
    config: store,
    clock,
    rng: seededRng(7),
    logger: noopLogger,
    sleeper: immediateSleeper,
    ...(opts.providers !== undefined ? { extraProviders: opts.providers } : {}),
    ...(opts.governance !== undefined ? { governance: opts.governance } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.meterSink !== undefined ? { meterSink: opts.meterSink } : {}),
  });
  return { store, clock, gw };
}

const StructSchema = z.object({ action: z.string(), count: z.number().int() });

describe("文本与工具调用", () => {
  it("文本回复：返回归一化 text/finishReason/usage 与主路由落点", async () => {
    const fp = fake("fp", [{ kind: "text", text: "hi there", inTok: 42, outTok: 7 }]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.response.text).toBe("hi there");
    expect(out.response.finishReason).toBe("stop");
    expect(out.response.usage).toEqual({ inputTokens: 42, outputTokens: 7 });
    expect(out.used).toEqual({
      adapter: "openai-chat-completions",
      endpointId: "fp",
      model: "m-test",
    });
  });

  it("工具调用往返：toolCalls 归一化，tool 结果消息原样传给 Provider", async () => {
    const fp = fake("fp", [
      { kind: "toolCall", name: "dig", args: { depth: 3 } },
      { kind: "text", text: "done digging" },
    ]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const first = unwrapOk(await gw.router.chat("main", rq("dig down")));
    expect(first.response.finishReason).toBe("tool_use");
    const call = first.response.toolCalls?.[0];
    expect(call?.name).toBe("dig");
    expect(call?.args).toEqual({ depth: 3 });

    const followUp: ChatRequest = {
      messages: [
        { role: "user", content: "dig down" },
        { role: "assistant", toolCalls: first.response.toolCalls ?? [] },
        { role: "tool", callId: call?.id ?? "", name: "dig", content: '{"ok":true}' },
      ],
    };
    const second = unwrapOk(await gw.router.chat("main", followUp));
    expect(second.response.text).toBe("done digging");
    const received = fp.calls[1]?.req.messages;
    expect(received?.some((m) => m.role === "tool")).toBe(true);
  });
});

describe("结构化输出（8.5）", () => {
  it("jsonMode 路径成功：responseSchema 传给 Provider，值经 schema 校验", async () => {
    const fp = fake("fp", [{ kind: "structured", value: { action: "mine", count: 2 } }]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "mine", count: 2 });
    const sentSchema = fp.calls[0]?.req.responseSchema;
    expect(sentSchema?.["type"]).toBe("object");
    expect(fp.calls[0]?.req.toolChoice).toBeUndefined();
  });

  it("无 jsonMode 时走强制工具 emit：toolChoice={name:'emit'}，参数即 schema", async () => {
    const fp = fake("fp", [{ kind: "structured", value: { action: "craft", count: 1 } }]);
    fp.capabilities.jsonMode = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "craft", count: 1 });
    const sent = fp.calls[0]?.req;
    expect(sent?.toolChoice).toEqual({ name: "emit" });
    const emit = sent?.tools?.find((t) => t.name === "emit");
    expect(emit).toBeDefined();
    const props = emit?.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(["action", "count"]);
  });

  it("无 jsonMode 且不支持强制工具选择时改用 auto emit", async () => {
    const fp = fake("fp", [{ kind: "structured", value: { action: "craft", count: 2 } }]);
    fp.capabilities.jsonMode = false;
    fp.capabilities.forcedToolChoice = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });

    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));

    expect(out.value).toEqual({ action: "craft", count: 2 });
    const sent = fp.calls[0]?.req;
    expect(sent?.responseSchema).toBeUndefined();
    expect(sent?.toolChoice).toBe("auto");
    expect(sent?.tools?.some((tool) => tool.name === "emit")).toBe(true);
    const last = sent?.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.role === "user" && last.content).toContain("JSON Schema");
    expect(last?.role === "user" && last.content).toContain('"action"');
  });

  it("auto emit 返回工具调用时可直接提取结构化参数", async () => {
    const fp = fake("fp", [
      { kind: "toolCall", name: "emit", args: { action: "craft", count: 2 } },
    ]);
    fp.capabilities.jsonMode = false;
    fp.capabilities.forcedToolChoice = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });

    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));

    expect(out.value).toEqual({ action: "craft", count: 2 });
    expect(fp.calls[0]?.req.toolChoice).toBe("auto");
  });

  it("不支持强制工具选择时把玩家代理的 emit 重试转成 auto emit", async () => {
    const fp = fake("fp", [{ kind: "structured", value: { action: "mine", count: 3 } }]);
    fp.capabilities.jsonMode = false;
    fp.capabilities.forcedToolChoice = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const jsonSchema = z.toJSONSchema(StructSchema) as Record<string, unknown>;

    const out = unwrapOk(
      await gw.router.chat("main", {
        ...rq(),
        tools: [{ name: "emit", description: "返回结构化结果", parameters: jsonSchema }],
        toolChoice: { name: "emit" },
      }),
    );

    expect(out.response.text).toContain('"action":"mine"');
    const sent = fp.calls[0]?.req;
    expect(sent?.toolChoice).toBe("auto");
    expect(sent?.tools?.map((tool) => tool.name)).toEqual(["emit"]);
    expect(sent?.messages.at(-1)?.role).toBe("user");
  });

  it("不支持强制工具选择时把 required 降为带约束提示的 auto", async () => {
    const fp = fake("fp", [{ kind: "toolCall", name: "echo", args: { text: "ping" } }]);
    fp.capabilities.forcedToolChoice = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const request = {
      ...rq(),
      tools: [{ name: "echo", description: "回显", parameters: { type: "object" } }],
      toolChoice: "required" as const,
    };

    const out = unwrapOk(await gw.router.chat("main", request));

    expect(out.response.toolCalls?.[0]?.name).toBe("echo");
    expect(fp.calls[0]?.req.toolChoice).toBe("auto");
    const last = fp.calls[0]?.req.messages.at(-1);
    expect(last?.role === "user" && last.content).toContain("必须调用");
  });

  it("不支持强制工具选择时只保留具名目标工具并改用 auto", async () => {
    const fp = fake("fp", [{ kind: "toolCall", name: "echo", args: { text: "ping" } }]);
    fp.capabilities.forcedToolChoice = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });

    unwrapOk(
      await gw.router.chat("main", {
        ...rq(),
        tools: [
          { name: "other", description: "其他", parameters: { type: "object" } },
          { name: "echo", description: "回显", parameters: { type: "object" } },
        ],
        toolChoice: { name: "echo" },
      }),
    );

    expect(fp.calls[0]?.req.toolChoice).toBe("auto");
    expect(fp.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual(["echo"]);
    const last = fp.calls[0]?.req.messages.at(-1);
    expect(last?.role === "user" && last.content).toContain("echo");
  });

  it("emit 参数校验失败后补齐 tool 结果消息再重试", async () => {
    const fp = fake("fp", [
      { kind: "structured", value: { action: "mine", count: "bad" } },
      { kind: "structured", value: { action: "mine", count: 4 } },
    ]);
    fp.capabilities.jsonMode = false;
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });

    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));

    expect(out.value).toEqual({ action: "mine", count: 4 });
    const retryMessages = fp.calls[1]?.req.messages ?? [];
    expect(retryMessages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
  });

  it("JSON 主路由失败后，工具型 fallback 按自身能力接收 emit 请求", async () => {
    const primary = fake("primary", [{ kind: "network-error" }]);
    const fallback = fake("fallback", [{ kind: "structured", value: { action: "craft", count: 2 } }]);
    fallback.capabilities.jsonMode = false;
    const { gw } = setup({
      routes: {
        main: route("primary", {
          fallbacks: [
            {
              adapter: "openai-chat-completions",
              endpointId: "fallback",
              model: "m-test",
            },
          ],
        }),
      },
      providers: { primary, fallback },
    });

    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "craft", count: 2 });
    expect(primary.calls[0]?.req.responseSchema).toBeDefined();
    expect(fallback.calls[0]?.req.responseSchema).toBeUndefined();
    expect(fallback.calls[0]?.req.toolChoice).toEqual({ name: "emit" });
    expect(fallback.calls[0]?.req.tools?.filter((tool) => tool.name === "emit")).toHaveLength(1);
  });

  it("工具型主路由失败后，JSON fallback 恢复原生 responseSchema", async () => {
    const primary = fake("primary", [{ kind: "network-error" }]);
    primary.capabilities.jsonMode = false;
    const fallback = fake("fallback", [{ kind: "structured", value: { action: "mine", count: 3 } }]);
    const { gw } = setup({
      routes: {
        main: route("primary", {
          fallbacks: [
            {
              adapter: "openai-chat-completions",
              endpointId: "fallback",
              model: "m-test",
            },
          ],
        }),
      },
      providers: { primary, fallback },
    });

    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "mine", count: 3 });
    expect(primary.calls[0]?.req.responseSchema).toBeUndefined();
    expect(primary.calls[0]?.req.toolChoice).toEqual({ name: "emit" });
    expect(fallback.calls[0]?.req.responseSchema).toBeDefined();
    expect(fallback.calls[0]?.req.toolChoice).toBeUndefined();
  });

  it("非法 JSON 后带错误重试成功：错误文本回灌为新 user 消息", async () => {
    const fp = fake("fp", [
      { kind: "invalid-json", raw: "oops not json" },
      { kind: "structured", value: { action: "mine", count: 5 } },
    ]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "mine", count: 5 });
    expect(fp.calls).toHaveLength(2);
    const retryMessages = fp.calls[1]?.req.messages ?? [];
    expect(retryMessages).toHaveLength(3); // 原 user + assistant 回显 + 纠错 user
    const lastMsg = retryMessages[retryMessages.length - 1];
    expect(lastMsg?.role).toBe("user");
    expect(lastMsg?.role === "user" && lastMsg.content).toContain("not parseable");
  });

  it("schema 校验失败（可解析但形状错误）重试成功：回灌 zod 错误文本", async () => {
    const fp = fake("fp", [
      { kind: "structured", value: { action: 123, count: "x" } },
      { kind: "structured", value: { action: "mine", count: 5 } },
    ]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const out = unwrapOk(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(out.value).toEqual({ action: "mine", count: 5 });
    const lastMsg = fp.calls[1]?.req.messages.at(-1);
    expect(lastMsg?.role === "user" && lastMsg.content).toContain("failed schema validation");
  });

  it("重试耗尽返回 structured-invalid，attempts=maxValidateRetries+1", async () => {
    const fp = fake("fp", [{ kind: "invalid-json", raw: "still garbage" }]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const e = unwrapErr(await gw.router.chatStructured("main", rq(), StructSchema));
    expect(e).toEqual({ kind: "structured-invalid", attempts: 3 });
    expect(fp.calls).toHaveLength(3);
  });
});

describe("重试与超时（8.6）", () => {
  it("429 退避重试后成功（immediateSleeper，不等真实时间）", async () => {
    const fp = fake("fp", [
      { kind: "rate-limited", retryAfterMs: 500 },
      { kind: "text", text: "recovered" },
    ]);
    const { gw } = setup({ routes: { main: route("fp", { retries: 2 }) }, providers: { fp } });
    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.response.text).toBe("recovered");
    expect(fp.calls).toHaveLength(2);
  });

  it("retries=0 时 429 直接失败并带 retryAfterMs", async () => {
    const fp = fake("fp", [{ kind: "rate-limited", retryAfterMs: 1234 }]);
    const { gw } = setup({ routes: { main: route("fp") }, providers: { fp } });
    const e = unwrapErr(await gw.router.chat("main", rq()));
    expect(e).toEqual({ kind: "rate-limited", retryAfterMs: 1234 });
  });

  it("挂起超过 timeoutMs → err(timeout)", async () => {
    const fp = fake("fp", [{ kind: "hang", ms: 30 }]);
    const { gw } = setup({ routes: { main: route("fp", { timeoutMs: 1 }) }, providers: { fp } });
    const e = unwrapErr(await gw.router.chat("main", rq()));
    expect(e).toEqual({ kind: "timeout" });
  });
});

describe("熔断与 fallback（8.6/8.8）", () => {
  it("调用方取消后不尝试 fallback，且不记录零用量失败", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const primary: IModelProvider = {
      id: "primary",
      adapter: "openai-chat-completions",
      capabilities: {
        tools: true,
        streaming: false,
        jsonMode: true,
        promptCache: false,
        forcedToolChoice: true,
      },
      chat: async (_req, _model, signal) => {
        markStarted();
        return await new Promise((resolve) => {
          if (signal?.aborted) {
            resolve(err({ kind: "timeout" }));
            return;
          }
          signal?.addEventListener("abort", () => resolve(err({ kind: "timeout" })), {
            once: true,
          });
        });
      },
    };
    const fallback = fake("fallback", [{ kind: "text", text: "不应调用" }]);
    const records: MeterRecord[] = [];
    const { gw } = setup({
      routes: {
        main: route("primary", {
          fallbacks: [
            {
              adapter: "openai-chat-completions",
              endpointId: "fallback",
              model: "m-test",
            },
          ],
        }),
      },
      providers: { primary, fallback },
      meterSink: (record) => records.push(record),
    });
    const controller = new AbortController();
    const pending = gw.router.chat("main", rq("取消", "p1"), { signal: controller.signal });
    await started;

    controller.abort();
    expect(unwrapErr(await pending)).toEqual({ kind: "timeout" });
    expect(fallback.calls).toHaveLength(0);
    expect(records).toHaveLength(0);
  });

  it("连续失败达阈值后熔断打开：主端点不再被调用，直接走 fallback", async () => {
    const primary = fake("primary", [{ kind: "server-error", status: 502 }]);
    const backup = fake("backup", [{ kind: "text", text: "from backup" }]);
    const { gw } = setup({
      routes: {
        main: route("primary", {
          fallbacks: [{ adapter: "openai-chat-completions", endpointId: "backup", model: "m-test" }],
        }),
      },
      providers: { primary, backup },
      governance: { breakerThreshold: 2, breakerCooldownMs: 30_000 },
    });
    for (let i = 0; i < 3; i++) {
      const out = unwrapOk(await gw.router.chat("main", rq()));
      expect(out.response.text).toBe("from backup");
      expect(out.used.endpointId).toBe("backup");
    }
    expect(primary.calls).toHaveLength(2); // 第 3 次熔断打开，主端点未被调用
    expect(backup.calls).toHaveLength(3);
  });

  it("同一端点的 Gatekeeper 熔断不会连带阻断主 Agent", async () => {
    const shared = fake("shared", [
      { kind: "server-error", status: 502 },
      { kind: "server-error", status: 502 },
      { kind: "text", text: "主 Agent 正常" },
    ]);
    const { gw } = setup({
      routes: {
        gatekeeper: route("shared"),
        "main-brain": route("shared"),
      },
      providers: { shared },
      governance: { breakerThreshold: 2, breakerCooldownMs: 30_000 },
    });

    unwrapErr(await gw.router.chat("gatekeeper", rq()));
    unwrapErr(await gw.router.chat("gatekeeper", rq()));
    expect(unwrapErr(await gw.router.chat("gatekeeper", rq()))).toEqual({
      kind: "provider-unavailable",
    });

    const main = unwrapOk(await gw.router.chat("main-brain", rq()));
    expect(main.response.text).toBe("主 Agent 正常");
    expect(shared.calls).toHaveLength(3);
  });

  it("同一路由同一端点的不同模型各自熔断，主模型失败仍会尝试 fallback 模型", async () => {
    const shared = fake("shared", [
      { kind: "server-error", status: 503 },
      { kind: "text", text: "fallback model recovered" },
    ]);
    const { gw } = setup({
      routes: {
        main: route("shared", {
          model: "primary-model",
          fallbacks: [
            {
              adapter: "openai-chat-completions",
              endpointId: "shared",
              model: "fallback-model",
            },
          ],
        }),
      },
      providers: { shared },
      governance: { breakerThreshold: 1, breakerCooldownMs: 30_000 },
    });

    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.response.text).toBe("fallback model recovered");
    expect(out.used).toEqual({
      adapter: "openai-chat-completions",
      endpointId: "shared",
      model: "fallback-model",
    });
    expect(shared.calls.map((call) => call.model)).toEqual(["primary-model", "fallback-model"]);
  });

  it("同一工具循环粘住已成功 fallback，不再从已失败主候选重新排队", async () => {
    const primary = fake("primary", [{ kind: "server-error", status: 503 }]);
    const fallback = fake("fallback", [
      { kind: "toolCall", name: "perception.query", args: { what: "inventory" } },
      { kind: "text", text: "基于工具结果完成决策" },
    ]);
    const { gw } = setup({
      routes: {
        main: route("primary", {
          fallbacks: [
            {
              adapter: "openai-chat-completions",
              endpointId: "fallback",
              model: "fallback-model",
            },
          ],
        }),
      },
      providers: { primary, fallback },
    });

    const first = unwrapOk(await gw.router.chat("main", rq("先观察")));
    expect(first.used.endpointId).toBe("fallback");
    const second = unwrapOk(
      await gw.router.chat("main", {
        ...rq("根据观察继续"),
        routeAffinity: first.used,
      }),
    );

    expect(second.response.text).toBe("基于工具结果完成决策");
    expect(primary.calls).toHaveLength(1);
    expect(fallback.calls).toHaveLength(2);
    expect(fallback.calls.every((call) => call.req.routeAffinity === undefined)).toBe(true);
  });

  it("熔断冷却后半开试探：成功则关闭断路器恢复主路由", async () => {
    const fp = fake("fp", [
      { kind: "server-error", status: 500 },
      { kind: "server-error", status: 500 },
      { kind: "text", text: "healed" },
    ]);
    const { gw, clock } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      governance: { breakerThreshold: 2, breakerCooldownMs: 30_000 },
    });
    unwrapErr(await gw.router.chat("main", rq()));
    unwrapErr(await gw.router.chat("main", rq()));
    // 熔断已打开：不触达 Provider
    const e = unwrapErr(await gw.router.chat("main", rq()));
    expect(e).toEqual({ kind: "provider-unavailable" });
    expect(fp.calls).toHaveLength(2);
    clock.advance(30_001);
    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.response.text).toBe("healed");
    expect(out.used.endpointId).toBe("fp");
  });

  it("fallback 链依次落点：计量 outcome 依次为 error/error/fallback 且带成本", async () => {
    const records: MeterRecord[] = [];
    const a = fake("a", [{ kind: "network-error" }]);
    const b = fake("b", [{ kind: "server-error", status: 503 }]);
    const c = fake("c", [{ kind: "text", text: "third time lucky", inTok: 10, outTok: 5 }]);
    const { gw } = setup({
      routes: {
        main: route("a", {
          fallbacks: [
            { adapter: "openai-chat-completions", endpointId: "b", model: "m-test" },
            { adapter: "openai-chat-completions", endpointId: "c", model: "m-test" },
          ],
        }),
      },
      providers: { a, b, c },
      prices: { "m-test": { inPerMTok: 100, outPerMTok: 200 } },
      meterSink: (r) => records.push(r),
    });
    const out = unwrapOk(await gw.router.chat("main", rq("go", "p1")));
    expect(out.used.endpointId).toBe("c");
    expect(out.costUsd).toBeCloseTo((10 * 100 + 5 * 200) / 1e6, 10);
    expect(records.map((r) => r.outcome)).toEqual(["error", "error", "fallback"]);
    expect(records.map((r) => r.endpointId)).toEqual(["a", "b", "c"]);
    expect(records[2]?.usd).toBeCloseTo(0.002, 10);
    expect(records[2]?.playerId).toBe("p1");
  });

  it("全部候选失败返回最后一个错误", async () => {
    const a = fake("a", [{ kind: "network-error" }]);
    const b = fake("b", [{ kind: "server-error", status: 503 }]);
    const { gw } = setup({
      routes: {
        main: route("a", {
          fallbacks: [{ adapter: "openai-chat-completions", endpointId: "b", model: "m-test" }],
        }),
      },
      providers: { a, b },
    });
    const e = unwrapErr(await gw.router.chat("main", rq()));
    expect(e).toEqual({ kind: "server", status: 503 });
  });

  it("不可重试错误（auth）不触发 fallback，fetch 与 fallback 都不被调用", async () => {
    delete process.env["VOXMIND_TEST_ABSENT_KEY"];
    let fetchCount = 0;
    const fetchImpl = (async () => {
      fetchCount += 1;
      throw new Error("must not reach network");
    }) as unknown as typeof fetch;
    const fb = fake("fb", [{ kind: "text", text: "should not be used" }]);
    const { gw } = setup({
      routes: {
        main: {
          adapter: "openai-chat-completions",
          endpointId: "openai",
          model: "m-test",
          retries: 0,
          fallbacks: [{ adapter: "openai-chat-completions", endpointId: "fb", model: "m-test" }],
        },
      },
      endpoints: { openai: { baseUrl: "https://api.test.local/v1", apiKeyEnv: "VOXMIND_TEST_ABSENT_KEY" } },
      providers: { fb },
      fetchImpl,
    });
    const e = unwrapErr(await gw.router.chat("main", rq()));
    expect(e).toEqual({ kind: "auth" });
    expect(fetchCount).toBe(0);
    expect(fb.calls).toHaveLength(0);
  });
});

describe("预算护栏（8.7）", () => {
  it("窗口内已知花费达上限 → budget-exceeded；其他玩家不受影响", async () => {
    const fp = fake("fp", [{ kind: "text", text: "big", inTok: 2_000_000, outTok: 1_000_000 }]);
    const { gw } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      prices: { "m-test": { inPerMTok: 1, outPerMTok: 1 } }, // 首次调用花费 $3
      budgets: { perPlayerPerHourUsd: 2 },
    });
    unwrapOk(await gw.router.chat("main", rq("first", "p1")));
    const e = unwrapErr(await gw.router.chat("main", rq("second", "p1")));
    expect(e).toEqual({ kind: "budget-exceeded" });
    unwrapOk(await gw.router.chat("main", rq("other player", "p2")));
  });

  it("无单价（usd 未知）时美元护栏不拦截，仍按 Token 计量", async () => {
    const fp = fake("fp", [{ kind: "text", text: "big", inTok: 9_000_000, outTok: 1_000_000 }]);
    const { gw, clock } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      budgets: { perPlayerPerHourUsd: 2, perPlayerPerHourTokens: 30_000_000 },
    });
    unwrapOk(await gw.router.chat("main", rq("first", "p1")));
    unwrapOk(await gw.router.chat("main", rq("second", "p1"))); // 不拦
    const spent = gw.meter.spentSince("p1", clock.now() - 3_600_000);
    expect(spent.usdKnown).toBe(false);
    expect(spent.tokens).toBe(2 * 10_000_000);
  });

  it("无单价时达到玩家小时 Token 上限仍会拦截", async () => {
    const fp = fake("fp", [{ kind: "text", text: "big", inTok: 90, outTok: 10 }]);
    const { gw } = setup({
      routes: { main: route("fp", { params: { maxTokens: 10 } }) },
      providers: { fp },
      budgets: { perPlayerPerHourUsd: 2, perPlayerPerHourTokens: 100 },
    });
    unwrapOk(await gw.router.chat("main", rq("first", "p1")));
    expect(unwrapErr(await gw.router.chat("main", rq("second", "p1")))).toEqual({
      kind: "budget-exceeded",
    });
  });

  it("并发在途调用会预留估算 Token，避免共同越过小时上限", async () => {
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    let calls = 0;
    const blocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const provider: IModelProvider = {
      id: "reserved",
      adapter: "openai-chat-completions",
      capabilities: {
        tools: true,
        streaming: false,
        jsonMode: true,
        promptCache: false,
        forcedToolChoice: true,
      },
      chat: async () => {
        calls += 1;
        markStarted();
        await blocked;
        return ok({
          text: "完成",
          finishReason: "stop" as const,
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    };
    const { gw } = setup({
      routes: { main: route("reserved", { params: { maxTokens: 100 } }) },
      providers: { reserved: provider },
      budgets: { perPlayerPerHourUsd: 2, perPlayerPerHourTokens: 200 },
    });

    const first = gw.router.chat("main", rq("first", "p1"));
    await started;
    expect(unwrapErr(await gw.router.chat("main", rq("second", "p1")))).toEqual({
      kind: "budget-exceeded",
    });
    expect(calls).toBe(1);
    releaseFirst();
    expect((await first).ok).toBe(true);
  });

  it("路由单次 Token 预算在请求发出前拦截", async () => {
    const fp = fake("fp", [{ kind: "text", text: "unused" }]);
    const { gw } = setup({
      routes: {
        main: route("fp", {
          params: { maxTokens: 100 },
          budget: { perCallTokens: 10 },
        }),
      },
      providers: { fp },
    });
    expect(unwrapErr(await gw.router.chat("main", rq("请求", "p1")))).toEqual({
      kind: "budget-exceeded",
    });
    expect(fp.calls).toHaveLength(0);
  });

  it("窗口滑动：超过 1 小时后旧花费不再计入，恢复放行", async () => {
    const fp = fake("fp", [{ kind: "text", text: "big", inTok: 2_000_000, outTok: 1_000_000 }]);
    const { gw, clock } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      prices: { "m-test": { inPerMTok: 1, outPerMTok: 1 } },
      budgets: { perPlayerPerHourUsd: 2 },
    });
    unwrapOk(await gw.router.chat("main", rq("first", "p1")));
    unwrapErr(await gw.router.chat("main", rq("blocked", "p1")));
    clock.advance(3_600_001);
    unwrapOk(await gw.router.chat("main", rq("after window", "p1")));
  });
});

describe("路由热更（8.3）", () => {
  it("updateRoutes 立即生效：下一次调用走新端点", async () => {
    const fp1 = fake("fp1", [{ kind: "text", text: "one" }]);
    const fp2 = fake("fp2", [{ kind: "text", text: "two" }]);
    const { gw } = setup({ routes: { main: route("fp1") }, providers: { fp1, fp2 } });
    expect(unwrapOk(await gw.router.chat("main", rq())).used.endpointId).toBe("fp1");
    gw.router.updateRoutes({
      main: { adapter: "openai-chat-completions", endpointId: "fp2", model: "m-new", retries: 0 },
    });
    expect(gw.router.resolve("main")?.endpointId).toBe("fp2");
    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.used).toEqual({ adapter: "openai-chat-completions", endpointId: "fp2", model: "m-new" });
    expect(fp1.calls).toHaveLength(1);
  });

  it("config store 更新路由自动生效（subscribe 通道）", async () => {
    const fp1 = fake("fp1", [{ kind: "text", text: "one" }]);
    const fp2 = fake("fp2", [{ kind: "text", text: "two" }]);
    const { gw, store } = setup({ routes: { main: route("fp1") }, providers: { fp1, fp2 } });
    unwrapOk(await gw.router.chat("main", rq()));
    const r = store.update({
      model: { routes: { main: { adapter: "openai-chat-completions", endpointId: "fp2", model: "m-test" } } },
    });
    expect(r.ok).toBe(true);
    const out = unwrapOk(await gw.router.chat("main", rq()));
    expect(out.used.endpointId).toBe("fp2");
    expect(fp2.calls).toHaveLength(1);
  });

  it("未知路由键：resolve 返回 null，chat 返回 bad-request", async () => {
    const { gw } = setup({ routes: {}, providers: {} });
    expect(gw.router.resolve("nope")).toBeNull();
    const e = unwrapErr(await gw.router.chat("nope", rq()));
    expect(e.kind).toBe("bad-request");
  });

  it("路由级 params 作为默认值注入请求；请求显式值优先", async () => {
    const fp = fake("fp", [{ kind: "text", text: "a" }]);
    const { gw } = setup({
      routes: {
        main: route("fp", {
          params: { temperature: 0.5, maxTokens: 77, thinkingLevel: "minimal" },
        }),
      },
      providers: { fp },
    });
    unwrapOk(await gw.router.chat("main", rq()));
    expect(fp.calls[0]?.req.temperature).toBe(0.5);
    expect(fp.calls[0]?.req.maxTokens).toBe(77);
    expect(fp.calls[0]?.req.thinkingLevel).toBe("minimal");
    unwrapOk(await gw.router.chat("main", { ...rq(), temperature: 0.9 }));
    expect(fp.calls[1]?.req.temperature).toBe(0.9);
    expect(fp.calls[1]?.req.maxTokens).toBe(77);
  });
});

describe("计量（8.7）", () => {
  it("meterSink 收到完整记录字段（agentId/playerId/ts/usage/usd/outcome）", async () => {
    const records: MeterRecord[] = [];
    const fp = fake("fp", [{ kind: "text", text: "a", inTok: 100, outTok: 50 }]);
    const { gw, clock } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      prices: { "m-test": { inPerMTok: 10, outPerMTok: 20 } },
      meterSink: (r) => records.push(r),
    });
    unwrapOk(await gw.router.chat("main", rq("x", "p1")));
    expect(records).toHaveLength(1);
    const r = records[0];
    expect(r?.agentId).toBe("agent-1");
    expect(r?.playerId).toBe("p1");
    expect(r?.endpointId).toBe("fp");
    expect(r?.model).toBe("m-test");
    expect(r?.outcome).toBe("ok");
    expect(r?.ts).toBe(clock.now());
    expect(r?.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(r?.usd).toBeCloseTo((100 * 10 + 50 * 20) / 1e6, 12);
  });

  it("spentSince 按玩家与窗口聚合 token/usd", async () => {
    const fp = fake("fp", [{ kind: "text", text: "a", inTok: 10, outTok: 5 }]);
    const { gw, clock } = setup({
      routes: { main: route("fp") },
      providers: { fp },
      prices: { "m-test": { inPerMTok: 1000, outPerMTok: 1000 } },
    });
    unwrapOk(await gw.router.chat("main", rq("1", "p1")));
    unwrapOk(await gw.router.chat("main", rq("2", "p1")));
    unwrapOk(await gw.router.chat("main", rq("3", "p2")));
    const p1 = gw.meter.spentSince("p1", 0);
    expect(p1.tokens).toBe(30);
    expect(p1.usdKnown).toBe(true);
    expect(p1.usd).toBeCloseTo((2 * 15 * 1000) / 1e6, 12);
    expect(gw.meter.spentSince("p2", 0).tokens).toBe(15);
    expect(gw.meter.spentSince("p1", clock.now() + 1).tokens).toBe(0);
  });
});

describe("并发闸", () => {
  it("maxConcurrentPerEndpoint=1 时同端点的不同路由仍串行执行", async () => {
    let active = 0;
    let maxActive = 0;
    const provider: IModelProvider = {
      id: "conc",
      adapter: "openai-chat-completions",
      capabilities: {
        tools: true,
        streaming: false,
        jsonMode: true,
        promptCache: false,
        forcedToolChoice: true,
      },
      chat: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return ok({
          text: "x",
          finishReason: "stop" as const,
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    };
    const { gw } = setup({
      routes: { gatekeeper: route("conc"), "main-brain": route("conc") },
      providers: { conc: provider },
      governance: { maxConcurrentPerEndpoint: 1 },
    });
    const [r1, r2, r3] = await Promise.all([
      gw.router.chat("gatekeeper", rq()),
      gw.router.chat("main-brain", rq()),
      gw.router.chat("gatekeeper", rq()),
    ]);
    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    expect(maxActive).toBe(1);
  });

  it("排队等待与真实请求共享同一超时窗口", async () => {
    vi.useFakeTimers();
    try {
      let releaseFirst!: () => void;
      let markFirstStarted!: () => void;
      let calls = 0;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const governance = createGovernance({
        clock: new ManualClock(),
        rng: seededRng(7),
        logger: noopLogger,
        opts: { maxConcurrentPerEndpoint: 1 },
        sleeper: immediateSleeper,
      });
      const response = ok({
        text: "x",
        finishReason: "stop" as const,
        usage: { inputTokens: 1, outputTokens: 1 },
      });

      const first = governance.execute(
        "shared-timeout",
        async () => {
          calls += 1;
          markFirstStarted();
          await firstBlocked;
          return response;
        },
        { timeoutMs: 1000, retries: 0 },
      );
      await firstStarted;

      const second = governance.execute(
        "shared-timeout",
        async () => {
          calls += 1;
          return response;
        },
        { timeoutMs: 10, retries: 0 },
      );
      await vi.advanceTimersByTimeAsync(11);

      expect(await second).toEqual(err({ kind: "timeout" }));
      expect(calls).toBe(1);
      releaseFirst();
      expect((await first).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("调用方主动取消不累计 Provider 熔断失败", async () => {
    const controller = new AbortController();
    const governance = createGovernance({
      clock: new ManualClock(),
      rng: seededRng(7),
      logger: noopLogger,
      opts: { breakerThreshold: 1 },
      sleeper: immediateSleeper,
    });

    const result = await governance.execute(
      "cancelled-call",
      async () => {
        controller.abort();
        return err({ kind: "timeout" });
      },
      { timeoutMs: 1000, retries: 0, signal: controller.signal },
    );

    expect(result).toEqual(err({ kind: "timeout" }));
    expect(governance.breakerState("cancelled-call")).toBe("closed");
  });
});

describe("FakeProvider 自身契约", () => {
  it("脚本耗尽后循环最后一项", async () => {
    const fp = fake("fp", [
      { kind: "text", text: "first" },
      { kind: "text", text: "loop" },
    ]);
    const req = rq();
    unwrapOk(await fp.chat(req, "m"));
    for (let i = 0; i < 3; i++) {
      const r = unwrapOk(await fp.chat(req, "m"));
      expect(r.text).toBe("loop");
    }
  });

  it("hang 响应 AbortSignal：中断后返回 timeout 错误", async () => {
    const fp = fake("fp", [{ kind: "hang", ms: 5000 }]);
    const ctrl = new AbortController();
    const p = fp.chat(rq(), "m", ctrl.signal);
    ctrl.abort();
    const r = await p;
    expect(r).toEqual(err({ kind: "timeout" }));
  });
});
