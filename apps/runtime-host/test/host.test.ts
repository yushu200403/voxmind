/**
 * createRuntimeHost 单元测试：假 parentLink + 假子进程 + ManualClock，全确定性。
 * 覆盖：生命周期事件序列 / 租约 / 双向路由 / 优雅停止与宽限强杀 /
 * 退避重启（1000/2000/4000）/ 重启风暴隔离 / 心跳超时假死 / FromPlayer 包装 / 非法消息容错。
 */
import { describe, expect, it } from "vitest";
import type { LogContext, LogLevel } from "@voxmind/core";
import { collectingLogger, ManualClock } from "@voxmind/core";
import type { Envelope, HostCommand, HostEvent, Telemetry } from "@voxmind/protocol";
import { makeEnvelope } from "@voxmind/protocol";
import type { ChildHandle, RuntimeHost } from "../src/host";
import { createRuntimeHost } from "../src/host";

// ── 假实现 ────────────────────────────────────────────

class FakeChild implements ChildHandle {
  sent: Envelope[] = [];
  killed = false;
  exited = false;
  pid = 4242;
  private msgCbs: Array<(raw: unknown) => void> = [];
  private exitCbs: Array<(code: number | null) => void> = [];

  send(envelope: Envelope): void {
    this.sent.push(envelope);
  }
  onMessage(cb: (raw: unknown) => void): void {
    this.msgCbs.push(cb);
  }
  kill(): void {
    this.killed = true;
    // SIGKILL 语义：立即退出。
    this.emitExit(null);
  }
  onExit(cb: (code: number | null) => void): void {
    this.exitCbs.push(cb);
  }
  emitMessage(raw: unknown): void {
    for (const cb of [...this.msgCbs]) cb(raw);
  }
  emitExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of [...this.exitCbs]) cb(code);
  }
}

interface Harness {
  host: RuntimeHost;
  clock: ManualClock;
  upstream: Envelope[];
  fromParent: (raw: unknown) => void;
  spawned: Array<{ playerId: string; playerDir: string; configJson: string; child: FakeChild }>;
  logs: Array<{ level: LogLevel; event: string; ctx?: LogContext }>;
  sendCmd: (cmd: HostCommand) => void;
  hostEvents: () => HostEvent[];
  statusSeq: (playerId: string) => string[];
}

function makeHarness(): Harness {
  const clock = new ManualClock(0);
  let n = 0;
  const idGen = (): string => `id-${++n}`;
  const upstream: Envelope[] = [];
  let fromParent: (raw: unknown) => void = () => {};
  const spawned: Harness["spawned"] = [];
  const logs: Harness["logs"] = [];

  const host = createRuntimeHost({
    parentLink: {
      send: (e) => upstream.push(e),
      onMessage: (cb) => {
        fromParent = cb;
      },
    },
    spawnPlayer: (playerId, playerDir, configJson) => {
      const child = new FakeChild();
      spawned.push({ playerId, playerDir, configJson, child });
      return child;
    },
    clock,
    logger: collectingLogger(logs),
    idGen,
  });

  const sendCmd = (cmd: HostCommand): void => {
    fromParent(makeEnvelope("command", cmd, { clock, idGen }));
  };
  const hostEvents = (): HostEvent[] =>
    upstream.filter((e) => e.kind === "event").map((e) => e.payload as HostEvent);
  const statusSeq = (playerId: string): string[] =>
    hostEvents()
      .filter((e) => e.playerId === playerId)
      .map((e) => e.status);

  return {
    host,
    clock,
    upstream,
    fromParent: (raw) => fromParent(raw),
    spawned,
    logs,
    sendCmd,
    hostEvents,
    statusSeq,
  };
}

const spawnCmd = (playerId: string): HostCommand => ({
  op: "host.spawn",
  playerId,
  playerDir: `data/players/${playerId}`,
  config: { persona: { name: playerId } },
});

function childEnvelope(clock: ManualClock, kind: Envelope["kind"], payload: unknown): Envelope {
  let c = 0;
  return makeEnvelope(kind, payload, { clock, idGen: () => `child-${clock.now()}-${++c}` });
}

const heartbeatPayload: Telemetry = {
  op: "heartbeat",
  health: { liveness: true, readiness: true, state: "running" },
};

const handshakePayload = (playerId: string): unknown => ({
  op: "handshake",
  v: 1,
  role: "player-runtime",
  appVersion: "0.1.0",
  playerId,
});

/** spawn 一个玩家并经 handshake 进入 running，返回其假子进程。 */
function spawnRunning(h: Harness, playerId: string): FakeChild {
  h.sendCmd(spawnCmd(playerId));
  const rec = h.spawned[h.spawned.length - 1];
  if (rec === undefined || rec.playerId !== playerId) throw new Error("spawn not recorded");
  rec.child.emitMessage(childEnvelope(h.clock, "handshake", handshakePayload(playerId)));
  return rec.child;
}

// ── 生命周期 ──────────────────────────────────────────

describe("runtime-host lifecycle", () => {
  it("spawn → starting 事件，收到 handshake → running 事件；spawn 参数正确传递", () => {
    const h = makeHarness();
    h.sendCmd(spawnCmd("alice"));

    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]?.playerId).toBe("alice");
    expect(h.spawned[0]?.playerDir).toBe("data/players/alice");
    expect(JSON.parse(h.spawned[0]?.configJson ?? "{}")).toEqual({
      persona: { name: "alice" },
    });
    expect(h.statusSeq("alice")).toEqual(["starting"]);
    expect(h.host.playerStatus("alice")).toBe("starting");

    h.spawned[0]?.child.emitMessage(
      childEnvelope(h.clock, "handshake", handshakePayload("alice")),
    );
    expect(h.statusSeq("alice")).toEqual(["starting", "running"]);
    expect(h.host.playerStatus("alice")).toBe("running");
  });

  it("未 handshake 直接收到首个 heartbeat 也进入 running", () => {
    const h = makeHarness();
    h.sendCmd(spawnCmd("bob"));
    h.spawned[0]?.child.emitMessage(childEnvelope(h.clock, "telemetry", heartbeatPayload));
    expect(h.statusSeq("bob")).toEqual(["starting", "running"]);
  });

  it("同 playerId 已在途时再次 spawn 被租约拒绝（不 fork 第二个子进程）", () => {
    const h = makeHarness();
    spawnRunning(h, "alice");
    h.sendCmd(spawnCmd("alice"));

    expect(h.spawned).toHaveLength(1);
    const last = h.hostEvents()[h.hostEvents().length - 1];
    expect(last?.status).toBe("running");
    expect(last?.detail).toContain("lease");
  });
});

// ── 消息路由 ──────────────────────────────────────────

describe("runtime-host message routing", () => {
  it("RelayToPlayer 解包后 inner 原样送达对应子进程", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    const inner = makeEnvelope(
      "command",
      { op: "chat", text: "hello" },
      { clock: h.clock, idGen: () => "inner-1" },
    );
    h.fromParent(
      makeEnvelope(
        "command",
        { op: "relay", playerId: "alice", inner },
        { clock: h.clock, idGen: () => "relay-1" },
      ),
    );
    expect(child.sent).toHaveLength(1);
    expect(child.sent[0]).toEqual(inner);
  });

  it("Relay 到未知玩家：记日志丢弃，不炸", () => {
    const h = makeHarness();
    spawnRunning(h, "alice");
    h.fromParent(
      makeEnvelope(
        "response",
        { op: "relay", playerId: "ghost", inner: { v: 1, id: "x", ts: 0, kind: "ack", payload: {} } },
        { clock: h.clock, idGen: () => "relay-2" },
      ),
    );
    expect(h.spawned[0]?.child.sent).toHaveLength(0);
    expect(h.logs.some((l) => l.event === "host.relay.unknown-player")).toBe(true);
  });

  it("Relay 的 inner 不是合法 Envelope：丢弃不转发", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    h.fromParent(
      makeEnvelope(
        "command",
        { op: "relay", playerId: "alice", inner: { garbage: true } },
        { clock: h.clock, idGen: () => "relay-3" },
      ),
    );
    expect(child.sent).toHaveLength(0);
    expect(h.logs.some((l) => l.event === "host.relay.invalid-inner")).toBe(true);
  });

  it("子进程消息包 FromPlayer 上行：外层 kind 沿用 inner kind，inner 原样嵌入", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    const before = h.upstream.length;
    const req = childEnvelope(h.clock, "request", {
      op: "model.chat",
      routeKey: "decision",
      playerId: "alice",
      chatReq: { messages: [] },
    });
    child.emitMessage(req);

    const wrapped = h.upstream[h.upstream.length - 1];
    expect(h.upstream.length).toBe(before + 1);
    expect(wrapped?.kind).toBe("request");
    expect(wrapped?.payload).toEqual({ op: "from-player", playerId: "alice", inner: req });
  });

  it("handshake/heartbeat 本身也包 FromPlayer 上行（控制面可见全部子进程消息）", () => {
    const h = makeHarness();
    h.sendCmd(spawnCmd("alice"));
    const child = h.spawned[0]?.child;
    const hs = childEnvelope(h.clock, "handshake", handshakePayload("alice"));
    child?.emitMessage(hs);
    const fromPlayer = h.upstream.filter(
      (e) => (e.payload as { op?: string }).op === "from-player",
    );
    expect(fromPlayer).toHaveLength(1);
    expect((fromPlayer[0]?.payload as { inner: unknown }).inner).toEqual(hs);
  });
});

// ── 优雅停止 ──────────────────────────────────────────

describe("runtime-host stop", () => {
  it("host.stop：子进程收 lifecycle stop；宽限内自行退出 → stopped，不强杀，不自动重启", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    h.sendCmd({ op: "host.stop", playerId: "alice" });

    expect(child.sent).toHaveLength(1);
    expect(child.sent[0]?.kind).toBe("command");
    expect(child.sent[0]?.payload).toEqual({ op: "lifecycle", action: "stop" });

    h.clock.advance(1000);
    child.emitExit(0);
    expect(child.killed).toBe(false);
    expect(h.statusSeq("alice")).toEqual(["starting", "running", "stopped"]);

    // 显式 stop 不触发自动重启。
    h.clock.advance(600_000);
    h.host.tick();
    expect(h.spawned).toHaveLength(1);
  });

  it("host.stop：宽限 5s 未退出 → 强杀 → stopped", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    h.sendCmd({ op: "host.stop", playerId: "alice" });

    h.clock.advance(4999);
    h.host.tick();
    expect(child.killed).toBe(false);

    h.clock.advance(1);
    h.host.tick();
    expect(child.killed).toBe(true);
    expect(h.statusSeq("alice")).toEqual(["starting", "running", "stopped"]);
    expect(h.host.playerStatus("alice")).toBe("stopped");
  });

  it("host.stop() 整机停止：全部子进程收 lifecycle stop 并优雅退出", () => {
    const h = makeHarness();
    const a = spawnRunning(h, "alice");
    const b = spawnRunning(h, "bob");
    h.host.stop();

    expect(a.sent.map((e) => e.payload)).toContainEqual({ op: "lifecycle", action: "stop" });
    expect(b.sent.map((e) => e.payload)).toContainEqual({ op: "lifecycle", action: "stop" });
    a.emitExit(0);
    b.emitExit(0);
    expect(h.host.playerStatus("alice")).toBe("stopped");
    expect(h.host.playerStatus("bob")).toBe("stopped");
  });

  it("crash 后 pending 重启期间收到 host.stop：取消重启 → stopped", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    child.emitExit(1);
    expect(h.host.playerStatus("alice")).toBe("restarting");

    h.sendCmd({ op: "host.stop", playerId: "alice" });
    expect(h.host.playerStatus("alice")).toBe("stopped");

    h.clock.advance(60_000);
    h.host.tick();
    expect(h.spawned).toHaveLength(1); // 未 respawn
  });
});

// ── 崩溃重启与风暴 ────────────────────────────────────

describe("runtime-host crash restart", () => {
  it("crash → crashed+restarting 事件 → 按退避序列 1000/2000/4000 到期 respawn", () => {
    const h = makeHarness();
    const first = spawnRunning(h, "alice");

    const crashAndExpectRespawn = (child: FakeChild, backoffMs: number, expectedSpawns: number): FakeChild => {
      child.emitExit(1);
      const events = h.statusSeq("alice");
      expect(events[events.length - 2]).toBe("crashed");
      expect(events[events.length - 1]).toBe("restarting");
      const lastEvent = h.hostEvents()[h.hostEvents().length - 1];
      expect(lastEvent?.detail).toContain(`${backoffMs}ms`);

      h.clock.advance(backoffMs - 1);
      h.host.tick();
      expect(h.spawned).toHaveLength(expectedSpawns - 1); // 未到期
      h.clock.advance(1);
      h.host.tick();
      expect(h.spawned).toHaveLength(expectedSpawns); // 到期 respawn
      const next = h.spawned[h.spawned.length - 1]?.child;
      if (next === undefined) throw new Error("respawn missing");
      return next;
    };

    const second = crashAndExpectRespawn(first, 1000, 2);
    const third = crashAndExpectRespawn(second, 2000, 3);
    crashAndExpectRespawn(third, 4000, 4);
  });

  it("连续 crash 超过窗口上限 → storm → quarantined，不再自动重启", () => {
    const h = makeHarness();
    let child = spawnRunning(h, "alice");
    // 5 次 crash 均 ok（退避 1000/2000/4000/8000/16000），第 6 次 storm。
    for (const backoff of [1000, 2000, 4000, 8000, 16000]) {
      child.emitExit(1);
      h.clock.advance(backoff);
      h.host.tick();
      const next = h.spawned[h.spawned.length - 1]?.child;
      if (next === undefined) throw new Error("respawn missing");
      child = next;
    }
    expect(h.spawned).toHaveLength(6);

    child.emitExit(1);
    expect(h.host.playerStatus("alice")).toBe("quarantined");
    const last = h.hostEvents()[h.hostEvents().length - 1];
    expect(last?.status).toBe("quarantined");
    expect(last?.detail).toContain("storm");

    h.clock.advance(600_000);
    h.host.tick();
    expect(h.spawned).toHaveLength(6); // 隔离后不再拉起
  });

  it("quarantined 后允许显式重新 spawn（新租约，计数清零）", () => {
    const h = makeHarness();
    let child = spawnRunning(h, "alice");
    for (const backoff of [1000, 2000, 4000, 8000, 16000]) {
      child.emitExit(1);
      h.clock.advance(backoff);
      h.host.tick();
      const next = h.spawned[h.spawned.length - 1]?.child;
      if (next === undefined) throw new Error("respawn missing");
      child = next;
    }
    child.emitExit(1);
    expect(h.host.playerStatus("alice")).toBe("quarantined");

    h.sendCmd(spawnCmd("alice"));
    expect(h.spawned).toHaveLength(7);
    expect(h.host.playerStatus("alice")).toBe("starting");
  });
});

// ── 心跳监控 ──────────────────────────────────────────

describe("runtime-host heartbeat watchdog", () => {
  it("按时心跳不误杀；停跳超 15s 判假死 → 强杀 → 走 crash 重启路径", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");

    // 每 5s 一跳，共 4 轮：不应误杀。
    for (let i = 0; i < 4; i++) {
      h.clock.advance(5000);
      child.emitMessage(childEnvelope(h.clock, "telemetry", heartbeatPayload));
      h.host.tick();
    }
    expect(child.killed).toBe(false);

    // 停跳 15001ms → 假死。
    h.clock.advance(15_001);
    h.host.tick();
    expect(child.killed).toBe(true);
    expect(h.host.playerStatus("alice")).toBe("restarting");
    const crashed = h.hostEvents().find((e) => e.status === "crashed");
    expect(crashed?.detail).toContain("heartbeat");

    // 退避到期后 respawn。
    h.clock.advance(1000);
    h.host.tick();
    expect(h.spawned).toHaveLength(2);
  });

  it("15s 边界内（恰好 15000ms）不判假死", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    h.clock.advance(15_000);
    h.host.tick();
    expect(child.killed).toBe(false);
    expect(h.host.playerStatus("alice")).toBe("running");
  });
});

// ── 非法消息容错 ──────────────────────────────────────

describe("runtime-host malformed input", () => {
  it("父链路非法消息（非 Envelope / 未知命令）记日志丢弃，不炸", () => {
    const h = makeHarness();
    spawnRunning(h, "alice");
    const before = h.spawned.length;

    h.fromParent({ garbage: true });
    h.fromParent("not json at all {{{");
    h.fromParent(null);
    h.fromParent(
      makeEnvelope("command", { op: "host.unknown" }, { clock: h.clock, idGen: () => "bad-1" }),
    );

    expect(h.spawned).toHaveLength(before);
    expect(h.logs.some((l) => l.event === "host.parent-message.invalid")).toBe(true);
    expect(h.logs.some((l) => l.event === "host.command.invalid")).toBe(true);
  });

  it("子进程非法消息（非 Envelope / 坏 handshake payload）丢弃：不转发、不改状态", () => {
    const h = makeHarness();
    h.sendCmd(spawnCmd("alice"));
    const child = h.spawned[0]?.child;
    const before = h.upstream.length;

    child?.emitMessage({ nonsense: 1 });
    child?.emitMessage(childEnvelope(h.clock, "handshake", { op: "handshake" })); // 缺字段
    child?.emitMessage(childEnvelope(h.clock, "telemetry", { op: "heartbeat" })); // 缺 health

    expect(h.upstream.length).toBe(before); // 全部被丢弃，无 FromPlayer 上行
    expect(h.host.playerStatus("alice")).toBe("starting"); // 未被坏 handshake 转 running
    expect(h.logs.some((l) => l.event === "host.child-message.invalid")).toBe(true);
    expect(h.logs.some((l) => l.event === "host.child-handshake.invalid")).toBe(true);
    expect(h.logs.some((l) => l.event === "host.child-telemetry.invalid")).toBe(true);
  });
});

// ── host.restart 命令 ─────────────────────────────────

describe("runtime-host restart command", () => {
  it("host.restart：优雅停止后立即 respawn（不计入崩溃退避）", () => {
    const h = makeHarness();
    const child = spawnRunning(h, "alice");
    h.sendCmd({ op: "host.restart", playerId: "alice" });

    expect(child.sent.map((e) => e.payload)).toContainEqual({ op: "lifecycle", action: "stop" });
    child.emitExit(0);
    expect(h.spawned).toHaveLength(2); // 立即 respawn
    const seq = h.statusSeq("alice");
    expect(seq).toEqual(["starting", "running", "restarting", "starting"]);
  });
});
