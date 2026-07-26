/**
 * F-09 四类模型协议：VOXMIND_E2E_LLM=1 才对真实端点发请求，否则 SKIP。
 * 读 config/local.json 的 model.routes，对每个去重后的 (adapter, endpointId, model)
 * 组合跑：纯文本 / 单工具调用（echo）/ 多轮（回灌 tool 结果续问）/ 结构化输出。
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

const ECHO_TOOL: ToolDef = {
  name: "echo",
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
    const combos = new Map<string, { routeKey: string; adapter: string; endpointId: string; model: string }>();
    for (const [routeKey, route] of routeEntries) {
      const comboKey = `${route.adapter}|${route.endpointId}|${route.model}`;
      if (!combos.has(comboKey)) {
        combos.set(comboKey, {
          routeKey,
          adapter: route.adapter,
          endpointId: route.endpointId,
          model: route.model,
        });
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

      // 1) 纯文本
      const textOutcome = await call("text", {
        messages: [{ role: "user", content: "Reply with exactly the single word: PONG" }],
        maxTokens: 16,
      });
      if (textOutcome !== undefined) {
        const text = textOutcome.response.text ?? "";
        const hit = text.toUpperCase().includes("PONG");
        amend("text", hit, hit ? `回复含 PONG（${text.trim().slice(0, 40)}）` : `未含 PONG：${text.slice(0, 80)}`);
      }

      // 2) 单工具调用（echo）
      const toolReq: ChatRequest = {
        messages: [{ role: "user", content: "Call the echo tool with text set to 'ping'." }],
        tools: [ECHO_TOOL],
        toolChoice: { name: "echo" },
        maxTokens: 128,
      };
      const toolOutcome = await call("tool-call", toolReq);
      let echoCall: { id: string; name: string; args: unknown } | undefined;
      if (toolOutcome !== undefined) {
        echoCall = toolOutcome.response.toolCalls?.find((c) => c.name === "echo");
        amend(
          "tool-call",
          echoCall !== undefined,
          echoCall !== undefined
            ? `模型调用 echo，args=${JSON.stringify(echoCall.args).slice(0, 80)}`
            : `未产生 echo 工具调用（finishReason=${toolOutcome.response.finishReason}）`,
        );
      }

      // 3) 多轮：把 tool 结果回灌续问
      if (echoCall !== undefined && toolOutcome !== undefined) {
        const followMessages: Msg[] = [
          ...toolReq.messages,
          {
            role: "assistant",
            ...(toolOutcome.response.text !== undefined ? { content: toolOutcome.response.text } : {}),
            toolCalls: toolOutcome.response.toolCalls ?? [],
          },
          { role: "tool", callId: echoCall.id, name: "echo", content: "ping" },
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
        tests.push({ name: "multi-turn", ok: false, detail: "前置 tool-call 未成功，无法构造多轮" });
      }

      // 4) 结构化输出（简单 schema，手动校验避免额外依赖）
      const structuredOutcome = await call("structured", {
        messages: [
          {
            role: "user",
            content: 'Return only a JSON object of shape {"answer": string} with answer set to "ok".',
          },
        ],
        responseSchema: ANSWER_SCHEMA,
        maxTokens: 64,
      });
      if (structuredOutcome !== undefined) {
        const parsed = parseJsonLoose(structuredOutcome.response.text ?? "");
        const valid =
          typeof parsed === "object" &&
          parsed !== null &&
          typeof (parsed as { answer?: unknown }).answer === "string";
        amend(
          "structured",
          valid,
          valid
            ? `合法 JSON：${JSON.stringify(parsed).slice(0, 60)}`
            : `输出不符合 schema：${(structuredOutcome.response.text ?? "").slice(0, 80)}`,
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
