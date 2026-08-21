/**
 * 四协议适配器形状测试（8.2/8.4）：注入 mock fetchImpl 记录请求，断言各家 HTTP JSON
 * 结构（system 位置/工具格式/头部密钥字段/usage 归一化），不发真实网络请求。
 * 另覆盖 HTTP 状态归一化为 ModelError（8.8）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ManualClock, immediateSleeper, noopLogger, seededRng, type Result } from "@voxmind/core";
import { loadConfig, type ModelAdapterId } from "@voxmind/config";
import { createModelGateway, type ChatRequest, type ModelGatewayHandle } from "@voxmind/model-gateway";

const KEY_ENV = "VOXMIND_TEST_MG_KEY";

beforeAll(() => {
  process.env[KEY_ENV] = "sk-test-123";
});
afterAll(() => {
  delete process.env[KEY_ENV];
});

function unwrapOk<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

function unwrapErr<T, E>(r: Result<T, E>): E {
  if (r.ok) throw new Error(`expected err, got ok: ${JSON.stringify(r.value)}`);
  return r.error;
}

type J = Record<string, unknown>;
const o = (v: unknown): J => v as J;
const arr = (v: unknown): unknown[] => v as unknown[];

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: J;
}

interface CannedResponse {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}

function mockFetch(canned: CannedResponse): { impl: typeof fetch; captured: Captured[] } {
  const captured: Captured[] = [];
  const impl = (async (input: unknown, init?: { headers?: unknown; body?: unknown }) => {
    const url = String(input);
    captured.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")) as J,
    });
    return new Response(JSON.stringify(canned.json ?? {}), {
      status: canned.status ?? 200,
      headers: { "content-type": "application/json", ...(canned.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { impl, captured };
}

function gatewayFor(
  adapter: ModelAdapterId,
  fetchImpl: typeof fetch,
  model = "model-x",
  endpointCapabilities?: {
    jsonMode?: boolean;
    reasoningEffort?: boolean;
    forcedToolChoice?: boolean;
  },
): ModelGatewayHandle {
  const store = unwrapOk(
    loadConfig({
      env: {},
      overrides: [
        {
          model: {
            endpoints: {
              ep: {
                baseUrl: "https://api.test.local/v1",
                apiKeyEnv: KEY_ENV,
                ...(endpointCapabilities !== undefined
                  ? { capabilities: endpointCapabilities }
                  : {}),
              },
            },
            routes: { main: { adapter, endpointId: "ep", model, retries: 0 } },
          },
        },
      ],
    }),
  );
  return createModelGateway({
    config: store,
    clock: new ManualClock(),
    rng: seededRng(1),
    logger: noopLogger,
    fetchImpl,
    sleeper: immediateSleeper,
  });
}

/** 含 system/多轮/工具往返/工具定义/结构化约束的富请求，覆盖协议翻译各分支。 */
const richReq: ChatRequest = {
  system: "You are VoxMind.",
  messages: [
    { role: "user", content: "dig down" },
    { role: "assistant", content: "ok, digging", toolCalls: [{ id: "call_abc", name: "dig", args: { depth: 3 } }] },
    { role: "tool", callId: "call_abc", name: "dig", content: '{"done":true}' },
    { role: "user", content: "continue" },
  ],
  tools: [
    {
      name: "dig",
      description: "dig a hole",
      parameters: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { depth: { type: "number" } },
        required: ["depth"],
        additionalProperties: false,
      },
    },
  ],
  toolChoice: { name: "dig" },
  responseSchema: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
  maxTokens: 256,
  thinkingLevel: "minimal",
  temperature: 0.2,
  metadata: { agentId: "t", correlationId: "c", playerId: "p" },
};

describe("openai-chat-completions 协议形状", () => {
  it("请求体/头部符合 Chat Completions 协议，响应归一化含 cached_tokens", async () => {
    const { impl, captured } = mockFetch({
      json: {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: "call_9", type: "function", function: { name: "dig", arguments: '{"depth":3}' } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 12 },
        },
      },
    });
    const gw = gatewayFor("openai-chat-completions", impl, "model-x", {
      reasoningEffort: true,
    });
    const out = unwrapOk(await gw.router.chat("main", richReq));

    const c = captured[0];
    expect(c?.url).toBe("https://api.test.local/v1/chat/completions");
    expect(c?.headers["authorization"]).toBe("Bearer sk-test-123");
    const body = c?.body ?? {};
    expect(body["model"]).toBe("model-x");
    const messages = arr(body["messages"]);
    expect(o(messages[0])).toEqual({ role: "system", content: "You are VoxMind." });
    expect(o(messages[1])).toEqual({ role: "user", content: "dig down" });
    const assistant = o(messages[2]);
    expect(assistant["role"]).toBe("assistant");
    const tc = o(arr(assistant["tool_calls"])[0]);
    expect(tc["type"]).toBe("function");
    expect(o(tc["function"])["arguments"]).toBe('{"depth":3}'); // 参数序列化为 JSON 字符串
    const toolMsg = o(messages[3]);
    expect(toolMsg).toEqual({ role: "tool", tool_call_id: "call_abc", content: '{"done":true}' });
    const toolDef = o(arr(body["tools"])[0]);
    expect(toolDef["type"]).toBe("function");
    expect(o(toolDef["function"])["name"]).toBe("dig");
    expect(body["tool_choice"]).toEqual({ type: "function", function: { name: "dig" } });
    expect(o(body["response_format"])["type"]).toBe("json_schema");
    expect(body["max_tokens"]).toBe(256);
    expect(body["reasoning_effort"]).toBe("minimal");

    expect(out.response.toolCalls).toEqual([{ id: "call_9", name: "dig", args: { depth: 3 } }]);
    expect(out.response.finishReason).toBe("tool_use");
    expect(out.response.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 40,
      reasoningTokens: 12,
    });
  });

  it("点号工具名在协议边界无碰撞编码，并还原历史调用、toolChoice 与响应名称", async () => {
    const { impl, captured } = mockFetch({
      json: {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_goal",
                  type: "function",
                  function: { name: "goal_view_1", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    });
    const req: ChatRequest = {
      messages: [
        {
          role: "assistant",
          toolCalls: [{ id: "call_history", name: "skills.describe", args: { name: "goal.view" } }],
        },
        { role: "tool", callId: "call_history", name: "skills.describe", content: "ok" },
        { role: "user", content: "查看目标" },
      ],
      tools: [
        { name: "goal.view", description: "view", parameters: { type: "object" } },
        { name: "goal_view", description: "collision", parameters: { type: "object" } },
        { name: "skills.describe", description: "describe", parameters: { type: "object" } },
      ],
      toolChoice: { name: "goal.view" },
    };

    const out = unwrapOk(await gatewayFor("openai-chat-completions", impl).router.chat("main", req));
    const body = captured[0]?.body ?? {};
    const names = arr(body["tools"]).map((tool) => o(o(tool)["function"])["name"]);
    expect(names).toEqual(["goal_view_1", "goal_view", "skills_describe"]);
    expect(names.every((name) => typeof name === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true);
    expect(body["tool_choice"]).toEqual({
      type: "function",
      function: { name: "goal_view_1" },
    });
    const history = o(arr(body["messages"])[0]);
    expect(o(o(arr(history["tool_calls"])[0])["function"])["name"]).toBe("skills_describe");
    expect(out.response.toolCalls).toEqual([{ id: "call_goal", name: "goal.view", args: {} }]);
  });

  it("未声明 reasoningEffort 能力时不发送思考参数", async () => {
    const { impl, captured } = mockFetch({
      json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
    });
    const gw = gatewayFor("openai-chat-completions", impl);
    unwrapOk(await gw.router.chat("main", richReq));
    expect(captured[0]?.body["reasoning_effort"]).toBeUndefined();
  });

  it("端点关闭 jsonMode 时，结构化输出改走强制 emit 工具", async () => {
    const { impl, captured } = mockFetch({
      json: {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_emit",
                  type: "function",
                  function: { name: "emit", arguments: '{"ok":true}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      },
    });
    const gw = gatewayFor("openai-chat-completions", impl, "model-x", {
      jsonMode: false,
    });
    const out = unwrapOk(
      await gw.router.chatStructured(
        "main",
        { messages: [{ role: "user", content: "返回结果" }] },
        z.object({ ok: z.boolean() }),
      ),
    );
    expect(out.value).toEqual({ ok: true });
    expect(captured[0]?.body["response_format"]).toBeUndefined();
    expect(captured[0]?.body["tool_choice"]).toEqual({
      type: "function",
      function: { name: "emit" },
    });
  });

  it("端点同时不支持 jsonMode 与强制工具时改走 auto emit", async () => {
    const { impl, captured } = mockFetch({
      json: {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_emit_auto",
                  type: "function",
                  function: { name: "emit", arguments: '{"ok":true}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 14, completion_tokens: 5 },
      },
    });
    const gw = gatewayFor("openai-chat-completions", impl, "model-x", {
      jsonMode: false,
      forcedToolChoice: false,
    });

    const out = unwrapOk(
      await gw.router.chatStructured(
        "main",
        { messages: [{ role: "user", content: "返回结果" }] },
        z.object({ ok: z.boolean() }),
      ),
    );

    expect(out.value).toEqual({ ok: true });
    const body = captured[0]?.body ?? {};
    expect(body["response_format"]).toBeUndefined();
    expect(body["tool_choice"]).toBe("auto");
    const tools = arr(body["tools"]);
    expect(tools).toHaveLength(1);
    expect(o(o(tools[0])["function"])["name"]).toBe("emit");
    const messages = arr(body["messages"]);
    expect(o(messages.at(-1))["content"]).toContain("JSON Schema");
  });

  it("清理中转站 Gemini schema 不接受的 propertyNames", async () => {
    const { impl, captured } = mockFetch({
      json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
    });
    const gw = gatewayFor("openai-chat-completions", impl);
    unwrapOk(
      await gw.router.chat("main", {
        messages: [{ role: "user", content: "ok" }],
        tools: [
          {
            name: "lookup",
            description: "lookup",
            parameters: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              type: "object",
              properties: {
                args: {
                  type: "object",
                  propertyNames: { type: "string" },
                  additionalProperties: {},
                },
              },
            },
          },
        ],
        responseSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: false,
        },
      }),
    );
    const body = captured[0]?.body ?? {};
    const parameters = o(o(arr(body["tools"])[0])["function"])["parameters"];
    expect(JSON.stringify(parameters)).not.toContain("propertyNames");
    expect(JSON.stringify(parameters)).not.toContain("$schema");
    const responseSchema = o(o(body["response_format"])["json_schema"])["schema"];
    expect(JSON.stringify(responseSchema)).not.toContain("propertyNames");
  });
});

describe("openai-responses 协议形状", () => {
  it("instructions/input items/store:false，输出 output 数组解析 function_call", async () => {
    const { impl, captured } = mockFetch({
      json: {
        status: "completed",
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
          { type: "function_call", call_id: "call_1", name: "dig", arguments: '{"depth":2}' },
        ],
        usage: { input_tokens: 50, output_tokens: 10, input_tokens_details: { cached_tokens: 5 } },
      },
    });
    const gw = gatewayFor("openai-responses", impl);
    const out = unwrapOk(await gw.router.chat("main", richReq));

    const body = captured[0]?.body ?? {};
    expect(captured[0]?.url).toBe("https://api.test.local/v1/responses");
    expect(captured[0]?.headers["authorization"]).toBe("Bearer sk-test-123");
    expect(body["instructions"]).toBe("You are VoxMind.");
    expect(body["store"]).toBe(false);
    expect(body["previous_response_id"]).toBeUndefined(); // 8.7.1 默认关闭远端会话
    const input = arr(body["input"]);
    expect(o(input[0])).toEqual({ role: "user", content: "dig down" });
    expect(o(input[1])).toEqual({ role: "assistant", content: "ok, digging" });
    expect(o(input[2])).toEqual({
      type: "function_call",
      call_id: "call_abc",
      name: "dig",
      arguments: '{"depth":3}',
    });
    expect(o(input[3])).toEqual({ type: "function_call_output", call_id: "call_abc", output: '{"done":true}' });
    const toolDef = o(arr(body["tools"])[0]);
    expect(toolDef["type"]).toBe("function");
    expect(toolDef["name"]).toBe("dig"); // Responses 的工具是扁平结构
    expect(body["tool_choice"]).toEqual({ type: "function", name: "dig" });
    expect(body["max_output_tokens"]).toBe(256);

    expect(out.response.text).toBe("hi");
    expect(out.response.toolCalls).toEqual([{ id: "call_1", name: "dig", args: { depth: 2 } }]);
    expect(out.response.usage).toEqual({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 5 });
  });
});

describe("anthropic-messages 协议形状", () => {
  it("system 顶级/max_tokens 必填/content blocks/tool_result 合并进 user 消息", async () => {
    const { impl, captured } = mockFetch({
      json: {
        content: [
          { type: "text", text: "ok" },
          { type: "tool_use", id: "tu_1", name: "dig", input: { depth: 3 } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 30, output_tokens: 8, cache_read_input_tokens: 12 },
      },
    });
    const gw = gatewayFor("anthropic-messages", impl);
    const out = unwrapOk(await gw.router.chat("main", richReq));

    const c = captured[0];
    expect(c?.url).toBe("https://api.test.local/v1/messages");
    expect(c?.headers["x-api-key"]).toBe("sk-test-123");
    expect(c?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(c?.headers["authorization"]).toBeUndefined();
    const body = c?.body ?? {};
    expect(body["system"]).toBe("You are VoxMind."); // system 是顶级字段而非消息
    expect(body["max_tokens"]).toBe(256);
    const messages = arr(body["messages"]);
    expect(messages).toHaveLength(3); // user / assistant / user(tool_result+text 合并)
    const assistant = o(messages[1]);
    const aBlocks = arr(assistant["content"]);
    expect(o(aBlocks[0])).toEqual({ type: "text", text: "ok, digging" });
    expect(o(aBlocks[1])).toEqual({ type: "tool_use", id: "call_abc", name: "dig", input: { depth: 3 } });
    const lastUser = o(messages[2]);
    const uBlocks = arr(lastUser["content"]);
    expect(o(uBlocks[0])).toEqual({ type: "tool_result", tool_use_id: "call_abc", content: '{"done":true}' });
    expect(o(uBlocks[1])).toEqual({ type: "text", text: "continue" });
    const toolDefs = arr(body["tools"]).map(o);
    const toolDef = toolDefs.find((tool) => tool["name"] === "dig") ?? {};
    expect(toolDef["name"]).toBe("dig");
    expect(o(toolDef["input_schema"])["type"]).toBe("object"); // input_schema 而非 parameters
    expect(toolDefs.some((tool) => tool["name"] === "emit")).toBe(true);
    expect(body["tool_choice"]).toEqual({ type: "tool", name: "emit" });

    expect(out.response.text).toBe("ok");
    expect(out.response.toolCalls).toEqual([{ id: "tu_1", name: "dig", args: { depth: 3 } }]);
    // 归一化：inputTokens 含缓存读（30+12）
    expect(out.response.usage).toEqual({ inputTokens: 42, outputTokens: 8, cachedInputTokens: 12 });
  });

  it("未指定 maxTokens 时默认给 4096（max_tokens 必填）", async () => {
    const { impl, captured } = mockFetch({
      json: { content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    });
    const gw = gatewayFor("anthropic-messages", impl);
    unwrapOk(await gw.router.chat("main", { messages: [{ role: "user", content: "hi" }] }));
    expect(captured[0]?.body["max_tokens"]).toBe(4096);
  });
});

describe("gemini-generate-content 协议形状", () => {
  it("contents/parts/systemInstruction/functionDeclarations/functionResponse/generationConfig", async () => {
    const { impl, captured } = mockFetch({
      json: {
        candidates: [
          {
            content: { role: "model", parts: [{ functionCall: { name: "dig", args: { depth: 4 } } }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 6, cachedContentTokenCount: 5 },
      },
    });
    const gw = gatewayFor("gemini-generate-content", impl, "gemini-x");
    const out = unwrapOk(await gw.router.chat("main", richReq));

    const c = captured[0];
    expect(c?.url).toBe("https://api.test.local/v1/models/gemini-x:generateContent");
    expect(c?.headers["x-goog-api-key"]).toBe("sk-test-123");
    expect(c?.url).not.toContain("key="); // 密钥不进 URL
    const body = c?.body ?? {};
    expect(o(o(arr(o(body["systemInstruction"])["parts"])[0]))["text"]).toBe("You are VoxMind.");
    const contents = arr(body["contents"]);
    expect(o(contents[0])).toEqual({ role: "user", parts: [{ text: "dig down" }] });
    const model = o(contents[1]);
    expect(model["role"]).toBe("model");
    const mParts = arr(model["parts"]);
    expect(o(mParts[0])).toEqual({ text: "ok, digging" });
    expect(o(mParts[1])).toEqual({ functionCall: { name: "dig", args: { depth: 3 } } });
    const fnResp = o(arr(o(contents[2])["parts"])[0]);
    expect(fnResp).toEqual({ functionResponse: { name: "dig", response: { done: true } } });
    const decls = arr(o(arr(body["tools"])[0])["functionDeclarations"]);
    const decl = o(decls[0]);
    expect(decl["name"]).toBe("dig");
    const declParams = o(decl["parameters"]);
    expect(declParams["$schema"]).toBeUndefined(); // OpenAPI 子集：剔除 JSON Schema 关键字
    expect(declParams["additionalProperties"]).toBeUndefined();
    expect(o(body["toolConfig"])).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["dig"] },
    });
    const genCfg = o(body["generationConfig"]);
    expect(genCfg["maxOutputTokens"]).toBe(256);
    expect(genCfg["temperature"]).toBe(0.2);
    expect(genCfg["responseMimeType"]).toBe("application/json");
    expect(o(genCfg["responseSchema"])["additionalProperties"]).toBeUndefined();

    expect(out.response.toolCalls).toEqual([{ id: "call_0", name: "dig", args: { depth: 4 } }]);
    expect(out.response.finishReason).toBe("tool_use");
    expect(out.response.usage).toEqual({ inputTokens: 25, outputTokens: 6, cachedInputTokens: 5 });
  });
});

describe("HTTP 状态归一化（8.8）", () => {
  const plainReq: ChatRequest = { messages: [{ role: "user", content: "hi" }] };

  it("401 → auth", async () => {
    const { impl } = mockFetch({ status: 401, json: { error: "no" } });
    const e = unwrapErr(await gatewayFor("openai-chat-completions", impl).router.chat("main", plainReq));
    expect(e).toEqual({ kind: "auth" });
  });

  it("400 → bad-request（带详情）", async () => {
    const { impl } = mockFetch({ status: 400, json: { error: { message: "bad schema" } } });
    const e = unwrapErr(await gatewayFor("openai-chat-completions", impl).router.chat("main", plainReq));
    expect(e.kind).toBe("bad-request");
    expect(e.kind === "bad-request" && e.detail).toContain("http 400");
  });

  it("聚合端点用 400 报告模型无 Provider → provider-unavailable，允许 fallback", async () => {
    const { impl } = mockFetch({
      status: 400,
      json: { error: { message: "Model id : vendor/model-x , has no provider supported" } },
    });
    const gw = gatewayFor("openai-chat-completions", impl);
    const e = unwrapErr(await gw.router.chat("main", { messages: [{ role: "user", content: "hi" }] }));
    expect(e).toEqual({ kind: "provider-unavailable" });
  });

  it("429 → rate-limited，读 Retry-After 头（秒 → ms）", async () => {
    const { impl } = mockFetch({ status: 429, json: {}, headers: { "retry-after": "2" } });
    const e = unwrapErr(await gatewayFor("openai-chat-completions", impl).router.chat("main", plainReq));
    expect(e).toEqual({ kind: "rate-limited", retryAfterMs: 2000 });
  });

  it("5xx → server（含 status）", async () => {
    const { impl } = mockFetch({ status: 503, json: {} });
    const e = unwrapErr(await gatewayFor("openai-chat-completions", impl).router.chat("main", plainReq));
    expect(e).toEqual({ kind: "server", status: 503 });
  });

  it("fetch 抛异常 → network（带详情）", async () => {
    const impl = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const e = unwrapErr(await gatewayFor("openai-chat-completions", impl).router.chat("main", plainReq));
    expect(e).toEqual({ kind: "network", detail: "fetch failed" });
  });
});
