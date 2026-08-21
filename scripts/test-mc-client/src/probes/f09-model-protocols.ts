/**
 * F-09 四类模型协议：VOXMIND_E2E_LLM=1 才对真实端点发请求，否则 SKIP。
 * 读 config/local.json 的 model.routes，对每个去重后的 (adapter, endpointId, model)
 * 组合跑：纯文本 / 单点号工具调用（voxmind.echo）/ 多轮（回灌 tool 结果续问）/ 结构化输出。
 * 429 与超时无法对真实端点可靠注入 → 记 not-testable-live，并引用 model-gateway
 * FakeProvider 契约测试的离线覆盖。密钥只经环境变量；证据只含 baseUrl 与模型名。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import path from "node:path";
import { noopLogger, systemClock, systemRng, withTimeout } from "@voxmind/core";
import { loadConfig } from "@voxmind/config";
import { createModelGateway } from "@voxmind/model-gateway";
import type { ChatOutcome, ChatRequest, Msg, ToolDef } from "@voxmind/model-gateway";
import type { ProbeDef } from "../probe";

const CALL_TIMEOUT_MS = 90_000;

const ECHO_TOOL_NAME = "voxmind.echo";
const ECHO_TOOL: ToolDef = {
  name: ECHO_TOOL_NAME,
  description: "Echo back the provided text verbatim.",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "text to echo" } },
    required: ["text"],
  },
};

const ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
};

interface SubTest {
  name: string;
  ok: boolean;
  latencyMs?: number;
  detail?: string;
}

function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.search(/[[{]/);
    const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function structuredCandidate(
  outcome: ChatOutcome,
): { value: unknown; path: "emit-tool" | "text-json" } | undefined {
  const emit = outcome.response.toolCalls?.find((call) => call.name === "emit");
  if (emit !== undefined) {
    return {
      value: typeof emit.args === "string" ? parseJsonLoose(emit.args) : emit.args,
      path: "emit-tool",
    };
  }
  const text = outcome.response.text;
  if (text === undefined) return undefined;
  return { value: parseJsonLoose(text), path: "text-json" };
}

export const probeF09: ProbeDef = {
  id: "F-09",
  title: "四类模型协议真实端点探测",
  requiresServer: false,
  async run(ctx) {
    if (!ctx.env.e2eLlm) {
      return {
        status: "SKIP",
        evidence: {
          reason: "VOXMIND_E2E_LLM≠1（真实模型端点调用需显式开启，避免离线环境误产生计费）",
          offlineCoverage:
            "文本/工具/多轮/结构化/429/超时/非法结构化的协议层行为已由 packages/model-gateway 的 FakeProvider 契约测试离线覆盖",
        },
      };
    }

    const configFile = path.join(ctx.repoRoot, "config", "local.json");
    const loaded = loadConfig({ globalFile: configFile });
    if (!loaded.ok) {
      return {
        status: "FAIL",
        evidence: { error: `loadConfig 失败：${loaded.error.code}: ${loaded.error.message}` },
      };
    }
    const store = loaded.value;
    const cfg = store.current();
    const routeEntries = Object.entries(cfg.model.routes);
    if (routeEntries.length === 0) {
      return {
        status: "SKIP",
        evidence: { reason: `config/local.json 未配置任何 model.routes（${configFile}）` },
      };
    }

    const gateway = createModelGateway({
      config: store,
      clock: systemClock,
      rng: systemRng(),
      logger: noopLogger,
    });

    // 按 (adapter, endpointId, model) 去重（多个路由键同指一个模型只测一次）
    const combos = new Map<
      string,
      { routeKey: string; routeKeys: string[]; adapter: string; endpointId: string; model: string }
    >();
    for (const [routeKey, route] of routeEntries) {
      const comboKey = `${route.adapter}|${route.endpointId}|${route.model}`;
      const existing = combos.get(comboKey);
      if (existing === undefined) {
        combos.set(comboKey, {
          routeKey,
          routeKeys: [routeKey],
          adapter: route.adapter,
          endpointId: route.endpointId,
          model: route.model,
        });
      } else {
        existing.routeKeys.push(routeKey);
      }
    }

    const perCombo: Array<Record<string, unknown>> = [];
    let anyFail = false;
    let anyRan = false;

    for (const combo of combos.values()) {
      const endpoint = cfg.model.endpoints[combo.endpointId];
      const baseUrl = endpoint?.baseUrl ?? "(endpoint 未配置)";
      const keyEnv = endpoint?.apiKeyEnv;
      if (endpoint === undefined) {
        perCombo.push({ ...combo, baseUrl, tests: [], skipped: "endpoint 未在 model.endpoints 配置" });
        anyFail = true;
        continue;
      }
      if (keyEnv !== undefined && (process.env[keyEnv] === undefined || process.env[keyEnv] === "")) {
        perCombo.push({
          ...combo,
          baseUrl,
          tests: [],
          skipped: `密钥环境变量 ${keyEnv} 未设置（值绝不打印）`,
        });
        continue;
      }
      anyRan = true;
      ctx.log(`  F-09: ${combo.adapter} @ ${baseUrl} model=${combo.model}`);

      const tests: SubTest[] = [];
      const call = async (name: string, req: ChatRequest): Promise<ChatOutcome | undefined> => {
        const t0 = performance.now();
        try {
          const r = await withTimeout(
            (signal) => gateway.router.chat(combo.routeKey, req, { signal }),
            CALL_TIMEOUT_MS,
            name,
          );
          const latencyMs = Math.round(performance.now() - t0);
          if (!r.ok) {
            tests.push({ name, ok: false, latencyMs, detail: `模型错误：${r.error.kind}` });
            return undefined;
          }
          tests.push({ name, ok: true, latencyMs });
          return r.value;
        } catch (e) {
          tests.push({
            name,
            ok: false,
            latencyMs: Math.round(performance.now() - t0),
            detail: e instanceof Error ? e.message : String(e),
          });
          return undefined;
        }
      };
      const amend = (name: string, ok: boolean, detail: string): void => {
        const t = tests.find((x) => x.name === name);
        if (t !== undefined) {
          t.ok = ok;
          t.detail = detail;
        }
      };

      // 1) 纯文本（推理模型会先消耗思考 token，预算需宽裕；空回复+length 时加倍重试一次）
      let textOutcome = await call("text", {
        messages: [{ role: "user", content: "Reply with exactly the single word: PONG" }],
        maxTokens: 512,
      });
      if (
        textOutcome !== undefined &&
        (textOutcome.response.text ?? "").trim() === "" &&
        textOutcome.response.finishReason === "length"
      ) {
        tests.pop(); // 丢弃首次记录，用加倍预算重试（真机校准：思考型模型现象）
        textOutcome = await call("text", {
          messages: [{ role: "user", content: "Reply with exactly the single word: PONG" }],
          maxTokens: 2048,
        });
      }
      if (textOutcome !== undefined) {
        const text = textOutcome.response.text ?? "";
        const hit = text.toUpperCase().includes("PONG");
        amend("text", hit, hit ? `回复含 PONG（${text.trim().slice(0, 40)}）` : `未含 PONG：${text.slice(0, 80)}`);
      }

      // 2) 单工具调用（echo）。部分思考型兼容端点不支持强制 tool_choice，
      // 生产路径一律使用 auto；探针沿用相同口径并通过明确提示请求工具调用。
      // 协议往返正常但模型不产出工具调用 = 能力事实。承载 main-brain 时必须 FAIL；
      // 仅用于不要求工具调用的路由时保留为能力警告。
      const toolReq: ChatRequest = {
        messages: [
          {
            role: "user",
            content: `You MUST call the ${ECHO_TOOL_NAME} tool with text set to 'ping'. Do not answer in plain text.`,
          },
        ],
        tools: [ECHO_TOOL],
        toolChoice: "auto",
        maxTokens: 512,
      };
      const toolOutcome = await call("tool-call", toolReq);
      let echoCall: { id: string; name: string; args: unknown } | undefined;
      let echoArgsValid = false;
      if (toolOutcome !== undefined) {
        echoCall = toolOutcome.response.toolCalls?.find((c) => c.name === ECHO_TOOL_NAME);
        const toolsRequired = combo.routeKeys.includes("main-brain");
        echoArgsValid =
          typeof echoCall?.args === "object" &&
          echoCall.args !== null &&
          "text" in echoCall.args &&
          echoCall.args.text === "ping";
        const echoArgsPreview = (JSON.stringify(echoCall?.args) ?? String(echoCall?.args)).slice(0, 80);
        amend(
          "tool-call",
          echoArgsValid || !toolsRequired,
          echoArgsValid
            ? `模型调用 ${ECHO_TOOL_NAME}，args=${echoArgsPreview}`
            : echoCall !== undefined
              ? toolsRequired
                ? `capability-invalid：模型调用 ${ECHO_TOOL_NAME} 但参数不是 {"text":"ping"}，当前组合承载 main-brain，路由不兼容；args=${echoArgsPreview}`
                : `capability-warning：模型调用 ${ECHO_TOOL_NAME} 但参数不是 {"text":"ping"}；args=${echoArgsPreview}`
            : toolsRequired
              ? `capability-missing：协议往返正常但模型未产生工具调用（finishReason=${toolOutcome.response.finishReason}）；当前组合承载 main-brain，路由不兼容`
              : `capability-warning：协议往返正常但模型未产生工具调用（finishReason=${toolOutcome.response.finishReason}）；当前组合未承载 main-brain`,
        );
      }

      // 3) 多轮：把 tool 结果回灌续问
      if (echoCall !== undefined && echoArgsValid && toolOutcome !== undefined) {
        const followMessages: Msg[] = [
          ...toolReq.messages,
          {
            role: "assistant",
            ...(toolOutcome.response.text !== undefined ? { content: toolOutcome.response.text } : {}),
            toolCalls: toolOutcome.response.toolCalls ?? [],
          },
          { role: "tool", callId: echoCall.id, name: ECHO_TOOL_NAME, content: "ping" },
          { role: "user", content: "What did the echo tool return? Answer in one word." },
        ];
        const multiOutcome = await call("multi-turn", {
          messages: followMessages,
          tools: [ECHO_TOOL],
          maxTokens: 32,
        });
        if (multiOutcome !== undefined) {
          const text = (multiOutcome.response.text ?? "").trim();
          amend("multi-turn", text.length > 0, text.length > 0 ? `续答：${text.slice(0, 60)}` : "多轮续问无文本回复");
        }
      } else {
        // 无工具调用能力时退化为纯文本多轮（协议层的多轮消息映射仍需验证）
        const plainMulti = await call("multi-turn", {
          messages: [
            { role: "user", content: "Remember the word 'apple'." },
            { role: "assistant", content: "OK, I will remember the word 'apple'." },
            { role: "user", content: "What word did I ask you to remember? Answer in one word." },
          ],
          maxTokens: 256,
        });
        if (plainMulti !== undefined) {
          const text = (plainMulti.response.text ?? "").trim();
          const hit = text.toLowerCase().includes("apple");
          amend(
            "multi-turn",
            hit,
            hit ? `纯文本多轮续答正确（${text.slice(0, 40)}）` : `多轮续答未含预期词：${text.slice(0, 60)}`,
          );
        }
      }

      // 4) 结构化输出（简单 schema，手动校验避免额外依赖）
      // 真机校准：思考型模型的思考 token 会占预算，64 会偶发空输出——预算放宽 + 空输出重试一次
      const structuredReq: ChatRequest = {
        messages: [
          {
            role: "user",
            content: 'Return only a JSON object of shape {"answer": string} with answer set to "ok".',
          },
        ],
        responseSchema: ANSWER_SCHEMA,
        maxTokens: 1024,
      };
      let structuredOutcome = await call("structured", structuredReq);
      let candidate = structuredOutcome !== undefined ? structuredCandidate(structuredOutcome) : undefined;
      if (structuredOutcome !== undefined && candidate?.value === undefined) {
        tests.pop();
        structuredOutcome = await call("structured", { ...structuredReq, maxTokens: 4096 });
        candidate = structuredOutcome !== undefined ? structuredCandidate(structuredOutcome) : undefined;
      }
      if (structuredOutcome !== undefined) {
        const parsed = candidate?.value;
        const valid =
          typeof parsed === "object" &&
          parsed !== null &&
          typeof (parsed as { answer?: unknown }).answer === "string";
        amend(
          "structured",
          valid,
          valid
            ? `合法 JSON（${candidate?.path ?? "unknown"}）：${JSON.stringify(parsed).slice(0, 60)}`
            : `输出不符合 schema：${(JSON.stringify(parsed) ?? String(parsed)).slice(0, 80)}`,
        );
      }

      // 5) 注入类（真实端点无法可靠制造）
      tests.push(
        {
          name: "rate-limit-429",
          ok: true,
          detail: "not-testable-live：429 归一化/退避由 model-gateway FakeProvider 契约测试离线覆盖",
        },
        {
          name: "timeout-injection",
          ok: true,
          detail: "not-testable-live：超时归一化由 model-gateway FakeProvider 契约测试离线覆盖",
        },
      );

      if (tests.some((t) => !t.ok)) anyFail = true;
      perCombo.push({ ...combo, baseUrl, tests });
    }

    const status = anyFail ? ("FAIL" as const) : anyRan ? ("PASS" as const) : ("SKIP" as const);
    return {
      status,
      evidence: {
        configFile,
        combosTested: perCombo.length,
        perCombo,
        ...(anyRan ? {} : { reason: "所有组合因密钥环境变量未设置而跳过" }),
      },
    };
  },
};
