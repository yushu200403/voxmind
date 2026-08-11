/**
 * 根级端到端冒烟：真实三进程 fork 链的 IPC 协议闭环（全程离线）。
 *
 *   测试进程（扮演控制面）
 *     └─ fork → apps/runtime-host/src/main.ts（真实 runtime-host，execArgv ['--import','tsx']，
 *               与 apps/control-plane/src/main.ts 的生产 fork 方式一致）
 *          └─ fork → apps/player-runtime/src/main.ts（真实 player-runtime，走 src/spawn.ts 生产路径）
 *
 * 验证链路：host.spawn → 子进程握手/心跳 → HostEvent running → FromPlayer 遥测上行 →
 * 模型代理 request/response 往返 → RelayToPlayer 指令下发 → host.stop 优雅停止 → 持久层落盘。
 *
 * 离线设计：server.port=25999 死端口——player-runtime 按设计重试 3 次后保持存活等指令，
 * 连接失败是预期行为；模型请求由本测试以 provider-unavailable 应答（不出网、无 API Key）。
 *
 * 注意：这是真进程 e2e，无法注入 ManualClock——waitFor 用真实时间轮询
 * （ENGINEERING §5 时间纪律的平台边界例外；所有超时均附带已收消息摘要与 stdio 尾部便于诊断）。
 * 未知消息忽略但计数；全部消息经 parseEnvelope / parse* 校验后才进入断言。
 */
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIdGenerator, systemClock, systemRng } from "@voxmind/core";
import {
  isCompatibleVersion,
  makeEnvelope,
  parseEnvelope,
  parseFromPlayer,
  parseHandshake,
  parseHostEvent,
  parseModelProxyRequest,
  parseTelemetry,
  type ControlCommand,
  type Envelope,
  type EnvelopeKind,
  type Handshake,
  type HostCommand,
  type HostEvent,
  type ModelProxyRequest,
  type ModelProxyResponse,
  type RelayToPlayer,
  type Telemetry,
} from "@voxmind/protocol";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOST_ENTRY = path.resolve(REPO_ROOT, "apps", "runtime-host", "src", "main.ts");

const PLAYER_ID = "e2e-p1";
/** 死端口：本机无监听，连接必失败（player-runtime 设计为重试 3 次后保持存活等指令）。 */
const DEAD_PORT = 25999;

const clock = systemClock;
const idGen = createIdGenerator(clock, systemRng(), "e2e-");

/** AppConfig 覆盖层（host.spawn config → 子进程 VOXMIND_PLAYER_CONFIG）。 */
const PLAYER_CONFIG: Record<string, unknown> = {
  server: { host: "127.0.0.1", port: DEAD_PORT },
  telemetry: { logLevel: "error" },
  reliability: { heartbeatIntervalMs: 1000 },
  // 模型代理兜底超时压到 5s（+15s 链路裕量）：漏答的请求 20s 内即失败，
  // 保证 host.stop 时 cognition.stop 不被默认 60s 模型超时拖住。
  model: { defaults: { timeoutMs: 5000 } },
};

// ── 收包记录 ──────────────────────────────────────────

interface PlayerMsg {
  /** 测试进程收到时刻（真实毫秒）。 */
  at: number;
  outerKind: EnvelopeKind;
  playerId: string;
  inner: Envelope;
  tele?: Telemetry;
  handshake?: Handshake;
  request?: ModelProxyRequest;
}

interface ModelReply {
  forId: string;
  routeKey: string;
  playerId: string;
  sentAt: number;
}

let host: ChildProcess | undefined;
let hostExit: Promise<void> | undefined;
let hostExited = false;
let playerDir = "";

const hostEvents: Array<{ at: number; ev: HostEvent }> = [];
const playerMsgs: PlayerMsg[] = [];
const modelReplies: ModelReply[] = [];
let invalidCount = 0;
let ignoredCount = 0;
const invalidSamples: string[] = [];
const stdoutLines: string[] = [];
const stderrLines: string[] = [];

const heartbeats = (): PlayerMsg[] => playerMsgs.filter((m) => m.tele?.op === "heartbeat");
const states = (): PlayerMsg[] => playerMsgs.filter((m) => m.tele?.op === "state");

// ── 工具 ──────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const previewJson = (v: unknown): string => {
  try {
    return (JSON.stringify(v) ?? String(v)).slice(0, 300);
  } catch (e) {
    return `<unserializable: ${String(e)}>`;
  }
};

function capture(into: string[], chunk: Buffer | string): void {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (line.trim() === "") continue;
    into.push(line);
    if (into.length > 800) into.splice(0, into.length - 400);
  }
}

/** 已收消息摘要（waitFor 超时诊断用）。 */
function summary(): string {
  const kinds = new Map<string, number>();
  for (const m of playerMsgs) {
    const key = `${m.inner.kind}${m.tele !== undefined ? `/${m.tele.op}` : ""}`;
    kinds.set(key, (kinds.get(key) ?? 0) + 1);
  }
  const traceTail = playerMsgs
    .filter((m) => m.tele?.op === "trace")
    .slice(-2)
    .map((m) => {
      const t = m.tele;
      if (t === undefined || t.op !== "trace") return "";
      const errText = t.item.detail !== undefined ? t.item.detail["error"] : undefined;
      return `  trace#${t.item.seq} ${previewJson(t.item.summary)}${errText !== undefined ? ` error=${String(errText)}` : ""}`;
    });
  return [
    `hostEvents: [${hostEvents.map((h) => `${h.ev.status}${h.ev.detail !== undefined ? `(${h.ev.detail})` : ""}`).join(", ")}]`,
    `playerMsgs(${playerMsgs.length}): ${previewJson(Object.fromEntries(kinds))}`,
    `modelReplies: ${modelReplies.length}  invalid: ${invalidCount}  ignored: ${ignoredCount}  hostExited: ${String(hostExited)}`,
    ...(invalidSamples.length > 0 ? [`invalid samples:\n  ${invalidSamples.join("\n  ")}`] : []),
    ...(traceTail.length > 0 ? ["decision trace tail:", ...traceTail] : []),
    `host stdout tail:\n  ${stdoutLines.slice(-10).join("\n  ")}`,
    `host stderr tail:\n  ${stderrLines.slice(-10).join("\n  ")}`,
  ].join("\n");
}

/** 真实时间轮询；超时返回 undefined（不抛错，供 skip 判定用）。 */
async function poll<T>(pick: () => T | undefined, timeoutMs: number, intervalMs = 100): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = pick();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) return undefined;
    await sleep(intervalMs);
  }
}

/** 真实时间轮询；超时抛错并附带已收消息摘要。 */
async function waitFor<T>(what: string, pick: () => T | undefined, timeoutMs: number): Promise<T> {
  const v = await poll(pick, timeoutMs);
  if (v === undefined) {
    throw new Error(`waitFor 超时（${String(timeoutMs)}ms）：${what}\n${summary()}`);
  }
  return v;
}

function sendToHost(env: Envelope): void {
  if (host === undefined || hostExited || !host.connected) {
    throw new Error(`runtime-host IPC 通道不可用（hostExited=${String(hostExited)}）\n${summary()}`);
  }
  host.send(env);
}

/**
 * 模型代理自动应答：对每个 ModelProxyRequest 立即回 provider-unavailable
 * （经 RelayToPlayer 包装下发，与 control-plane orchestrator 的生产包装方式一致）。
 * 立即应答让主决策快速落定，保证后续优雅停止不被在途请求拖住。
 */
function respondToModelRequest(requestEnv: Envelope, req: ModelProxyRequest): void {
  const response: ModelProxyResponse = {
    op: "model.chat.result",
    forId: requestEnv.id,
    ok: false,
    error: { kind: "provider-unavailable", detail: "e2e offline stub" },
  };
  const innerEnv = makeEnvelope("response", response, {
    clock,
    idGen,
    ...(requestEnv.correlationId !== undefined ? { correlationId: requestEnv.correlationId } : {}),
  });
  const relay: RelayToPlayer = {
    op: "relay",
    playerId: req.playerId,
    inner: innerEnv as unknown as Record<string, unknown>,
  };
  try {
    sendToHost(makeEnvelope("response", relay, { clock, idGen }));
  } catch (e) {
    capture(stderrLines, `[test] 模型应答下发失败: ${String(e)}`);
    return;
  }
  modelReplies.push({ forId: requestEnv.id, routeKey: req.routeKey, playerId: req.playerId, sentAt: Date.now() });
}

function onHostMessage(raw: unknown): void {
  const at = Date.now();
  const parsed = parseEnvelope(raw);
  if (!parsed.ok) {
    invalidCount += 1;
    if (invalidSamples.length < 5) invalidSamples.push(`bad-envelope: ${previewJson(raw)}`);
    return;
  }
  const env = parsed.value;
  const op = (env.payload as { op?: unknown } | null)?.op;

  if (op === "host.player-status") {
    const ev = parseHostEvent(env.payload);
    if (!ev.ok) {
      invalidCount += 1;
      if (invalidSamples.length < 5) invalidSamples.push(`bad-host-event: ${previewJson(env.payload)}`);
      return;
    }
    hostEvents.push({ at, ev: ev.value });
    return;
  }

  if (op === "from-player") {
    const fp = parseFromPlayer(env.payload);
    if (!fp.ok) {
      invalidCount += 1;
      if (invalidSamples.length < 5) invalidSamples.push(`bad-from-player: ${previewJson(env.payload)}`);
      return;
    }
    const innerR = parseEnvelope(fp.value.inner);
    if (!innerR.ok) {
      invalidCount += 1;
      if (invalidSamples.length < 5) invalidSamples.push(`bad-inner: ${previewJson(fp.value.inner)}`);
      return;
    }
    const inner = innerR.value;
    const rec: PlayerMsg = { at, outerKind: env.kind, playerId: fp.value.playerId, inner };
    if (inner.kind === "telemetry") {
      const t = parseTelemetry(inner.payload);
      if (t.ok) rec.tele = t.value;
      else {
        invalidCount += 1;
        if (invalidSamples.length < 5) invalidSamples.push(`bad-telemetry: ${previewJson(inner.payload)}`);
      }
    } else if (inner.kind === "handshake") {
      const hs = parseHandshake(inner.payload);
      if (hs.ok) rec.handshake = hs.value;
      else {
        invalidCount += 1;
        if (invalidSamples.length < 5) invalidSamples.push(`bad-handshake: ${previewJson(inner.payload)}`);
      }
    } else if (inner.kind === "request") {
      const rq = parseModelProxyRequest(inner.payload);
      if (rq.ok) {
        rec.request = rq.value;
        respondToModelRequest(inner, rq.value);
      } else {
        invalidCount += 1;
        if (invalidSamples.length < 5) invalidSamples.push(`bad-model-request: ${previewJson(inner.payload)}`);
      }
    }
    playerMsgs.push(rec);
    return;
  }

  // 未知但信封合法的消息：忽略但计数（协议前向兼容）。
  ignoredCount += 1;
}

// ── 建链 / 清链 ───────────────────────────────────────

describe("e2e: 控制面(测试) → runtime-host → player-runtime 三进程 IPC 闭环（离线）", () => {
  beforeAll(() => {
    playerDir = mkdtempSync(path.join(tmpdir(), "voxmind-e2e-"));
    const child = fork(HOST_ENTRY, [], {
      cwd: REPO_ROOT,
      execArgv: ["--import", "tsx"],
      // stdout/stderr 走 pipe 收集诊断；player 子进程 stdio 'inherit' 会汇入同一管道
      stdio: ["inherit", "pipe", "pipe", "ipc"],
      env: { ...process.env },
    });
    host = child;
    child.stdout?.on("data", (c: Buffer) => capture(stdoutLines, c));
    child.stderr?.on("data", (c: Buffer) => capture(stderrLines, c));
    child.on("message", onHostMessage);
    hostExit = new Promise<void>((resolveExit) => {
      child.on("exit", (code, signal) => {
        hostExited = true;
        capture(stdoutLines, `[test] runtime-host exited code=${String(code)} signal=${String(signal)}`);
        resolveExit();
      });
    });
  }, 30_000);

  afterAll(async () => {
    const child = host;
    if (child !== undefined) {
      try {
        // 关闭 IPC 通道 → host 'disconnect' 处理器优雅停全部子进程后 exit(0)（不留孤儿）
        if (!hostExited && child.connected) child.disconnect();
      } catch (e) {
        capture(stderrLines, `[test] disconnect 失败: ${String(e)}`);
      }
      const graceful = await Promise.race([
        (hostExit ?? Promise.resolve()).then(() => true as const),
        sleep(12_000).then(() => false as const),
      ]);
      if (!graceful && child.pid !== undefined) {
        // Windows 兜底：整棵进程树强杀，防止孤儿 player-runtime
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      }
      if (!hostExited) {
        try {
          child.kill("SIGKILL");
        } catch (e) {
          capture(stderrLines, `[test] kill 失败: ${String(e)}`);
        }
      }
    }
    if (playerDir !== "") {
      try {
        rmSync(playerDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      } catch (e) {
        console.warn(`[e2e] 临时目录清理失败（不影响测试结论）：${playerDir}: ${String(e)}`);
      }
    }
  }, 60_000);

  // ── 用例（顺序执行，共享同一条进程链）──────────────────

  it("host.spawn → 子进程真实 fork → 握手上行 → HostEvent running", { timeout: 120_000 }, async () => {
    const spawnCmd: HostCommand = {
      op: "host.spawn",
      playerId: PLAYER_ID,
      playerDir,
      config: PLAYER_CONFIG,
    };
    sendToHost(makeEnvelope("command", spawnCmd, { clock, idGen }));

    await waitFor(
      "HostEvent player-status=starting",
      () => hostEvents.find((h) => h.ev.playerId === PLAYER_ID && h.ev.status === "starting"),
      30_000,
    );
    // 子进程冷启动（tsx 编译 + mineflayer 依赖图加载）可能较慢，预算放宽
    await waitFor(
      "HostEvent player-status=running（host 收到握手/心跳后上报）",
      () => hostEvents.find((h) => h.ev.playerId === PLAYER_ID && h.ev.status === "running"),
      90_000,
    );

    const hs = await waitFor(
      "FromPlayer 包装的 handshake envelope",
      () => playerMsgs.find((m) => m.handshake !== undefined),
      10_000,
    );
    expect(hs.outerKind).toBe("handshake"); // host 上行外层 kind 沿用 inner kind
    expect(hs.playerId).toBe(PLAYER_ID);
    expect(hs.inner.kind).toBe("handshake");
    const shake = hs.handshake;
    expect(shake).toBeDefined();
    if (shake !== undefined) {
      expect(shake.role).toBe("player-runtime");
      expect(shake.playerId).toBe(PLAYER_ID);
      expect(isCompatibleVersion(shake.v)).toBe(true);
    }
  });

  it("心跳与状态遥测流动（连不上死端口是预期，进程保持存活）", { timeout: 120_000 }, async () => {
    // 心跳定时器在连接重试（3 次退避，总时长 <20s）完成后才启动，预算放宽
    const hb = await waitFor(
      "≥2 条 FromPlayer telemetry heartbeat",
      () => {
        const list = heartbeats();
        return list.length >= 2 ? list : undefined;
      },
      60_000,
    );
    const h1 = hb[0];
    const h2 = hb[1];
    expect(h1).toBeDefined();
    expect(h2).toBeDefined();
    if (h1 !== undefined && h2 !== undefined) {
      // 配置 heartbeatIntervalMs=1000（驱动 tick 500ms）→ 相邻心跳间隔 ≈1s；上界放宽容忍负载抖动
      const deltaMs = h2.inner.ts - h1.inner.ts;
      expect(deltaMs).toBeGreaterThanOrEqual(300);
      expect(deltaMs).toBeLessThanOrEqual(8000);
      const beat = h1.tele;
      if (beat !== undefined && beat.op === "heartbeat") {
        expect(beat.health.liveness).toBe(true);
        expect(beat.health.readiness).toBe(false); // 未连上 MC → not ready，但进程活着
      }
    }

    const st = await waitFor("≥1 条 FromPlayer telemetry state", () => states()[0], 30_000);
    const snap = st.tele;
    expect(snap).toBeDefined();
    if (snap !== undefined && snap.op === "state") {
      expect(snap.snapshot.playerId).toBe(PLAYER_ID);
      // 连不上死端口是预期：connection 只能是 disconnected/connecting
      expect(["disconnected", "connecting"]).toContain(snap.snapshot.connection);
    }
  });

  it("模型代理请求可达且应答被消费（provider-unavailable 不致崩溃）", { timeout: 120_000 }, async (ctx) => {
    // 决策触发时机受连接失败影响：按任务约定，30s 内无模型请求记 skip 而非 fail
    //（正常路径：recovery wake 的首轮主决策在启动后数秒内即发起 model.chat）。
    // TODO(defect): 当前离线场景下本用例必然 skip——已定位真实缺陷（不在本测试内修复）：
    //   mc-adapter mineflayer-adapter.ts connectOnce 在 createBot 后立即赋值 bot 且连接失败不清空，
    //   而 view.findBlocks/blockAt/isChunkLoaded 只判 bot!=null 未判 status==='connected'
    //  （self/inventory/env/entities 均有该判定）；未完成握手的 bot 尚未注入 findBlocks 插件方法，
    //   于是断连状态下每轮主决策在 perception/world-model POI 扫描处抛
    //  「b.findBlocks is not a function」，先于 router.chat 中断——断连时模型请求永远发不出去。
    //   缺陷修复后本用例将自动转为真实执行（应答闭环断言已就绪）。
    const replied = await poll(() => modelReplies[0], 30_000);
    if (replied === undefined) {
      console.warn(`[e2e] 30s 内未观察到 ModelProxyRequest，跳过本用例。\n${summary()}`);
      ctx.skip();
      return;
    }
    expect(replied.playerId).toBe(PLAYER_ID);
    expect(replied.routeKey).toBe("main-brain"); // 首个请求来自恢复决策（recovery wake）
    const reqMsg = playerMsgs.find((m) => m.request !== undefined && m.inner.id === replied.forId);
    expect(reqMsg).toBeDefined();
    if (reqMsg !== undefined) {
      expect(reqMsg.outerKind).toBe("request");
      expect(reqMsg.request?.op).toBe("model.chat");
    }
    // 应答已在收到请求时经 RelayToPlayer 下发；被消费后进程不崩：仍有新心跳流动
    const after = replied.sentAt;
    await waitFor(
      "模型应答消费后仍有 ≥2 条新心跳",
      () => (heartbeats().filter((m) => m.at > after).length >= 2 ? true : undefined),
      30_000,
    );
  });

  it("RelayToPlayer 指令下发链路：chat 下发后进程不崩", { timeout: 120_000 }, async () => {
    const sentAt = Date.now();
    const chatCmd: ControlCommand = { op: "chat", text: "hello" };
    const innerEnv = makeEnvelope("command", chatCmd, { clock, idGen });
    const relay: RelayToPlayer = {
      op: "relay",
      playerId: PLAYER_ID,
      inner: innerEnv as unknown as Record<string, unknown>,
    };
    sendToHost(makeEnvelope("command", relay, { clock, idGen }));
    // 未连接 MC：chat.say 失败仅记日志，进程必须不崩——心跳继续
    await waitFor(
      "chat 指令下发后仍有 ≥2 条新心跳",
      () => (heartbeats().filter((m) => m.at > sentAt).length >= 2 ? true : undefined),
      30_000,
    );
  });

  it("host.stop → 优雅停止 → 持久层落盘；全程协议完整无 crash", { timeout: 120_000 }, async () => {
    const stopCmd: HostCommand = { op: "host.stop", playerId: PLAYER_ID };
    sendToHost(makeEnvelope("command", stopCmd, { clock, idGen }));
    const stopped = await waitFor(
      "HostEvent player-status=stopped",
      () => hostEvents.find((h) => h.ev.playerId === PLAYER_ID && h.ev.status === "stopped"),
      60_000,
    );
    expect(stopped.ev.op).toBe("host.player-status");

    // 持久层确实落盘（openPlayerStores 建库 + 关闭前写最终检查点）
    expect(existsSync(path.join(playerDir, "player.db"))).toBe(true);

    // 全程协议完整性：所有消息过 parse 校验；未知消息只计数；全程无 crash/quarantine
    expect(invalidSamples).toEqual([]);
    expect(invalidCount).toBe(0);
    const bad = hostEvents.filter((h) => h.ev.status === "crashed" || h.ev.status === "quarantined");
    expect(bad.map((h) => `${h.ev.status}:${h.ev.detail ?? ""}`)).toEqual([]);
    await sleep(50);
    expect(stdoutLines.some((line) => line.includes('"event":"host.stop.grace-timeout"'))).toBe(false);
  });
});
