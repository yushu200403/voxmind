import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  normalizePlayer,
  normalizePlayerTokenUsage,
  setApiAccessDeniedHandler,
  setApiCsrfToken,
} from "../src/api";

afterEach(() => {
  setApiCsrfToken(undefined);
  setApiAccessDeniedHandler(undefined);
  vi.unstubAllGlobals();
});

function entity(id: number, distance = id + 1) {
  return {
    id,
    kind: "zombie",
    category: "hostile",
    position: { x: id, y: 64, z: 0 },
    distance,
  };
}

function playerWithWorldView(worldView: unknown) {
  return {
    id: "p1",
    name: "测试玩家",
    runtime: {
      state: {
        connection: "connected",
        position: { x: 1, y: 64, z: 2 },
        dimension: "overworld",
        worldView,
      },
    },
  };
}

describe("Web UI · worldView 归一化", () => {
  it("保留完整且合法的有界世界观测", () => {
    const player = normalizePlayer(
      playerWithWorldView({
        observedAt: 1_000,
        worldVersion: 7,
        self: {
          yaw: 1.5,
          pitch: -0.2,
          velocity: { x: 0.1, y: 0, z: -0.1 },
          air: 300,
          onGround: true,
          inWater: false,
          inLava: false,
          gameMode: "survival",
        },
        env: {
          timeOfDay: 6_000,
          phase: "day",
          weather: "clear",
          dimension: "overworld",
          biome: "plains",
          lightLevel: 15,
        },
        nearbyEntities: [
          {
            ...entity(9, 4.5),
            username: "僵尸",
            health: 20,
            aimingAtMe: "unknown",
          },
        ],
      }),
    );

    expect(player?.worldView).toEqual({
      observedAt: 1_000,
      worldVersion: 7,
      self: {
        yaw: 1.5,
        pitch: -0.2,
        velocity: { x: 0.1, y: 0, z: -0.1 },
        air: 300,
        onGround: true,
        inWater: false,
        inLava: false,
        gameMode: "survival",
      },
      env: {
        timeOfDay: 6_000,
        phase: "day",
        weather: "clear",
        dimension: "overworld",
        biome: "plains",
        lightLevel: 15,
      },
      nearbyEntities: [
        {
          id: 9,
          kind: "zombie",
          category: "hostile",
          position: { x: 9, y: 64, z: 0 },
          distance: 4.5,
          username: "僵尸",
          health: 20,
          aimingAtMe: "unknown",
        },
      ],
    });
  });

  it("丢弃非法实体与越界光照，并在 32 个有效实体后停止读取", () => {
    const entities = [
      entity(-1),
      entity(100, -1),
      ...Array.from({ length: 32 }, (_, index) => entity(index)),
    ];
    Object.defineProperty(entities, entities.length, {
      get() {
        throw new Error("不应读取超过上限的实体");
      },
    });

    const player = normalizePlayer(
      playerWithWorldView({
        observedAt: 1_000,
        worldVersion: 8,
        env: {
          timeOfDay: 6_000,
          phase: "day",
          weather: "clear",
          dimension: "overworld",
          lightLevel: 16,
        },
        nearbyEntities: entities,
      }),
    );

    expect(player?.worldView?.nearbyEntities).toHaveLength(32);
    expect(player?.worldView?.nearbyEntities?.map((item) => item.id)).toEqual(
      Array.from({ length: 32 }, (_, index) => index),
    );
    expect(player?.worldView?.env).not.toHaveProperty("lightLevel");
  });

  it("关键时间或版本字段非法时丢弃整份 worldView", () => {
    const negativeTimestamp = normalizePlayer(
      playerWithWorldView({ observedAt: -1, worldVersion: 1 }),
    );
    const outOfRangeTimestamp = normalizePlayer(
      playerWithWorldView({ observedAt: 8_640_000_000_000_001, worldVersion: 1 }),
    );
    const fractionalVersion = normalizePlayer(
      playerWithWorldView({ observedAt: 1_000, worldVersion: 1.5 }),
    );

    expect(negativeTimestamp?.worldView).toBeUndefined();
    expect(outOfRangeTimestamp?.worldView).toBeUndefined();
    expect(fractionalVersion?.worldView).toBeUndefined();
  });
});

describe("Web UI · Token 用量归一化", () => {
  it("读取四个时间窗并把异常负值钳制为零", () => {
    const usage = normalizePlayerTokenUsage({
      windows: {
        hour: { cachedInputTokens: 20, uncachedInputTokens: 80, outputTokens: 10 },
        day: { cachedInputTokens: 40, uncachedInputTokens: 160, outputTokens: 20 },
        week: { cachedInputTokens: -1, uncachedInputTokens: 300, outputTokens: 30 },
        total: { cachedInputTokens: 100, uncachedInputTokens: 500, outputTokens: 50 },
      },
    });

    expect(usage).toEqual({
      hour: { cachedInputTokens: 20, uncachedInputTokens: 80, outputTokens: 10 },
      day: { cachedInputTokens: 40, uncachedInputTokens: 160, outputTokens: 20 },
      week: { cachedInputTokens: 0, uncachedInputTokens: 300, outputTokens: 30 },
      total: { cachedInputTokens: 100, uncachedInputTokens: 500, outputTokens: 50 },
    });
  });

  it("任一时间窗缺失时拒绝不完整结果", () => {
    expect(
      normalizePlayerTokenUsage({
        windows: {
          hour: {},
          day: {},
          week: {},
        },
      }),
    ).toBeNull();
    expect(
      normalizePlayerTokenUsage({
        windows: {
          hour: {},
          day: { cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0 },
          week: { cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0 },
          total: { cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0 },
        },
      }),
    ).toBeNull();
  });
});

describe("Web UI · 管理员会话请求", () => {
  it("归一化管理员与游客会话", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            role: "admin",
            csrfToken: "csrf-token",
            expiresAt: 1_700_003_600_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ role: "guest" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.getAuthSession()).resolves.toEqual({
      role: "admin",
      csrfToken: "csrf-token",
      expiresAt: 1_700_003_600_000,
    });
    await expect(api.getAuthSession()).resolves.toEqual({ role: "guest" });
  });

  it("写请求统一附带同源凭据与内存 CSRF", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    setApiCsrfToken("csrf-secret");

    await api.startPlayer("player-1");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.credentials).toBe("same-origin");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-voxmind-csrf")).toBe("csrf-secret");
  });

  it("后端拒绝写请求时保留错误码并触发全局降权", async () => {
    const denied = vi.fn();
    setApiAccessDeniedHandler(denied);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "auth.read-only", message: "游客只读" },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const error = await api.startPlayer("player-1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: "auth.read-only", message: "游客只读" });
    expect(denied).toHaveBeenCalledOnce();
  });

  it("拒绝缺少 CSRF 的伪管理员会话响应", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ role: "admin", expiresAt: 1_700_003_600_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(api.getAuthSession()).rejects.toMatchObject({
      status: 0,
      message: "管理员会话响应格式无效",
    });
  });
});
