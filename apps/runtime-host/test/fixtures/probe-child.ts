/**
 * fork 探针子进程（测试资产）：验证 fork + execArgv ['--import','tsx'] 能直跑 TS 并经 IPC 通信。
 * 行为模拟最小 player-runtime：启动即发 handshake Envelope，收到 lifecycle stop 命令后退出(0)。
 * 故意使用 TS-only 语法（interface/类型标注）确保确实经过 tsx 编译。
 */
interface MinimalEnvelope {
  v: number;
  id: string;
  ts: number;
  kind: string;
  payload: Record<string, unknown>;
}

const send = process.send?.bind(process);
if (send === undefined) {
  // 无 IPC 通道（直接运行）：探针只允许被 fork。
  process.exit(2);
}

const playerId: string = process.env["VOXMIND_PLAYER_ID"] ?? "probe";

const handshake: MinimalEnvelope = {
  v: 1,
  id: `probe-hs-${process.pid}`,
  ts: Date.now(),
  kind: "handshake",
  payload: { op: "handshake", v: 1, role: "player-runtime", appVersion: "probe", playerId },
};
send(handshake);

process.on("message", (raw: unknown) => {
  const env = raw as { kind?: string; payload?: { op?: string; action?: string } };
  if (env.kind === "command" && env.payload?.op === "lifecycle" && env.payload.action === "stop") {
    process.exit(0);
  }
});

// 兜底：45s 未收到 stop 自行退出（非 0），避免探针进程泄漏。
setTimeout(() => process.exit(1), 45_000);
