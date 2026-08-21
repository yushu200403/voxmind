/**
 * createProxyRouter 单元测试：假链路 + ManualClock，全确定性。
 * 覆盖：chat 往返信封形状 / 超时（到期列表+tick）/ 错误透传与未知错误归一 /
 * 非法与孤儿响应容错 / chatStructured 校验环（responseSchema→控制面能力适配、
 * 先坏后好、重试耗尽）/ resolve-updateRoutes 的控制面语义。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ManualClock, noopLogger } from "@voxmind/core";
import type { RouteEntry } from "@voxmind/config";
import {
  parseModelProxyCancel,
  parseModelProxyRequest,
  type Envelope,
  type ModelProxyRequest,
} from "@voxmind/protocol";
import type { ChatRequest, RouteKey } from "@voxmind/model-gateway";
import {
  calculateProxyRequestBudgetMs,
  createProxyRouter,
  MAX_PROXY_REQUEST_BUDGET_MS,
  type IpcProxyRouter,
} from "../src/proxy-router";

const BASE_TIMEOUT_MS = 60_000;
const MARGIN_MS = 15_000;

interface ProxyRig {
  router: IpcProxyRouter;
  clock: ManualClock;
  sent: Envelope[];
  reqOf: (i: number) => ModelProxyRequest;
  /** 每次 send 的同步应答钩子（模拟控制面 Gateway）。 */
  setResponder: (fn: ((env: Envelope, req: ModelProxyRequest) => void) | null) => void;
  okPayload: (forId: string, response: Record<string, unknown>) => Record<string, unknown>;
}

function makeRig(
  requestBudgetMs: (key: RouteKey) => number = () => BASE_TIMEOUT_MS,
  resolveRoute: (key: RouteKey) => RouteEntry | null = () => null,
): ProxyRig {
  const clock = new ManualClock(1_000_000);
  let n = 0;
  const idGen = (): string => `px-${++n}`;
  const sent: Envelope[] = [];
  let responder: ((env: Envelope, req: ModelProxyRequest) => void) | null = null;

  const router = createProxyRouter({
    send: (env) => {
      sent.push(env);
      if (responder !== null) {
        const pr = parseModelProxyRequest(env.payload);
        if (pr.ok) responder(env, pr.value);
      }
    },
    playerId: "p1",
    clock,
    idGen,
    logger: noopLogger,
    resolveRoute,
    requestBudgetMs,
  });

  return {
    router,
    clock,
    sent,
    reqOf: (i) => {
      const env = sent[i];
      if (env === undefined) throw new Error(`no sent envelope #${i}`);
      const pr = parseModelProxyRequest(env.payload);
      if (!pr.ok) throw new Error(`envelope #${i} is not a model proxy request`);
      return pr.value;
    },
    setResponder: (fn) => {
      responder = fn;
    },
    okPayload: (forId, response) => ({
      op: "model.chat.result",
      forId,
      ok: true,
      outcome: {
        response,
        used: { adapter: "openai-chat-completions", endpointId: "gw", model: "m-test" },
      },
    }),
  };
}

const rq = (content = "hi"): ChatRequest => ({
  messages: [{ role: "user", content }],
  metadata: { agentId: "main-brain", correlationId: "corr-1", playerId: "p1" },
});

describe("proxy-router · chat 往返", () => {
  it("请求包成 Envelope{kind:'request', ModelProxyRequest}，应答按 forId 回填", async () => {
    const rig = makeRig();
    const p = rig.router.chat("main-brain", rq("你好"));

    expect(rig.sent).toHaveLength(1);
    const env = rig.sent[0] as Envelope;
    expect(env.kind).toBe("request");
    expect(env.correlationId).toBe("corr-1");
    const req = rig.reqOf(0);
    expect(req.op).toBe("model.chat");
    expect(req.routeKey).toBe("main-brain");
    expect(req.playerId).toBe("p1");
    expect((req.chatReq as { messages: Array<{ content: string }> }).messages[0]?.content).toBe("你好");

    rig.router.handleResponse(
      rig.okPayload(env.id, { text: "回答", finishReason: "stop", usage: { inputTokens: 3, outputTokens: 2 } }),
    );
    const r = await p;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.response.text).toBe("回答");
      expect(r.value.used.endpointId).toBe("gw");
    }
    expect(rig.router.pendingCount()).toBe(0);
  });

  it("超时：无应答 → clock 越过 timeoutMs+15s 裕量后 tick() 判 err timeout", async () => {
    const rig = makeRig();
    const p = rig.router.chat("main-brain", rq());
    expect(rig.router.pendingCount()).toBe(1);

    rig.clock.advance(BASE_TIMEOUT_MS + MARGIN_MS - 1);
    rig.router.tick();
    expect(rig.router.pendingCount()).toBe(1); // 未到期

    rig.clock.advance(2);
    rig.router.tick();
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("timeout");
    expect(rig.router.pendingCount()).toBe(0);
  });

  it("不同 routeKey 按各自请求预算到期，不被默认超时提前取消", async () => {
    const rig = makeRig((key) => (key === "main-brain" ? 120_000 : 30_000));
    const main = rig.router.chat("main-brain", rq());
    const gatekeeper = rig.router.chat("gatekeeper", rq());

    rig.clock.advance(30_000 + MARGIN_MS + 1);
    rig.router.tick();
    const gatekeeperResult = await gatekeeper;
    expect(!gatekeeperResult.ok && gatekeeperResult.error.kind === "timeout").toBe(true);
    expect(rig.router.pendingCount()).toBe(1);

    rig.clock.advance(90_000);
    rig.router.tick();
    const mainResult = await main;
    expect(!mainResult.ok && mainResult.error.kind === "timeout").toBe(true);
    expect(rig.router.pendingCount()).toBe(0);
  });

  it("调用前已取消时不发送请求", async () => {
    const rig = makeRig();
    const controller = new AbortController();
    controller.abort();

    const r = await rig.router.chat("main-brain", rq(), { signal: controller.signal });

    expect(!r.ok && r.error.kind === "timeout").toBe(true);
    expect(rig.sent).toHaveLength(0);
    expect(rig.router.pendingCount()).toBe(0);
  });

  it("在途取消立即结束本地等待并通知控制面", async () => {
    const rig = makeRig();
    const controller = new AbortController();
    const p = rig.router.chat("main-brain", rq(), { signal: controller.signal });
    const requestEnv = rig.sent[0] as Envelope;

    controller.abort();
    const r = await p;

    expect(!r.ok && r.error.kind === "timeout").toBe(true);
    expect(rig.router.pendingCount()).toBe(0);
    expect(rig.sent).toHaveLength(2);
    const cancelEnv = rig.sent[1] as Envelope;
    expect(cancelEnv.kind).toBe("request");
    expect(cancelEnv.correlationId).toBe("corr-1");
    const cancel = parseModelProxyCancel(cancelEnv.payload);
    expect(cancel.ok && cancel.value.forId === requestEnv.id).toBe(true);
  });

  it("ok=false：已知 ModelError kind 原样透传，未知形状归一为 provider-unavailable", async () => {
    const rig = makeRig();
    const p1 = rig.router.chat("main-brain", rq());
    const env1 = rig.sent[0] as Envelope;
    rig.router.handleResponse({
      op: "model.chat.result",
      forId: env1.id,
      ok: false,
      error: { kind: "rate-limited", retryAfterMs: 500 },
    });
    const r1 = await p1;
    expect(!r1.ok && r1.error.kind === "rate-limited" && r1.error.retryAfterMs === 500).toBe(true);

    const p2 = rig.router.chat("main-brain", rq());
    const env2 = rig.sent[1] as Envelope;
    rig.router.handleResponse({
      op: "model.chat.result",
      forId: env2.id,
      ok: false,
      error: { what: "garbage" },
    });
    const r2 = await p2;
    expect(!r2.ok && r2.error.kind === "provider-unavailable").toBe(true);
  });

  it("非法响应 payload 与孤儿 forId 丢弃，不影响在途请求", async () => {
    const rig = makeRig();
    const p = rig.router.chat("main-brain", rq());
    const env = rig.sent[0] as Envelope;

    rig.router.handleResponse("garbage"); // 非法 payload
    rig.router.handleResponse(rig.okPayload("no-such-id", { text: "孤儿", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }));
    expect(rig.router.pendingCount()).toBe(1); // 在途请求不受影响

    rig.router.handleResponse(
      rig.okPayload(env.id, { text: "正身", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }),
    );
    const r = await p;
    expect(r.ok && r.value.response.text === "正身").toBe(true);
  });

  it("畸形 ChatOutcome（缺 response）→ err bad-request，不抛异常", async () => {
    const rig = makeRig();
    const p = rig.router.chat("main-brain", rq());
    const env = rig.sent[0] as Envelope;
    rig.router.handleResponse({ op: "model.chat.result", forId: env.id, ok: true, outcome: { nothing: true } });
    const r = await p;
    expect(!r.ok && r.error.kind === "bad-request").toBe(true);
  });
});

describe("proxy-router · chatStructured 校验环", () => {
  const Schema = z.object({ answer: z.string() });

  it("先坏 JSON 后好：每轮保留 responseSchema 交由控制面按 Provider 适配", async () => {
    const rig = makeRig();
    let attempt = 0;
    rig.setResponder((env) => {
      attempt += 1;
      if (attempt === 2) {
        rig.router.handleResponse(
          rig.okPayload(env.id, {
            text: '{"answer":"42"}',
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        );
      } else {
        rig.router.handleResponse(
          rig.okPayload(env.id, { text: "这不是 JSON", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }),
        );
      }
    });

    const r = await rig.router.chatStructured("gatekeeper", rq(), Schema);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.value.answer).toBe("42");

    // 每轮都保留 responseSchema；控制面可按主路由/fallback 的真实能力分别适配。
    expect(rig.sent).toHaveLength(2);
    const first = rig.reqOf(0).chatReq as { responseSchema?: unknown; toolChoice?: unknown };
    expect(first.responseSchema).toBeDefined();
    expect(first.toolChoice).toBeUndefined();
    const second = rig.reqOf(1).chatReq as { responseSchema?: unknown; toolChoice?: unknown };
    expect(second.responseSchema).toBeDefined();
    expect(second.toolChoice).toBeUndefined();
  });

  it("非法 emit 参数重试时补齐 tool 结果消息", async () => {
    const rig = makeRig();
    let attempt = 0;
    rig.setResponder((env) => {
      attempt += 1;
      rig.router.handleResponse(
        attempt === 1
          ? rig.okPayload(env.id, {
              toolCalls: [{ id: "c1", name: "emit", args: { answer: 123 } }],
              finishReason: "tool_use",
              usage: { inputTokens: 1, outputTokens: 1 },
            })
          : rig.okPayload(env.id, {
              text: '{"answer":"ok"}',
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1 },
            }),
      );
    });

    const r = await rig.router.chatStructured("gatekeeper", rq(), Schema);

    expect(r.ok && r.value.value.answer).toBe("ok");
    const retry = rig.reqOf(1).chatReq as { messages: Array<{ role: string }> };
    expect(retry.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
  });

  it("非 emit 工具调用不能冒充结构化结果", async () => {
    const rig = makeRig();
    let attempt = 0;
    rig.setResponder((env) => {
      attempt += 1;
      rig.router.handleResponse(
        attempt === 1
          ? rig.okPayload(env.id, {
              toolCalls: [{ id: "c1", name: "skills.describe", args: { answer: "错误候选" } }],
              finishReason: "tool_use",
              usage: { inputTokens: 1, outputTokens: 1 },
            })
          : rig.okPayload(env.id, {
              text: '{"answer":"正确候选"}',
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1 },
            }),
      );
    });

    const r = await rig.router.chatStructured("main-brain", rq(), Schema);

    expect(r.ok && r.value.value.answer).toBe("正确候选");
    expect(rig.sent).toHaveLength(2);
  });

  it("zod 校验失败带错误文本重试，耗尽（1+2 次）→ structured-invalid", async () => {
    const rig = makeRig();
    rig.setResponder((env) => {
      rig.router.handleResponse(
        rig.okPayload(env.id, { text: "{\"answer\": 123}", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }),
      );
    });
    const r = await rig.router.chatStructured("gatekeeper", rq(), Schema);
    expect(!r.ok && r.error.kind === "structured-invalid" && r.error.attempts === 3).toBe(true);
    expect(rig.sent).toHaveLength(3);
    // 重试消息带校验错误回灌
    const retryReq = rig.reqOf(1).chatReq as { messages: Array<{ role: string; content?: string }> };
    const lastMsg = retryReq.messages[retryReq.messages.length - 1];
    expect(lastMsg?.role).toBe("user");
    expect(lastMsg?.content).toContain("schema");
  });

  it("传输层错误原样上抛（不消耗校验重试）", async () => {
    const rig = makeRig();
    rig.setResponder((env) => {
      rig.router.handleResponse({ op: "model.chat.result", forId: env.id, ok: false, error: { kind: "auth" } });
    });
    const r = await rig.router.chatStructured("gatekeeper", rq(), Schema);
    expect(!r.ok && r.error.kind === "auth").toBe(true);
    expect(rig.sent).toHaveLength(1);
  });
});

describe("proxy-router · 请求预算", () => {
  it("计入 retries 的最坏退避与所有 fallback 候选", () => {
    const budget = calculateProxyRequestBudgetMs(
      { timeoutMs: 1_000, retries: 2 },
      {
        fallbacks: [
          { adapter: "openai-chat-completions", endpointId: "fb1", model: "m1" },
          { adapter: "openai-chat-completions", endpointId: "fb2", model: "m2" },
        ],
      },
    );

    // 每候选：3 × 1000ms 调用 + 240ms/480ms 两段最大抖动退避；共 3 个候选。
    expect(budget).toBe(11_160);
  });

  it("路由覆盖默认超时/重试，并对异常大配置封顶", () => {
    expect(
      calculateProxyRequestBudgetMs(
        { timeoutMs: 1_000, retries: 2 },
        {
          timeoutMs: 2_000,
          retries: 1,
          fallbacks: [{ adapter: "openai-chat-completions", endpointId: "fb", model: "m" }],
        },
      ),
    ).toBe(8_480);

    expect(
      calculateProxyRequestBudgetMs(
        { timeoutMs: Number.MAX_VALUE, retries: Number.MAX_SAFE_INTEGER },
        undefined,
      ),
    ).toBe(MAX_PROXY_REQUEST_BUDGET_MS);
  });
});

describe("proxy-router · 控制面语义", () => {
  it("resolve() 读取非密钥路由视图、updateRoutes() no-op（执行权威仍在控制面）", () => {
    const route: RouteEntry = {
      adapter: "openai-chat-completions",
      endpointId: "gateway",
      model: "test-model",
    };
    const rig = makeRig(undefined, (key) => (key === "research" ? route : null));
    expect(rig.router.resolve("research")).toEqual(route);
    expect(rig.router.resolve("main-brain")).toBeNull();
    expect(() => rig.router.updateRoutes({})).not.toThrow();
  });
});
