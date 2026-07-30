/**
 * Web 控制台鉴权边界：游客只读、管理员会话、CSRF、限速、过期与重启失效。
 * 所有断言都走真实 Fastify Hook，不使用生产旁路。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWebAuthConfig,
  loadWebAuthConfig,
  WebAuthConfigError,
} from "../src/index";
import {
  makeTestEnv,
  TEST_WEB_PASSWORD,
  type TestEnv,
} from "./helpers";

interface TestWsClient {
  close(): void;
}

function authHeaders(
  env: TestEnv,
  csrfToken: string | undefined = env.csrfToken,
): Record<string, string> {
  return {
    cookie: env.adminCookie,
    ...(csrfToken !== undefined ? { "x-voxmind-csrf": csrfToken } : {}),
  };
}

let env: TestEnv;

beforeEach(async () => {
  env = await makeTestEnv();
});

afterEach(async () => {
  await env.close();
});

describe("Web 鉴权环境配置", () => {
  it("拒绝缺失、过短、首尾空白和非法会话配置", () => {
    expect(() => loadWebAuthConfig({})).toThrow(WebAuthConfigError);
    expect(() => loadWebAuthConfig({ VOXMIND_WEB_PASSWORD: "short" })).toThrow(
      /12-256/,
    );
    expect(() =>
      loadWebAuthConfig({ VOXMIND_WEB_PASSWORD: ` ${TEST_WEB_PASSWORD}` }),
    ).toThrow(/首尾空白/);
    expect(() =>
      loadWebAuthConfig({
        VOXMIND_WEB_PASSWORD: TEST_WEB_PASSWORD,
        VOXMIND_WEB_SESSION_HOURS: "0",
      }),
    ).toThrow(/1-168/);
    expect(() =>
      loadWebAuthConfig({
        VOXMIND_WEB_PASSWORD: TEST_WEB_PASSWORD,
        VOXMIND_WEB_TRUST_PROXY: "maybe",
      }),
    ).toThrow(/true\/false/);
  });

  it("有效配置只保留摘要和边界值，不保留明文密码", () => {
    const config = loadWebAuthConfig({
      VOXMIND_WEB_PASSWORD: TEST_WEB_PASSWORD,
      VOXMIND_WEB_SESSION_HOURS: "24",
      VOXMIND_WEB_TRUST_PROXY: "true",
    });
    expect(config.sessionTtlMs).toBe(24 * 60 * 60_000);
    expect(config.trustProxy).toBe(true);
    expect(config.scryptN).toBe(16_384);
    expect(JSON.stringify(config)).not.toContain(TEST_WEB_PASSWORD);
    expect(config.passwordHash).not.toBe("");
    expect(config.passwordSalt).not.toBe("");
  });
});

describe("游客只读边界", () => {
  it("游客可读取 REST 和建立 WebSocket", async () => {
    const list = await env.rawInject({ method: "GET", url: "/api/v1/players" });
    const health = await env.rawInject({ method: "GET", url: "/api/v1/health" });
    expect(list.statusCode).toBe(200);
    expect(health.statusCode).toBe(200);

    const ws = (await env.app.injectWS("/api/v1/ws")) as unknown as TestWsClient;
    ws.close();
  });

  it("游客写请求统一 403，且数据库、HostLink 与配置均无副作用", async () => {
    const configBefore = env.config.current();
    const create = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      payload: {
        name: "Unauthorized",
        serverHost: "mc.invalid",
        serverPort: 25565,
      },
    });
    const patchConfig = await env.rawInject({
      method: "PATCH",
      url: "/api/v1/config",
      payload: { telemetry: { logLevel: "debug" } },
    });
    const kb = await env.rawInject({
      method: "POST",
      url: "/api/v1/kb/search",
      payload: { query: "diamond" },
    });

    for (const response of [create, patchConfig, kb]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: "auth.read-only" } });
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(await env.stores.players.list()).toHaveLength(0);
    expect(env.sentToHost).toHaveLength(0);
    expect(env.config.current()).toBe(configBefore);
  });
});

describe("管理员登录与 CSRF", () => {
  it("错误密码返回统一 401；达到阈值后限速并允许窗口后恢复", async () => {
    for (let i = 0; i < 4; i += 1) {
      const response = await env.rawInject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { password: `wrong-password-${String(i)}` },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error: { code: "auth.invalid-credentials" },
      });
    }
    const blocked = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: "wrong-password-final" },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("900");

    const correctWhileBlocked = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: TEST_WEB_PASSWORD },
    });
    expect(correctWhileBlocked.statusCode).toBe(429);

    env.clock.advance(15 * 60_000 + 1);
    const recovered = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: TEST_WEB_PASSWORD },
    });
    expect(recovered.statusCode).toBe(200);
  });

  it("同一来源的并发密码校验只有一个进入 scrypt，其余立即限速", async () => {
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        env.rawInject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { password: `parallel-wrong-${String(index)}` },
        }),
      ),
    );
    expect(responses.filter((response) => response.statusCode === 401)).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 429)).toHaveLength(5);
    expect(
      responses
        .filter((response) => response.statusCode === 429)
        .every((response) => response.headers["retry-after"] === "1"),
    ).toBe(true);
  });

  it("正确密码返回 HttpOnly/SameSite Cookie 与内存 CSRF", async () => {
    const response = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: TEST_WEB_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const cookie = String(response.headers["set-cookie"]);
    expect(cookie).toContain("voxmind_admin_session=");
    expect(cookie).toContain("Path=/api/v1");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).not.toContain("Secure");
    expect(response.json()).toMatchObject({
      role: "admin",
      csrfToken: expect.any(String),
      expiresAt: expect.any(Number),
    });
  });

  it("反代 HTTPS 模式自动添加 Secure Cookie", async () => {
    const previous = env;
    env = await makeTestEnv({
      webAuth: createWebAuthConfig(TEST_WEB_PASSWORD, { trustProxy: true }),
    });
    await previous.close();

    const response = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "x-forwarded-proto": "https" },
      payload: { password: TEST_WEB_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(String(response.headers["set-cookie"])).toContain("Secure");
  });

  it("Cookie 正确但缺失或伪造 CSRF 均被拒绝；正确双凭据才产生写入", async () => {
    const payload = {
      name: "Protected",
      serverHost: "mc.local",
      serverPort: 25565,
    };
    const missing = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      headers: { cookie: env.adminCookie },
      payload,
    });
    const wrong = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      headers: authHeaders(env, "forged-csrf"),
      payload,
    });
    expect(missing.statusCode).toBe(403);
    expect(wrong.statusCode).toBe(403);
    expect(missing.json()).toMatchObject({ error: { code: "auth.csrf" } });
    expect(wrong.json()).toMatchObject({ error: { code: "auth.csrf" } });
    expect(await env.stores.players.list()).toHaveLength(0);

    const allowed = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      headers: authHeaders(env),
      payload,
    });
    expect(allowed.statusCode).toBe(201);
    expect(await env.stores.players.list()).toHaveLength(1);
  });

  it("退出后旧会话立即失效", async () => {
    const logout = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: authHeaders(env),
    });
    expect(logout.statusCode).toBe(204);
    expect(String(logout.headers["set-cookie"])).toContain("Max-Age=0");

    const session = await env.rawInject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: env.adminCookie },
    });
    expect(session.json()).toEqual({ role: "guest" });
    const write = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      headers: authHeaders(env),
      payload: { name: "AfterLogout", serverHost: "mc.local", serverPort: 25565 },
    });
    expect(write.statusCode).toBe(403);
  });
});

describe("会话生命周期与敏感信息", () => {
  it("固定 TTL 到期后会话失效并清理 Cookie", async () => {
    const previous = env;
    env = await makeTestEnv({
      webAuth: createWebAuthConfig(TEST_WEB_PASSWORD, { sessionHours: 1 }),
    });
    await previous.close();
    env.clock.advance(60 * 60_000 + 1);

    const session = await env.rawInject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: env.adminCookie },
    });
    expect(session.json()).toEqual({ role: "guest" });
    expect(String(session.headers["set-cookie"])).toContain("Max-Age=0");
    const write = await env.rawInject({
      method: "POST",
      url: "/api/v1/players",
      headers: authHeaders(env),
      payload: { name: "Expired", serverHost: "mc.local", serverPort: 25565 },
    });
    expect(write.statusCode).toBe(403);
  });

  it("控制面重建后旧 Cookie 失效，即使密码摘要配置相同", async () => {
    const webAuth = createWebAuthConfig(TEST_WEB_PASSWORD);
    const previous = env;
    env = await makeTestEnv({ webAuth });
    const oldCookie = env.adminCookie;
    await env.close();
    env = await makeTestEnv({ webAuth });

    const session = await env.rawInject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: oldCookie },
    });
    expect(session.json()).toEqual({ role: "guest" });
    await previous.close();
  });

  it("密码、摘要、Cookie 和 CSRF 不进入配置或错误响应", async () => {
    const config = await env.rawInject({ method: "GET", url: "/api/v1/config" });
    const session = await env.rawInject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: env.adminCookie },
    });
    const attemptedPassword = "do-not-echo-this-password";
    const failed = await env.rawInject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: attemptedPassword },
    });
    const publicText = `${config.body}\n${failed.body}`;
    expect(publicText).not.toContain(TEST_WEB_PASSWORD);
    expect(publicText).not.toContain(attemptedPassword);
    expect(publicText).not.toContain(env.webAuth.passwordHash);
    expect(publicText).not.toContain(env.webAuth.passwordSalt);
    expect(config.body).not.toContain(env.adminCookie);
    expect(config.body).not.toContain(env.csrfToken);
    expect(session.json()).toMatchObject({
      role: "admin",
      csrfToken: env.csrfToken,
    });
  });
});
