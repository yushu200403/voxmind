/**
 * runtime 集成：stats 遥测（30s 脏检查周期 + 死亡/成就即时）与
 * 世界连接控制（world.disconnect/connect）、pause/resume（幂等 + recovery 唤醒）。
 * FakeAdapter + 脚本化假父进程 + InMemory stores + ManualClock（见 helpers）。
 */
import { describe, expect, it } from "vitest";
import { createInMemoryPlayerStores } from "@voxmind/persistence";
import { PlayerStatsSchema } from "@voxmind/protocol";
import { createRig, flush, type Rig } from "./helpers";

const mainBrainCalls = (rig: Rig): number =>
  rig.parent.requests.filter((r) => r.req.routeKey === "main-brain").length;

describe("player-runtime · stats 遥测", () => {
  it("30s 周期脏检查：有变化发 Telemetry{op:'stats'}（形状 = PlayerStatsSchema）并落库", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    expect(rig.parent.telemetry("stats")).toHaveLength(0);

    rig.clock.advance(30_000);
    rig.runtime.tick(); // playTime/决策计数有变化 → 发出
    await flush();
    const first = rig.parent.telemetry("stats");
    expect(first).toHaveLength(1);
    const stats = first[0]?.stats;
    expect(PlayerStatsSchema.safeParse(stats).success).toBe(true);
    expect(stats?.playTimeMs).toBe(30_000); // connected 期间按 tick 间隔累计
    expect(stats?.decisions).toBeGreaterThan(0); // 启动 recovery 决策已计数
    expect(await rig.stores.kv.get("stats.v1")).not.toBeNull(); // 同节拍持久化

    rig.clock.advance(30_000);
    rig.runtime.tick();
    expect(rig.parent.telemetry("stats")).toHaveLength(2);
  });

  it("死亡/成就即时发 stats 遥测，不等 30s 周期", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();

    rig.runtime.bus.publish("test", "perception.player.died", {
      message: "摔死了",
      deathPosition: { x: 1, y: 2, z: 3 },
    });
    let statsT = rig.parent.telemetry("stats");
    expect(statsT).toHaveLength(1);
    expect(statsT[0]?.stats.deaths).toBe(1);
    expect(statsT[0]?.stats.lastDeath?.message).toBe("摔死了");

    rig.runtime.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    statsT = rig.parent.telemetry("stats");
    expect(statsT).toHaveLength(2);
    expect(statsT[1]?.stats.advancements).toEqual([
      { id: "石器时代", title: "石器时代", achievedAt: rig.clock.now() },
    ]);
    // 同 title 重复不再上报
    rig.runtime.bus.publish("test", "perception.advancement.made", { title: "石器时代" });
    expect(rig.parent.telemetry("stats")).toHaveLength(2);
  });

  it("统计跨进程重启续算：A gracefulShutdown 落库 → 同 stores 起 B 载入", async () => {
    const stores = createInMemoryPlayerStores();
    const rigA = createRig({ stores });
    await rigA.runtime.start();
    await flush();
    rigA.runtime.bus.publish("test", "perception.player.died", {});
    rigA.clock.advance(5_000);
    rigA.runtime.tick();
    await rigA.runtime.gracefulShutdown();

    const rigB = createRig({ stores });
    await rigB.runtime.start();
    await flush();
    const s = rigB.runtime.stats.current();
    expect(s.deaths).toBe(1);
    expect(s.playTimeMs).toBe(5_000);
  });
});

describe("player-runtime · world.disconnect / connect", () => {
  it("disconnect：决策挂起、state 如实 disconnected、心跳照发、不自动重连；重复命令幂等", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    const before = mainBrainCalls(rig);

    rig.parent.command({ op: "world", action: "disconnect" });
    await flush();
    expect(rig.fake.adapter.lifecycle.status()).toBe("disconnected");
    expect(rig.runtime.status()).toMatchObject({ connected: false, deliberateOffline: true });
    expect(
      rig.parent.telemetry("event").some((e) => e.milestone.type === "world.disconnected"),
    ).toBe(true);

    // 决策已挂起：玩家指令不再触发新决策
    rig.parent.command({ op: "command", nl: "去挖矿" });
    await flush();
    expect(mainBrainCalls(rig)).toBe(before);

    // state/heartbeat 照发，connection 如实 disconnected；多轮 tick 不自动重连
    rig.clock.advance(5_000);
    rig.runtime.tick();
    await flush();
    rig.clock.advance(5_000);
    rig.runtime.tick();
    await flush();
    expect(rig.parent.telemetry("heartbeat").length).toBeGreaterThan(0);
    const lastState = rig.parent.telemetry("state").at(-1);
    expect(lastState?.snapshot.connection).toBe("disconnected");
    expect(rig.fake.adapter.lifecycle.status()).toBe("disconnected");

    // 已断开再 disconnect：忽略并日志
    rig.parent.command({ op: "world", action: "disconnect" });
    await flush();
    expect(rig.logs.some((l) => l.event === "runtime.world.disconnect.ignored")).toBe(true);
  });

  it("connect：重新上线 + cognition 重启 + recovery 唤醒；已连接再 connect 幂等", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    rig.parent.command({ op: "world", action: "disconnect" });
    await flush();
    const before = mainBrainCalls(rig);

    rig.parent.command({ op: "world", action: "connect" });
    await flush();
    expect(rig.fake.adapter.lifecycle.status()).toBe("connected");
    expect(rig.runtime.status()).toMatchObject({ connected: true, deliberateOffline: false });
    expect(rig.parent.telemetry("event").some((e) => e.milestone.type === "world.connected")).toBe(
      true,
    );
    expect(mainBrainCalls(rig)).toBeGreaterThan(before); // recovery 唤醒触发新决策

    rig.parent.command({ op: "world", action: "connect" });
    await flush();
    expect(rig.logs.some((l) => l.event === "runtime.world.connect.ignored")).toBe(true);
  });

  it("离线期间统计无变化不发 stats；重连后恢复累计", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    rig.parent.command({ op: "world", action: "disconnect" });
    await flush();

    rig.clock.advance(30_000);
    rig.runtime.tick(); // 断开前的变化（playTime/决策）在此排空
    await flush();
    const drained = rig.parent.telemetry("stats").length;

    rig.clock.advance(30_000);
    rig.runtime.tick(); // 离线整窗：无变化 → 不发
    await flush();
    expect(rig.parent.telemetry("stats")).toHaveLength(drained);

    rig.parent.command({ op: "world", action: "connect" });
    await flush();
    rig.clock.advance(30_000);
    rig.runtime.tick(); // 重连后 playTime 恢复累计 → 再发
    await flush();
    expect(rig.parent.telemetry("stats").length).toBeGreaterThan(drained);
  });
});

describe("player-runtime · pause / resume", () => {
  it("pause：保持在线挂机（连接与心跳不变），决策挂起；重复 pause 幂等", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    const before = mainBrainCalls(rig);

    rig.parent.command({ op: "lifecycle", action: "pause" });
    await flush();
    expect(rig.runtime.status()).toMatchObject({ connected: true, paused: true });
    expect(rig.fake.adapter.lifecycle.status()).toBe("connected"); // 在线挂机

    rig.parent.command({ op: "command", nl: "做点什么" });
    await flush();
    expect(mainBrainCalls(rig)).toBe(before); // 无新决策

    rig.clock.advance(5_000);
    rig.runtime.tick();
    expect(rig.parent.telemetry("heartbeat").length).toBeGreaterThan(0);

    rig.parent.command({ op: "lifecycle", action: "pause" });
    await flush();
    expect(rig.logs.some((l) => l.event === "runtime.pause.ignored")).toBe(true);
  });

  it("resume：cognition 重启 + recovery 唤醒触发新决策；未暂停时 resume 幂等", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    rig.parent.command({ op: "lifecycle", action: "pause" });
    await flush();
    const before = mainBrainCalls(rig);

    rig.parent.command({ op: "lifecycle", action: "resume" });
    await flush();
    expect(rig.runtime.status().paused).toBe(false);
    expect(mainBrainCalls(rig)).toBeGreaterThan(before);

    rig.parent.command({ op: "lifecycle", action: "resume" });
    await flush();
    expect(rig.logs.some((l) => l.event === "runtime.resume.ignored")).toBe(true);
  });
});
