/**
 * 稳定性契约：卡死检测 / 恢复阶梯 / 检查点 / 重启退避 / 健康。
 * @doc docs/09-reliability.md#94-卡死检测stuck-detection
 * @doc docs/09-reliability.md#95-恢复阶梯recovery-ladder必须
 */
import type { Clock, Result, Unsub } from "@voxmind/core";

// ── 卡死检测（9.4）────────────────────────────────────
export type StuckSignalKind =
  | "no-movement"
  | "no-progress"
  | "decision-loop"
  | "event-stall"
  | "eventloop-lag"
  | "llm-failures"
  | "resource"
  | "heartbeat-missing";

export type StuckClass = "generic" | "model-layer";

export interface StuckSignal {
  kind: StuckSignalKind;
  detail: string;
  class: StuckClass;
}

export interface WatchdogSourceSpec {
  /** 喂狗来源名（如 'skill-progress' / 'perception-tick'）。 */
  source: string;
  /** 超过该毫秒未喂狗即判卡死。 */
  timeoutMs: number;
  kind: StuckSignalKind;
  class?: StuckClass;
}

export interface IWatchdog {
  arm(spec: WatchdogSourceSpec): void;
  disarm(source: string): void;
  feed(source: string): void;
  onStuck(cb: (s: StuckSignal) => void): Unsub;
  start(): void;
  stop(): void;
}

// ── 恢复阶梯（9.5）────────────────────────────────────
export type RecoveryLevel = "L1" | "L2" | "L3" | "L4" | "safe-mode";

export interface RecoveryOutcome {
  level: RecoveryLevel;
  ok: boolean;
  detail?: string;
}

/**
 * 各级恢复动作由 Runtime 注入（确定性代码）；阶梯只负责逐级升级与风暴熔断。
 * L3（进程重启）与 L4（隔离告警）由上层（runtime-host/控制面）执行，这里通过回调请求。
 */
export interface RecoveryActions {
  /** L1 确定性软恢复：停止当前动作、重观测、有界重试。 */
  softRecover(signal: StuckSignal): Promise<Result<void>>;
  /** L2 会话重置：清工作记忆、从检查点重建、重连。 */
  sessionReset(signal: StuckSignal): Promise<Result<void>>;
  /** 请求 L3 进程重启（上抛给监督者；resolve 表示请求已送达）。 */
  requestRestart(reason: string): Promise<void>;
  /** L4 隔离与告警。 */
  quarantine(reason: string): Promise<void>;
  /** 模型层安全模式（9.5.1）：停调用、保守自保、退避探测。 */
  enterModelSafeMode(signal: StuckSignal): Promise<void>;
}

export interface IRecoveryLadder {
  escalate(signal: StuckSignal): Promise<RecoveryOutcome>;
  /** 当前是否处于模型层安全模式。 */
  inSafeMode(): boolean;
  /** 模型层恢复探测成功后调用，退出安全模式。 */
  exitSafeMode(): void;
}

// ── 检查点（9.8 / 06.5.1）─────────────────────────────
export interface Checkpoint {
  schemaVersion: number;
  playerId: string;
  goalStack: unknown;
  standingOrders: string[];
  beliefsDigest: unknown;
  memoryCursor: unknown;
  persona: unknown;
  inFlight: unknown;
  ts: number;
}

export const CHECKPOINT_SCHEMA_VERSION = 1;

export interface ICheckpointStore {
  save(cp: Checkpoint): Promise<Result<string>>;
  latest(): Promise<Checkpoint | null>;
}

// ── 重启退避与风暴熔断（9.5 L3/L4）────────────────────
export interface RestartTrackerOpts {
  clock: Clock;
  windowMs: number;
  maxRestartsInWindow: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export interface IRestartTracker {
  /** 记录一次重启，返回下一次允许重启的退避毫秒；'storm' 表示应升 L4。 */
  record(): { verdict: "ok" | "storm"; nextBackoffMs: number };
  reset(): void;
}

// ── 健康（9.7）────────────────────────────────────────
export interface HealthReport {
  liveness: boolean;
  readiness: boolean;
  state: string;
  detail?: Record<string, unknown>;
}

export interface IHealth {
  report(): HealthReport;
  setReady(ready: boolean): void;
  setState(state: string, detail?: Record<string, unknown>): void;
}
