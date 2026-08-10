/**
 * /kb/search 中文命中 + /kb/status；GET /config 脱敏（绝不出现密钥串）；
 * PATCH /config 非法拒绝 400 且原值不变；PATCH /model/routes 热更生效；
 * health / ready（host 链路建立前 503）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeEnvelope } from "@voxmind/protocol";
import type { SearchHit } from "@voxmind/knowledge";
import { makeTestEnv, type TestEnv } from "./helpers";

let env: TestEnv;
beforeEach(async () => {
  env = await makeTestEnv();
});
afterEach(async () => {
  await env.close();
});

describe("知识库", () => {
  it("POST /kb/search 中文整句命中铁矿主题文档", async () => {
    const res = await env.app.inject({
      method: "POST",
      url: "/api/v1/kb/search",
      payload: { q: "怎么找到铁矿" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { hits: SearchHit[]; exists: { exists: boolean } };
    expect(body.hits.length).toBeGreaterThan(0);
    expect(body.hits[0]?.docId).toBe("iron-age.zh");
    expect(body.hits[0]?.snippet).toContain("铁");
  });

  it("POST /kb/search canonical 物品名 exists 判真；空 q → 400", async () => {
    const res = await env.app.inject({
      method: "POST",
      url: "/api/v1/kb/search",
      payload: { q: "iron_pickaxe" },
    });
    const body = res.json() as { exists: { exists: boolean; canonical?: string } };
    expect(body.exists.exists).toBe(true);

    const bad = await env.app.inject({
      method: "POST",
      url: "/api/v1/kb/search",
      payload: { q: "" },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("GET /kb/status 报 mcVersion 与 docCount", async () => {
    const res = await env.app.inject({ method: "GET", url: "/api/v1/kb/status" });
    const body = res.json() as { mcVersion: string; buildId: string; docCount: number };
    expect(body.mcVersion).toBe("1.21.1");
    expect(body.docCount).toBeGreaterThan(0);
    expect(body.buildId).toContain("kb-1.21.1");
  });
});

describe("配置", () => {
  it("GET /config 脱敏：端点能力可见，headers 与密钥串绝不出现", async () => {
    // 模拟部署者把密钥误塞进 headers（防未来把密钥塞配置）
    const updated = env.config.update({
      model: {
        endpoints: {
          "openai-main": {
            baseUrl: "https://api.openai.com/v1",
            apiKeyEnv: "OPENAI_API_KEY",
            headers: { "x-api-key": "not-a-real-key" },
            capabilities: {
              jsonMode: false,
              reasoningEffort: false,
              forcedToolChoice: false,
            },
          },
        },
      },
    });
    expect(updated.ok).toBe(true);

    const res = await env.app.inject({ method: "GET", url: "/api/v1/config" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("not-a-real-key");
    const body = res.json() as {
      model: { endpoints: Record<string, Record<string, unknown>> };
    };
    const ep = body.model.endpoints["openai-main"];
    expect(ep).toEqual({
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      capabilities: {
        jsonMode: false,
        reasoningEffort: false,
        forcedToolChoice: false,
      },
    });
  });

  it("PATCH /config 非法值拒绝 400 且原值不变", async () => {
    const before = env.config.current().control.apiPort;
    const res = await env.app.inject({
      method: "PATCH",
      url: "/api/v1/config",
      payload: { control: { apiPort: 999999 } },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe("config.invalid-patch");
    expect(env.config.current().control.apiPort).toBe(before);
  });

  it("PATCH /config 合法热更生效 + audit 落库", async () => {
    const res = await env.app.inject({
      method: "PATCH",
      url: "/api/v1/config",
      payload: { player: { lang: "en-US" } },
    });
    expect(res.statusCode).toBe(200);
    expect(env.config.current().player.lang).toBe("en-US");
    const audits = await env.stores.audit.list({ limit: 10 });
    expect(audits.some((a) => a.action === "config.update")).toBe(true);
  });

  it("PATCH /config 审计只记录配置分区，不持久化 headers 或密钥值", async () => {
    const marker = "audit-secret-must-not-persist";
    const res = await env.app.inject({
      method: "PATCH",
      url: "/api/v1/config",
      payload: {
        model: {
          endpoints: {
            secure: {
              baseUrl: "https://example.test/v1",
              headers: { authorization: `Bearer ${marker}` },
            },
          },
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const audits = await env.stores.audit.list({ limit: 10 });
    const audit = audits.find((entry) => entry.action === "config.update");
    expect(audit?.detailJson).toBe('{"changedSections":["model"]}');
    expect(audit?.detailJson).not.toContain(marker);
    expect(audit?.detailJson).not.toContain("headers");
  });

  it("PATCH /model/routes 热更：router.resolve 立即取到新路由", async () => {
    expect(env.gateway.router.resolve("gatekeeper.tier2")).toBeNull();
    const res = await env.app.inject({
      method: "PATCH",
      url: "/api/v1/model/routes",
      payload: {
        routes: {
          "gatekeeper.tier2": {
            adapter: "openai-chat-completions",
            endpointId: "fake-ep",
            model: "fake-tier2",
          },
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const entry = env.gateway.router.resolve("gatekeeper.tier2");
    expect(entry?.model).toBe("fake-tier2");
    const audits = await env.stores.audit.list({ limit: 10 });
    expect(audits.some((a) => a.action === "model.routes-update")).toBe(true);
  });
});

describe("health / ready", () => {
  it("GET /health 恒 200；GET /ready 在 host 链路建立前 503、握手后 200", async () => {
    const health = await env.app.inject({ method: "GET", url: "/api/v1/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });

    const notReady = await env.app.inject({ method: "GET", url: "/api/v1/ready" });
    expect(notReady.statusCode).toBe(503);

    env.emitFromHost(
      makeEnvelope(
        "handshake",
        { op: "handshake", v: 1, role: "runtime-host", appVersion: "0.1.0" },
        { clock: env.clock, idGen: env.idGen },
      ),
    );
    const ready = await env.app.inject({ method: "GET", url: "/api/v1/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ok: true, hostReady: true });
  });

  it("未知路由 → 统一 404 错误形状", async () => {
    const res = await env.app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe("not-found");
  });
});
