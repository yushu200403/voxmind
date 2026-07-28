/**
 * createPlayerRuntime 装配测试：真 cognition/skills/perception/memory 实现 +
 * FakeAdapter + 脚本化假父进程 + InMemory stores + ManualClock（见 helpers）。
 * 覆盖：握手首发 / 恢复决策闭环（scripted DecisionOutput → 技能提交与 journal）/
 * heartbeat 与 state 周期遥测 / 检查点周期写入含目标树 / control 命令→bus 事件 /
 * chat 直发 / config 热更 / lifecycle stop 优雅序列 / 重启恢复 / 连接失败重试不崩溃 /
 * 非法消息丢弃。
 */
import { describe, expect, it } from "vitest";
import { domainError, err, type VoxEvent } from "@voxmind/core";
import type { McAdapter } from "@voxmind/mc-adapter";
import { createInMemoryPlayerStores } from "@voxmind/persistence";
import type { Handshake } from "@voxmind/protocol";
import { createRig, decision, flush } from "./helpers";

describe("player-runtime · 启动", () => {
  it("首条消息是 handshake（v/role/playerId 齐全），host 以此判 running", async () => {
    const rig = createRig();
    await rig.runtime.start();
    expect(rig.parent.sent.length).toBeGreaterThan(0);
    const first = rig.parent.sent[0];
    expect(first?.kind).toBe("handshake");
    const hs = first?.payload as Handshake;
    expect(hs).toMatchObject({ op: "handshake", v: 1, role: "player-runtime", playerId: "p1" });
    expect(rig.runtime.status()).toMatchObject({ started: true, connected: true });
  });

  it("恢复决策闭环：scripted DecisionOutput(skill nav.goto) → 技能提交、journal 落库、trace 上行", async () => {
    const rig = createRig({
      scripts: {
        "main-brain": [
          {
            kind: "structured",
            value: decision({
              nextAction: { kind: "skill", skill: { name: "nav.goto", args: { x: 3, y: 64, z: 0 } } },
            }),
          },
          { kind: "structured", value: decision() }, // 后续一律观望
        ],
      },
    });
    await rig.runtime.start();
    await flush();

    // 主决策经代理上行且闭环执行了技能
    expect(rig.parent.requests.some((r) => r.req.routeKey === "main-brain")).toBe(true);
    expect(rig.fake.ctl.actionLog().some((l) => l.action === "moveTo")).toBe(true);
    const journal = await rig.stores.skillJournal.latest(10);
    expect(journal.some((j) => j.skill === "nav.goto" && j.status === "started")).toBe(true);
    expect(journal.some((j) => j.skill === "nav.goto" && j.status === "success")).toBe(true);
    // 每轮决策一条 trace 遥测
    expect(rig.parent.telemetry("trace").length).toBeGreaterThan(0);
  });

  it("connect 失败：重试 3 次退避后报遥测，进程保持存活可继续 tick", async () => {
    let attempts = 0;
    const rig = createRig({
      wrapAdapter: (adapter): McAdapter => ({
        ...adapter,
        lifecycle: {
          ...adapter.lifecycle,
          status: () => "disconnected",
          connect: () => {
            attempts += 1;
            return Promise.resolve(err(domainError("mc.connect", "connection refused")));
          },
        },
      }),
    });
    await expect(rig.runtime.start()).resolves.toBeUndefined(); // 不崩溃
    expect(attempts).toBe(3);
    const milestones = rig.parent.telemetry("event");
    expect(milestones.some((m) => m.milestone.type === "connect-failed")).toBe(true);
    await flush();
    expect(rig.parent.requests.some((r) => r.req.routeKey === "main-brain")).toBe(false);
    // 仍活着：心跳照发、命令照收
    rig.clock.advance(5000);
    rig.runtime.tick();
    expect(rig.parent.telemetry("heartbeat")).toHaveLength(1);
  });

  it("适配器后台重连处理中：最终状态 connecting 不误报 connect-failed", async () => {
    let attempts = 0;
    let state: "disconnected" | "connecting" | "connected" = "disconnected";
    const rig = createRig({
      wrapAdapter: (adapter): McAdapter => ({
        ...adapter,
        lifecycle: {
          ...adapter.lifecycle,
          connect: () => {
            attempts += 1;
            state = "connecting";
            return Promise.resolve(
              err(
                domainError(
                  attempts === 1 ? "mc-connect" : "mc-reconnect-in-progress",
                  attempts === 1 ? "connection refused" : "自动重连正在进行中",
                  { retryable: true },
                ),
              ),
            );
          },
          status: () => state,
        },
      }),
    });
    await rig.runtime.start();

    expect(attempts).toBe(3);
    expect(rig.logs.some((l) => l.event === "runtime.connect.pending")).toBe(true);
    expect(rig.logs.some((l) => l.event === "runtime.connect.failed")).toBe(false);
    expect(rig.parent.telemetry("event").some((m) => m.milestone.type === "connect-failed")).toBe(
      false,
    );
    await flush();
    expect(rig.parent.requests.some((r) => r.req.routeKey === "main-brain")).toBe(false);

    state = "connected";
    await rig.fake.adapter.lifecycle.connect({
      host: "127.0.0.1",
      port: 25565,
      username: "VoxMindBot",
      auth: "offline",
      version: "1.21.1",
    });
    await flush();
    expect(rig.parent.requests.some((r) => r.req.routeKey === "main-brain")).toBe(true);
  });
});

describe("player-runtime · 周期遥测与检查点", () => {
  it("heartbeat 按 reliability.heartbeatIntervalMs 周期发出", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    expect(rig.parent.telemetry("heartbeat")).toHaveLength(0);

    rig.clock.advance(4999);
    rig.runtime.tick();
    expect(rig.parent.telemetry("heartbeat")).toHaveLength(0); // 未到期

    rig.clock.advance(1);
    rig.runtime.tick();
    const hbs = rig.parent.telemetry("heartbeat");
    expect(hbs).toHaveLength(1);
    expect(hbs[0]?.health).toMatchObject({ liveness: true, readiness: true });

    rig.clock.advance(5000);
    rig.runtime.tick();
    expect(rig.parent.telemetry("heartbeat")).toHaveLength(2);
  });

  it("state 每 5s 发出 StateSummary（self/连接/当前目标）", async () => {
    const rig = createRig({
      scripts: {
        "main-brain": [
          {
            kind: "structured",
            value: decision({
              goalOps: [{ op: "push", node: { id: "g1", kind: "goal", desc: "建立基地" } }],
            }),
          },
          { kind: "structured", value: decision() },
        ],
      },
    });
    await rig.runtime.start();
    rig.fake.ctl.tick(0); // 发一个世界状态批，感知层拿到 self
    await flush();

    rig.clock.advance(5000);
    rig.runtime.tick();
    await flush();
    const states = rig.parent.telemetry("state");
    expect(states.length).toBeGreaterThan(0);
    const snap = states[0]?.snapshot;
    expect(snap).toMatchObject({ playerId: "p1", connection: "connected" });
    expect(snap?.health).toBe(20);
    expect(snap?.currentGoal).toBe("建立基地");
  });

  it("检查点按 checkpointEverySec 周期写入，内容含目标树 + schemaVersion", async () => {
    const rig = createRig({
      configOverrides: { reliability: { checkpointEverySec: 10 } },
      scripts: {
        "main-brain": [
          {
            kind: "structured",
            value: decision({
              goalOps: [{ op: "push", node: { id: "g1", kind: "goal", desc: "建立基地" } }],
            }),
          },
          { kind: "structured", value: decision() },
        ],
      },
    });
    await rig.runtime.start();
    await flush();
    expect(await rig.stores.checkpoints.latest()).toBeNull();

    rig.clock.advance(10_000);
    rig.runtime.tick();
    await flush();
    const row = await rig.stores.checkpoints.latest();
    expect(row).not.toBeNull();
    expect(row?.schemaVersion).toBe(1);
    expect(row?.blobJson).toContain("建立基地");
  });
});

describe("player-runtime · 控制命令", () => {
  it("command nl → bus control.command{origin:'ui'} 并触发新决策", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    const events: Array<VoxEvent<{ text: string; origin: string }>> = [];
    rig.runtime.bus.subscribe("control.command", (e) => {
      events.push(e);
    });
    const before = rig.parent.requests.filter((r) => r.req.routeKey === "main-brain").length;

    rig.parent.command({ op: "command", nl: "去挖铁矿" });
    await flush();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ text: "去挖铁矿", origin: "ui" });
    const after = rig.parent.requests.filter((r) => r.req.routeKey === "main-brain").length;
    expect(after).toBeGreaterThan(before); // 玩家指令绕过合并窗口立即唤醒决策
  });

  it("chat → bus control.chat + 直接经 adapter.chat.say 发声", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();
    const chats: Array<VoxEvent<{ text: string }>> = [];
    rig.runtime.bus.subscribe("control.chat", (e) => {
      chats.push(e);
    });

    rig.parent.command({ op: "chat", text: "大家好" });
    await flush();
    expect(chats).toHaveLength(1);
    expect(chats[0]?.payload.text).toBe("大家好");
    expect(
      rig.fake.ctl.actionLog().some((l) => l.action === "say" && (l.args as { text: string }).text === "大家好"),
    ).toBe(true);
  });

  it("config.update patch 热更进配置层；非法 patch 被拒且保留旧值", async () => {
    const rig = createRig();
    await rig.runtime.start();
    rig.parent.command({ op: "config.update", patch: { player: { lang: "en-US" } } });
    expect(rig.config.current().player.lang).toBe("en-US");

    rig.parent.command({ op: "config.update", patch: { server: { port: -1 } } });
    expect(rig.config.current().server.port).toBe(25565); // 校验失败保留旧值
    expect(rig.config.current().player.lang).toBe("en-US");
  });

  it("非法消息丢弃：坏 JSON/非信封/坏命令/未知 kind 都不炸，后续功能正常", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();

    rig.parent.deliverRaw("not-json-at-all");
    rig.parent.deliverRaw(42);
    rig.parent.deliverRaw({ v: 1, id: "x", ts: 1, kind: "command", payload: { op: "nope" } });
    rig.parent.deliverRaw({ v: 1, id: "y", ts: 1, kind: "event", payload: {} });
    await flush();

    expect(rig.logs.some((l) => l.event === "runtime.message.invalid")).toBe(true);
    expect(rig.logs.some((l) => l.event === "runtime.command.invalid")).toBe(true);
    // 仍存活：心跳照发、命令照收
    rig.clock.advance(5000);
    rig.runtime.tick();
    expect(rig.parent.telemetry("heartbeat")).toHaveLength(1);
    rig.parent.command({ op: "config.update", patch: { player: { lang: "en-US" } } });
    expect(rig.config.current().player.lang).toBe("en-US");
  });
});

describe("player-runtime · 优雅关闭与重启恢复", () => {
  it("lifecycle stop → 技能中止 / 最终检查点 / 断连 / 遥测最后一拍（9.9 序列）", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();

    // 挂一个在途技能（延迟 60s 的 moveTo），验证被中止
    rig.fake.ctl.delayNext("moveTo", 60_000);
    const skillP = rig.runtime.skillEngine.invoke("nav.goto", { x: 9, y: 64, z: 9 });
    await flush();
    expect(rig.runtime.skillEngine.current()?.name).toBe("nav.goto");

    rig.parent.command({ op: "lifecycle", action: "stop" });
    await rig.runtime.gracefulShutdown(); // 与命令触发的是同一次关闭（幂等）

    const res = await skillP;
    expect(res.status).toBe("aborted");
    expect(rig.fake.adapter.lifecycle.status()).toBe("disconnected");
    expect(await rig.stores.checkpoints.latest()).not.toBeNull();
    const lastHb = rig.parent.telemetry("heartbeat").at(-1);
    expect(lastHb?.health).toMatchObject({ readiness: false, state: "stopped" });
    expect(rig.runtime.status().shuttingDown).toBe(true);
  });

  it("重启恢复：A 写检查点后停止 → 同 stores 起 B → goalStack 恢复 + recovery 唤醒发出", async () => {
    const stores = createInMemoryPlayerStores();
    const rigA = createRig({
      stores,
      scripts: {
        "main-brain": [
          {
            kind: "structured",
            value: decision({
              goalOps: [
                { op: "push", node: { id: "g1", kind: "goal", desc: "建立基地" } },
                { op: "push", node: { id: "t1", kind: "task", desc: "采集木头", parentId: "g1" } },
              ],
            }),
          },
          { kind: "structured", value: decision() },
        ],
      },
    });
    await rigA.runtime.start();
    await flush();
    await rigA.runtime.gracefulShutdown(); // 最终检查点含目标树

    // 清空 goals 仓（证明 B 的树来自检查点 restore，而非 InMemory 残留）
    await stores.goals.replaceAll([]);

    const rigB = createRig({ stores });
    await rigB.runtime.start();
    await flush();

    const tree = await rigB.runtime.cognition.goalStack.tree();
    expect(tree.some((n) => n.desc === "建立基地")).toBe(true);
    expect(tree.some((n) => n.desc === "采集木头")).toBe(true);
    // recovery 唤醒 → 主决策经代理发出
    expect(rigB.parent.requests.some((r) => r.req.routeKey === "main-brain")).toBe(true);
  });
});
