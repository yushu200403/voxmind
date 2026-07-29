import { describe, expect, it } from "vitest";
import { normalizePlayer, normalizePlayerTokenUsage } from "../src/api";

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
