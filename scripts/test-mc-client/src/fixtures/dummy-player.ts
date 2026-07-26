/**
 * F-10 探针子进程（测试资产）：最小 player-runtime 仿真——启动即发 handshake，
 * 之后每秒发一条 heartbeat 遥测；收到 lifecycle stop 命令后 exit(0)。
 * 故意不 import 任何包（含 @voxmind/protocol）：用裸 JSON 构造 Envelope，
 * 同时验证协议 schema 接受纯 JSON 线格式。被 runtime-host 经 fork+tsx 直跑。
 */
export {}; // 声明为模块：避免与其他脚本型 fixture 的顶层变量在全局作用域冲突

interface RawEnvelope {
  v: number;
  id: string;
  ts: number;
  kind: string;
  payload: Record<string, unknown>;
}

const send = process.send?.bind(process);
if (send === undefined) {
  // 无 IPC 通道（被直接运行）：本 fixture 只允许被 fork。
  process.exit(2);
}

const playerId: string = process.env["VOXMIND_PLAYER_ID"] ?? "dummy";
let seq = 0;
const envelope = (kind: string, payload: Record<string, unknown>): RawEnvelope => ({
  v: 1,
  id: `dummy-${process.pid}-${++seq}`,
  ts: Date.now(),
  kind,
  payload,
});

send(
  envelope("handshake", {
    op: "handshake",
    v: 1,
    role: "player-runtime",
    appVersion: "probe-fixture",
    playerId,
  }),
);

const heartbeatTimer = setInterval(() => {
  send(
    envelope("telemetry", {
      op: "heartbeat",
      health: { liveness: true, readiness: true, state: "probe" },
    }),
  );
}, 1000);

process.on("message", (raw: unknown) => {
  const env = raw as { kind?: string; payload?: { op?: string; action?: string } };
  if (env.kind === "command" && env.payload?.op === "lifecycle" && env.payload.action === "stop") {
    clearInterval(heartbeatTimer);
    process.exit(0);
  }
});

// 兜底：2 分钟未被管理则自杀（非 0），避免探针失败时进程泄漏。
setTimeout(() => process.exit(1), 120_000);
