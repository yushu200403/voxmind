/**
 * createPlayerRuntime 装配测试：真 cognition/skills/perception/memory 实现 +
 * FakeAdapter + 脚本化假父进程 + InMemory stores + ManualClock（见 helpers）。
 * 覆盖：握手首发 / 恢复决策闭环（scripted DecisionOutput → 技能提交与 journal）/
 * heartbeat 与 state 周期遥测 / 检查点周期写入含目标树 / control 命令→bus 事件 /
 * chat 直发 / config 热更 / lifecycle stop 优雅序列 / 重启恢复 / 连接失败重试不崩溃 /
 * 非法消息丢弃。
 */
import { describe, expect, it, vi } from "vitest";
import { domainError, err, VOXMIND_VERSION, type VoxEvent } from "@voxmind/core";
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
    expect(hs).toMatchObject({
      op: "handshake",
      v: 1,
      role: "player-runtime",
      appVersion: VOXMIND_VERSION,
      playerId: "p1",
    });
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
    const traces = rig.parent.telemetry("trace");
    expect(traces.length).toBeGreaterThan(0);
    expect(traces[0]?.item.summary).toMatchObject({
      trigger: "recovery",
      triggerDetail: { kind: "recovery", note: "新玩家首次启动" },
      nextAction: "skill",
      nextActionDetail: {
        kind: "skill",
        skill: { name: "nav.goto", args: { x: 3, y: 64, z: 0 } },
      },
    });
  });

  it("恢复决策读取连接首批真实背包，并按父级结果收束过时子步骤", async () => {
    const rig = createRig();
    rig.fake.ctl.setInventory([{ name: "cobblestone", count: 8 }]);
    await rig.runtime.cognition.goalStack.apply(
      [
        {
          op: "push",
          node: {
            id: "mine-cobblestone",
            kind: "task",
            desc: "采集圆石",
            successPredicate: {
              allOf: [{ kind: "inventory_at_least", item: "cobblestone", count: 8 }],
            },
          },
        },
        {
          op: "push",
          node: {
            id: "mine-one-more",
            parentId: "mine-cobblestone",
            kind: "step",
            desc: "再挖一个石头",
          },
        },
      ],
      1,
    );

    await rig.runtime.start();
    await flush();

    const tree = await rig.runtime.cognition.goalStack.tree();
    expect(tree.find((node) => node.id === "mine-cobblestone")?.status).toBe("completed");
    expect(tree.find((node) => node.id === "mine-one-more")?.status).toBe("abandoned");
    expect(rig.logs.some((entry) => entry.event === "goal.auto-completed")).toBe(true);
  });

  it("服务器命令默认禁用，显式配置后才会触达适配器", async () => {
    const commandDecision = decision({
      nextAction: { kind: "server_command", serverCommand: { text: "/time set day" } },
    });
    const blocked = createRig({
      scripts: {
        "main-brain": [
          { kind: "structured", value: commandDecision },
          { kind: "structured", value: decision() },
        ],
      },
    });
    await blocked.runtime.start();
    await flush();
    expect(blocked.fake.ctl.actionLog().some((entry) => entry.action === "command")).toBe(false);

    const allowed = createRig({
      scripts: {
        "main-brain": [{ kind: "structured", value: commandDecision }],
      },
      configOverrides: { cognition: { allowServerCommands: true } },
    });
    await allowed.runtime.start();
    await flush();
    expect(allowed.fake.ctl.actionLog().some((entry) => entry.action === "command")).toBe(true);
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

  it("持续连接监督：有限启动重试耗尽后按退避再试，晚恢复时只连接一次并启动认知", async () => {
    let attempts = 0;
    let allowConnect = false;
    let connected = false;
    const rig = createRig({
      wrapAdapter: (adapter): McAdapter => ({
        ...adapter,
        lifecycle: {
          ...adapter.lifecycle,
          status: () => (connected ? "connected" : "disconnected"),
          connect: async (cfg) => {
            attempts += 1;
            if (!allowConnect) return err(domainError("mc.connect", "connection refused"));
            const result = await adapter.lifecycle.connect(cfg);
            if (result.ok) connected = true;
            return result;
          },
        },
      }),
    });

    await rig.runtime.start();
    expect(attempts).toBe(3);
    expect(rig.runtime.status().connectionRecovery).toMatchObject({
      offlineSince: 1_000_000,
      attempt: 1,
      nextRetryAt: 1_030_000,
      lastError: "connection refused",
    });

    rig.clock.advance(5_000);
    rig.runtime.tick();
    await flush();
    expect(rig.parent.telemetry("state").at(-1)?.snapshot.connectionRecovery).toMatchObject({
      attempt: 1,
      nextRetryAt: 1_030_000,
    });

    rig.clock.advance(24_999);
    rig.runtime.tick();
    await flush();
    expect(attempts).toBe(3);

    allowConnect = true;
    rig.clock.advance(1);
    rig.runtime.tick();
    await flush(20);

    expect(attempts).toBe(4);
    expect(rig.runtime.status()).toMatchObject({ connected: true, connectionRecovery: null });
    expect(rig.parent.requests.filter((r) => r.req.routeKey === "main-brain")).toHaveLength(1);
    expect(
      rig.parent.telemetry("event").some((m) => m.milestone.type === "connection-restored"),
    ).toBe(true);
  });

  it("持续连接监督：人工 world.disconnect 取消后续重试", async () => {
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

    await rig.runtime.start();
    expect(attempts).toBe(3);
    rig.parent.command({ op: "world", action: "disconnect" });
    await flush();
    expect(rig.runtime.status()).toMatchObject({
      deliberateOffline: true,
      connectionRecovery: null,
    });

    rig.clock.advance(600_000);
    rig.runtime.tick();
    await flush();
    expect(attempts).toBe(3);
  });

  it("持续连接监督：退避封顶五分钟后仍继续重试", async () => {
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

    await rig.runtime.start();
    expect(attempts).toBe(3);

    const dueDelays = [30_000, 60_000, 120_000, 300_000, 300_000];
    for (const [index, delay] of dueDelays.entries()) {
      rig.clock.advance(delay);
      rig.runtime.tick();
      await flush();

      expect(attempts).toBe(3 + (index + 1) * 3);
      expect(rig.runtime.status().connectionRecovery).toMatchObject({
        attempt: index + 2,
        nextRetryAt: rig.clock.now() + dueDelays[Math.min(index + 1, dueDelays.length - 1)]!,
      });
    }
  });

  it("持续连接监督：意外掉线暂停认知，恢复后只唤醒一次", async () => {
    const rig = createRig({
      scripts: {
        "main-brain": [
          { kind: "structured", value: decision() },
          { kind: "structured", value: decision() },
        ],
      },
    });
    await rig.runtime.start();
    await flush(20);
    const beforeDisconnect = rig.parent.requests.filter((r) => r.req.routeKey === "main-brain").length;
    expect(beforeDisconnect).toBe(1);

    rig.fake.ctl.forceDisconnect("socketClosed");
    await flush(20);
    expect(rig.runtime.status().connectionRecovery).toMatchObject({
      attempt: 1,
      nextRetryAt: 1_030_000,
    });

    rig.clock.advance(29_999);
    rig.runtime.tick();
    await flush(20);
    expect(rig.parent.requests.filter((r) => r.req.routeKey === "main-brain")).toHaveLength(
      beforeDisconnect,
    );

    rig.clock.advance(1);
    rig.runtime.tick();
    await flush(20);
    expect(rig.runtime.status()).toMatchObject({ connected: true, connectionRecovery: null });
    expect(rig.parent.requests.filter((r) => r.req.routeKey === "main-brain")).toHaveLength(
      beforeDisconnect + 1,
    );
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

  it("state 每 5s 发出兼容摘要与最近一次真实局部态势", async () => {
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
    expect(snap?.worldView).toMatchObject({
      observedAt: 0,
      worldVersion: 2,
      self: {
        yaw: 0,
        pitch: 0,
        velocity: { x: 0, y: 0, z: 0 },
        air: 300,
        onGround: true,
        inWater: false,
        inLava: false,
        gameMode: "survival",
      },
      env: {
        timeOfDay: 1000,
        phase: "day",
        weather: "clear",
        dimension: "overworld",
      },
      nearbyEntities: [],
    });
  });

  it("worldView 按类别和距离排序附近实体并限制为 32 个", async () => {
    const rig = createRig();
    await rig.runtime.start();
    rig.fake.ctl.setSelf({
      yaw: 1.25,
      pitch: -0.5,
      velocity: { x: 0.2, y: 0, z: -0.1 },
      air: 280,
      inWater: true,
    });
    rig.fake.ctl.setEnv({ timeOfDay: 13_000, phase: "night", weather: "rain", biome: "plains" });

    const categories = ["hostile", "player", "neutral", "passive", "other"] as const;
    categories.forEach((category, index) => {
      rig.fake.ctl.spawnEntity({
        id: index + 1,
        kind: category === "player" ? "player" : `${category}-mob`,
        category,
        position: { x: 30 - index * 5, y: 64, z: 0 },
        distance: 999,
        ...(category === "player" ? { username: "Steve" } : {}),
      });
    });
    for (let index = 0; index < 30; index += 1) {
      rig.fake.ctl.spawnEntity({
        id: 100 + index,
        kind: "modded-entity",
        category: "unknown",
        position: { x: 40 + index, y: 64, z: 0 },
        distance: 999,
      });
    }
    rig.fake.ctl.tick(1234);

    rig.clock.advance(5000);
    rig.runtime.tick();
    await flush();

    const worldView = rig.parent.telemetry("state").at(-1)?.snapshot.worldView;
    expect(worldView).toMatchObject({
      observedAt: 1234,
      worldVersion: 2,
      self: {
        yaw: 1.25,
        pitch: -0.5,
        velocity: { x: 0.2, y: 0, z: -0.1 },
        air: 280,
        inWater: true,
      },
      env: {
        timeOfDay: 13_000,
        phase: "night",
        weather: "rain",
        dimension: "overworld",
        biome: "plains",
      },
    });
    expect(worldView?.env).not.toHaveProperty("lightLevel");
    expect(worldView?.nearbyEntities).toHaveLength(32);
    expect(worldView?.nearbyEntities?.slice(0, 5).map((entity) => entity.category)).toEqual([
      "hostile",
      "player",
      "neutral",
      "passive",
      "other",
    ]);
    const unknownDistances =
      worldView?.nearbyEntities
        ?.filter((entity) => entity.category === "unknown")
        .map((entity) => entity.distance) ?? [];
    expect(unknownDistances).toEqual([...unknownDistances].sort((a, b) => a - b));
  });

  it("断线后 state 不继续上送陈旧 worldView", async () => {
    const rig = createRig();
    await rig.runtime.start();
    rig.fake.ctl.tick(0);

    rig.clock.advance(5000);
    rig.runtime.tick();
    await flush();
    expect(rig.parent.telemetry("state").at(-1)?.snapshot.worldView).toBeDefined();

    rig.fake.ctl.forceDisconnect("测试断线");
    rig.clock.advance(5000);
    rig.runtime.tick();
    await flush();

    const snapshot = rig.parent.telemetry("state").at(-1)?.snapshot;
    expect(snapshot?.connection).toBe("disconnected");
    expect(snapshot?.worldView).toBeUndefined();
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

  it("暂停期间收到的 owner 指令在恢复后按顺序回放", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();

    rig.parent.command({ op: "lifecycle", action: "pause" });
    await flush();
    expect(rig.runtime.status().paused).toBe(true);

    const events: Array<VoxEvent<{ text: string; origin: string }>> = [];
    rig.runtime.bus.subscribe("control.command", (event) => {
      events.push(event);
    });
    rig.parent.command({ op: "command", nl: "先检查目标栈" });
    rig.parent.command({ op: "command", nl: "再清理过期目标" });
    await flush();
    expect(events).toHaveLength(0);
    expect(
      rig.logs.some(
        (entry) =>
          entry.event === "runtime.owner-command.queued" &&
          (entry.ctx as { count?: number } | undefined)?.count === 2,
      ),
    ).toBe(true);

    rig.parent.command({ op: "lifecycle", action: "resume" });
    await flush();
    expect(events.map((event) => event.payload)).toEqual([
      { text: "先检查目标栈", origin: "ui" },
      { text: "再清理过期目标", origin: "ui" },
    ]);
    expect(
      rig.logs.some(
        (entry) =>
          entry.event === "runtime.owner-commands.replayed" &&
          (entry.ctx as { count?: number } | undefined)?.count === 2,
      ),
    ).toBe(true);
  });

  it("暂停尚未完成时立即恢复，等待停止结束后只回放一次 owner 指令", async () => {
    const rig = createRig();
    await rig.runtime.start();
    await flush();

    let releaseStop: (() => void) | undefined;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let markStopped: (() => void) | undefined;
    const cognitionStopped = new Promise<void>((resolve) => {
      markStopped = resolve;
    });
    const originalStop = rig.runtime.cognition.stop.bind(rig.runtime.cognition);
    vi.spyOn(rig.runtime.cognition, "stop").mockImplementation(async () => {
      await originalStop();
      markStopped?.();
      await stopGate;
    });

    const events: Array<VoxEvent<{ text: string; origin: string }>> = [];
    rig.runtime.bus.subscribe("control.command", (event) => {
      events.push(event);
    });
    const requestsBefore = rig.parent.requests.filter(
      (request) => request.req.routeKey === "main-brain",
    ).length;

    rig.parent.command({ op: "lifecycle", action: "pause" });
    await cognitionStopped;
    rig.parent.command({ op: "command", nl: "恢复后检查周围是否安全" });
    rig.parent.command({ op: "lifecycle", action: "resume" });
    await flush();

    expect(events).toHaveLength(0);
    expect(rig.logs.some((entry) => entry.event === "runtime.owner-commands.replayed")).toBe(false);

    releaseStop?.();
    await flush();

    expect(events.map((event) => event.payload)).toEqual([
      { text: "恢复后检查周围是否安全", origin: "ui" },
    ]);
    expect(
      rig.logs.filter((entry) => entry.event === "runtime.owner-commands.replayed"),
    ).toHaveLength(1);
    const requestsAfter = rig.parent.requests.filter(
      (request) => request.req.routeKey === "main-brain",
    ).length;
    expect(requestsAfter).toBeGreaterThan(requestsBefore);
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
  it("lifecycle stop 注入进程退出请求时交给入口统一收尾", async () => {
    const requestProcessShutdown = vi.fn<(reason: string) => void>();
    const rig = createRig({ requestProcessShutdown });
    await rig.runtime.start();

    rig.parent.command({ op: "lifecycle", action: "stop" });

    expect(requestProcessShutdown).toHaveBeenCalledTimes(1);
    expect(requestProcessShutdown).toHaveBeenCalledWith("control-stop");
    expect(rig.runtime.status().shuttingDown).toBe(false);
    await rig.runtime.gracefulShutdown("test-cleanup");
  });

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
