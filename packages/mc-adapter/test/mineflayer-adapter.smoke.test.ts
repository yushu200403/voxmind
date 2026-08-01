/**
 * Mineflayer 适配器冒烟：仅验证模块可 import、工厂可构造、未连接时行为安全。
 * 真实连接测试属 M0 探针阶段（需 TEST_MC_HOST，docs/10.6.2）。
 */
import { describe, expect, it } from "vitest";
import { createMineflayerAdapter } from "@voxmind/mc-adapter";
import { normalizeMineflayerAir } from "../src/mineflayer-adapter";

describe("createMineflayerAdapter（不连接）", () => {
  it("把 Mineflayer 的 0–20 气泡数归一化为 0–300 air ticks", () => {
    expect(normalizeMineflayerAir(0)).toBe(0);
    expect(normalizeMineflayerAir(1)).toBe(15);
    expect(normalizeMineflayerAir(4)).toBe(60);
    expect(normalizeMineflayerAir(20)).toBe(300);
    expect(normalizeMineflayerAir(400)).toBe(300);
    expect(normalizeMineflayerAir(Number.NaN)).toBe(300);
  });

  it("工厂可构造，聚合契约五面俱全", () => {
    const adapter = createMineflayerAdapter({ stateIntervalMs: 250 });
    expect(typeof adapter.act.moveTo).toBe("function");
    expect(typeof adapter.act.collectBlock).toBe("function");
    expect(typeof adapter.world.onState).toBe("function");
    expect(typeof adapter.chat.say).toBe("function");
    expect(typeof adapter.lifecycle.connect).toBe("function");
    expect(typeof adapter.caps.has).toBe("function");
  });

  it("未连接：status=idle、视图返回空、动作返回 precondition:connection", async () => {
    const adapter = createMineflayerAdapter();
    expect(adapter.lifecycle.status()).toBe("idle");
    const v = adapter.world.view();
    expect(v.self()).toBeNull();
    expect(v.entities()).toEqual([]);
    expect(v.blockAt({ x: 0, y: 64, z: 0 })).toBeNull();
    await expect(v.pathProbe({ x: 0, y: 64, z: 0 }, 50)).resolves.toBe("unknown");

    const r = await adapter.act.dig({ x: 0, y: 64, z: 0 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toEqual({ kind: "precondition", missing: "connection" });

    const say = await adapter.chat.say("hi");
    expect(say.ok).toBe(false);
  });

  it("caps 未连接即诚实：候选能力=false，libVersions 来自 support-matrix observed", () => {
    const adapter = createMineflayerAdapter();
    expect(adapter.caps.has("pathfinder")).toBe(false);
    expect(adapter.caps.has("collect-block")).toBe(false);
    expect(adapter.caps.mcVersion()).toBe("1.21.1");
    expect(adapter.caps.libVersions()).toEqual({
      mineflayer: "4.37.1",
      "minecraft-data": "3.111.0",
      "mineflayer-pathfinder": "2.4.5",
      "mineflayer-collectblock": "1.6.0",
      "mineflayer-tool": "1.2.0",
    });
  });
});
