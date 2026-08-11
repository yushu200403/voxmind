import { describe, expect, it } from "vitest";
import { parseTelemetry } from "../src/messages";

describe("protocol · state worldView", () => {
  it("保持旧版 StateSummary 可解析", () => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "connected",
        health: 20,
      },
    });

    expect(parsed.ok).toBe(true);
  });

  it("接受有界的持续连接恢复状态", () => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "disconnected",
        connectionRecovery: {
          offlineSince: 1_000,
          attempt: 2,
          nextRetryAt: 61_000,
          lastError: "connection refused",
        },
      },
    });

    expect(parsed.ok).toBe(true);
  });

  it("拒绝 attempt=0 的无效连接恢复状态", () => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "disconnected",
        connectionRecovery: {
          offlineSince: 1_000,
          attempt: 0,
          nextRetryAt: 61_000,
        },
      },
    });

    expect(parsed.ok).toBe(false);
  });

  it("接受缺少可选观测字段的真实局部态势", () => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "connected",
        worldView: {
          observedAt: 1000,
          worldVersion: 7,
          env: {
            timeOfDay: 13_000,
            phase: "night",
            weather: "rain",
            dimension: "overworld",
            biome: "plains",
          },
          nearbyEntities: [
            {
              id: 3,
              kind: "zombie",
              category: "hostile",
              position: { x: 4, y: 64, z: 2 },
              distance: 4.5,
              aimingAtMe: "unknown",
            },
          ],
        },
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.op).toBe("state");
    if (parsed.value.op !== "state") return;
    const worldView = parsed.value.snapshot.worldView;
    expect(worldView?.self).toBeUndefined();
    expect(worldView?.env).not.toHaveProperty("lightLevel");
  });

  it("拒绝超过 32 个附近实体的无界态势", () => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "connected",
        worldView: {
          observedAt: 1000,
          worldVersion: 7,
          nearbyEntities: Array.from({ length: 33 }, (_, id) => ({
            id,
            kind: "zombie",
            category: "hostile",
            position: { x: id, y: 64, z: 0 },
            distance: id,
          })),
        },
      },
    });

    expect(parsed.ok).toBe(false);
  });

  it.each([
    [
      "负实体 ID",
      {
        observedAt: 1_000,
        worldVersion: 7,
        nearbyEntities: [
          {
            id: -1,
            kind: "zombie",
            category: "hostile",
            position: { x: 0, y: 64, z: 0 },
            distance: 1,
          },
        ],
      },
    ],
    [
      "越界光照",
      {
        observedAt: 1_000,
        worldVersion: 7,
        env: {
          timeOfDay: 6_000,
          phase: "day",
          weather: "clear",
          dimension: "overworld",
          lightLevel: 16,
        },
      },
    ],
    [
      "不可表示的时间戳",
      {
        observedAt: 8_640_000_000_000_001,
        worldVersion: 7,
      },
    ],
  ])("拒绝语义非法的 worldView：%s", (_label, worldView) => {
    const parsed = parseTelemetry({
      op: "state",
      snapshot: {
        playerId: "p1",
        connection: "connected",
        worldView,
      },
    });

    expect(parsed.ok).toBe(false);
  });
});
