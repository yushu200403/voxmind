/**
 * 实现聚合出口（stores.ts 式）：五个工厂分别实现于同目录内部文件，契约见 ./contracts.ts。
 *  - createWatchdog：喂狗超时判卡（注入 Clock；tick() 供测试手动驱动，start() 才用真定时器）；
 *  - createRecoveryLadder：L1→L2→L3 逐级升级 + model-layer 安全模式分支（9.5/9.5.1）；
 *  - createCheckpointStore：包装 persistence.CheckpointRepo（JSON blob + schemaVersion 门槛）；
 *  - createRestartTracker：滑动窗口重启计数 + 指数退避 + 风暴判定；
 *  - createHealth：liveness/readiness/state 容器。
 * @doc docs/09-reliability.md
 */
export { createWatchdog } from "./watchdog";
export { createRecoveryLadder } from "./recovery-ladder";
export { createCheckpointStore } from "./checkpoint-store";
export { createRestartTracker } from "./restart-tracker";
export { createHealth } from "./health";
