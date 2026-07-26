/**
 * Player Runtime 进程入口（Wave E 实现）。
 * 职责：组装 L0–L7（见 docs/02 · 2.5），经 IPC 与 runtime-host 通信（protocol Envelope），
 * 有序启动（9.9）：Config → 持久层 → 检查点 → KB → 连 MC → 看门狗 → 首轮恢复决策。
 * 环境入参（由 runtime-host 传递）：VOXMIND_PLAYER_ID / VOXMIND_PLAYER_DIR + 配置层。
 * 模型调用经内部协议转发给控制面集中 Gateway（8.3.1）；本进程不持有 API Key。
 * @doc docs/02-architecture.md#25-单个-player-runtime-内部分层
 */
export {};

if (process.env["VOXMIND_PLAYER_ID"] !== undefined) {
  // Wave E: bootstrap here
  throw new Error("not implemented: Wave E player-runtime");
}
