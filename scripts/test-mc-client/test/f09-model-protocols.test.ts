/** F-09 真实分支的离线契约测试：假配置 + 可编排假网关，不访问网络。 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  createModelGateway: vi.fn(),
  chat: vi.fn(),
}));

vi.mock("@voxmind/config", () => ({ loadConfig: mocks.loadConfig }));
vi.mock("@voxmind/model-gateway", () => ({ createModelGateway: mocks.createModelGateway }));

import type { ChatOutcome } from "@voxmind/model-gateway";
import { probeF09 } from "../src/probes/f09-model-protocols";
import { offlineCtx } from "./helpers";

const response = (partial: Partial<ChatOutcome["response"]>): ChatOutcome => ({
  response: {
    finishReason: "stop",
    usage: { inputTokens: 1, outputTokens: 1 },
    ...partial,
  },
  used: { adapter: "openai-chat-completions", endpointId: "ep", model: "m" },
});

function arrangeProbe(
  routeKeys: string[],
  toolCallAvailable: boolean,
  toolArgs: unknown = { text: "ping" },
): void {
  const routes = Object.fromEntries(
    routeKeys.map((routeKey) => [
      routeKey,
      { adapter: "openai-chat-completions", endpointId: "ep", model: "m" },
    ]),
  );
  mocks.loadConfig.mockReturnValue({
    ok: true,
    value: {
      current: () => ({
        model: {
          routes,
          endpoints: { ep: { baseUrl: "https://example.invalid/v1" } },
        },
      }),
    },
  });
  mocks.createModelGateway.mockReturnValue({ router: { chat: mocks.chat } });

  mocks.chat.mockResolvedValueOnce({ ok: true, value: response({ text: "PONG" }) });
  mocks.chat.mockResolvedValueOnce({
    ok: true,
    value: toolCallAvailable
      ? response({
          finishReason: "tool_use",
          toolCalls: [{ id: "echo-1", name: "voxmind.echo", args: toolArgs }],
        })
      : response({ text: "未调用工具" }),
  });
  mocks.chat.mockResolvedValueOnce({
    ok: true,
    value: response({ text: toolCallAvailable ? "ping" : "apple" }),
  });
  mocks.chat.mockResolvedValueOnce({
    ok: true,
    value: response({
      finishReason: "tool_use",
      toolCalls: [{ id: "emit-1", name: "emit", args: { answer: "ok" } }],
    }),
  });
}

async function runArrangedProbe() {
  const base = offlineCtx();
  return probeF09.run({ ...base, env: { ...base.env, e2eLlm: true } });
}

function firstCombo(result: Awaited<ReturnType<typeof probeF09.run>>) {
  const combos = result.evidence["perCombo"] as Array<{
    routeKeys: string[];
    tests: Array<{ name: string; ok: boolean; detail?: string }>;
  }>;
  const combo = combos[0];
  if (combo === undefined) throw new Error("F-09 未返回模型组合证据");
  return combo;
}

beforeEach(() => {
  mocks.loadConfig.mockReset();
  mocks.createModelGateway.mockReset();
  mocks.chat.mockReset();
});

describe("F-09 模型协议探针", () => {
  it("已有合法 emit 结构化结果时不因正文为空重复请求", async () => {
    arrangeProbe(["chat-persona"], true);

    const result = await runArrangedProbe();

    expect(result.status).toBe("PASS");
    expect(mocks.chat).toHaveBeenCalledTimes(4);
    expect(firstCombo(result).tests.find((test) => test.name === "structured")?.detail).toContain(
      "emit-tool",
    );
  });

  it("去重组合承载 main-brain 且不返回工具调用时必须失败", async () => {
    arrangeProbe(["chat-persona", "main-brain"], false);

    const result = await runArrangedProbe();
    const combo = firstCombo(result);
    const toolTest = combo.tests.find((test) => test.name === "tool-call");

    expect(result.status).toBe("FAIL");
    expect(combo.routeKeys).toEqual(["chat-persona", "main-brain"]);
    expect(toolTest?.ok).toBe(false);
    expect(toolTest?.detail).toContain("路由不兼容");
  });

  it("不承载 main-brain 的组合缺少工具调用时仅记录能力警告", async () => {
    arrangeProbe(["chat-persona"], false);

    const result = await runArrangedProbe();
    const toolTest = firstCombo(result).tests.find((test) => test.name === "tool-call");

    expect(result.status).toBe("PASS");
    expect(toolTest?.ok).toBe(true);
    expect(toolTest?.detail).toContain("capability-warning");
  });

  it("承载 main-brain 的组合返回错误 echo 参数时必须失败", async () => {
    arrangeProbe(["main-brain"], true, {});

    const result = await runArrangedProbe();
    const toolTest = firstCombo(result).tests.find((test) => test.name === "tool-call");

    expect(result.status).toBe("FAIL");
    expect(toolTest?.ok).toBe(false);
    expect(toolTest?.detail).toContain("capability-invalid");
  });
});
