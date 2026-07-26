/**
 * 恢复阶梯（docs/09 §9.5 / §9.5.1）：
 *  - generic 类信号：每次 escalate() 在当前梯位执行一次动作——L1（maxL1Attempts 次，默认 2）
 *    → L2（1 次）→ L3（requestRestart）；某级动作成功（Result ok）即重置计数并返回该级 outcome；
 *    L3 请求送达后同样重置（重启后从头计）。
 *  - model-layer 类信号：不进 L1–L3（不动计数），直接 enterModelSafeMode 并返回
 *    { level: 'safe-mode', ok: true }；inSafeMode()/exitSafeMode() 管理安全模式状态。
 *  - L4 隔离由控制面依据 RestartTracker 的 storm 判定执行，阶梯本身不调用 quarantine。
 */
import type { ILogger, Result } from "@voxmind/core";
import { noopLogger, toDomainError } from "@voxmind/core";
import type {
  IRecoveryLadder,
  RecoveryActions,
  RecoveryLevel,
  RecoveryOutcome,
  StuckSignal,
} from "./contracts";

export function createRecoveryLadder(opts: {
  actions: RecoveryActions;
  logger?: ILogger;
  maxL1Attempts?: number;
}): IRecoveryLadder {
  const { actions } = opts;
  const logger = opts.logger ?? noopLogger;
  const maxL1Attempts = opts.maxL1Attempts ?? 2;

  let l1Attempts = 0;
  let l2Attempts = 0;
  let safeMode = false;

  const resetCounters = (): void => {
    l1Attempts = 0;
    l2Attempts = 0;
  };

  const outcome = (level: RecoveryLevel, ok: boolean, detail?: string): RecoveryOutcome => ({
    level,
    ok,
    ...(detail !== undefined ? { detail } : {}),
  });

  const attempt = async (
    level: "L1" | "L2",
    fn: (s: StuckSignal) => Promise<Result<void>>,
    signal: StuckSignal,
  ): Promise<RecoveryOutcome> => {
    let r: Result<void>;
    try {
      r = await fn(signal);
    } catch (e) {
      // 恢复动作按契约应返回 Result；throw 属意外，在边界归一化为失败。
      r = { ok: false, error: toDomainError(e, "reliability.recovery_action_threw") };
    }
    if (r.ok) {
      logger.info("recovery.level_succeeded", { level, kind: signal.kind });
      resetCounters();
      return outcome(level, true);
    }
    if (level === "L1") l1Attempts++;
    else l2Attempts++;
    logger.warn("recovery.level_failed", {
      level,
      kind: signal.kind,
      attempts: level === "L1" ? l1Attempts : l2Attempts,
      error: r.error.message,
    });
    return outcome(level, false, r.error.message);
  };

  return {
    async escalate(signal) {
      if (signal.class === "model-layer") {
        // 9.5.1：模型层故障走确定性安全模式，不消耗 L1–L3 计数。
        safeMode = true;
        logger.warn("recovery.enter_safe_mode", { kind: signal.kind, detail: signal.detail });
        try {
          await actions.enterModelSafeMode(signal);
        } catch (e) {
          const de = toDomainError(e, "reliability.enter_safe_mode_failed");
          logger.error("recovery.enter_safe_mode_failed", { error: de.message });
          return outcome("safe-mode", false, de.message);
        }
        return outcome("safe-mode", true);
      }

      if (l1Attempts < maxL1Attempts) {
        logger.info("recovery.escalate", { level: "L1", attempt: l1Attempts + 1, kind: signal.kind });
        return attempt("L1", (s) => actions.softRecover(s), signal);
      }
      if (l2Attempts < 1) {
        logger.info("recovery.escalate", { level: "L2", kind: signal.kind });
        return attempt("L2", (s) => actions.sessionReset(s), signal);
      }

      logger.warn("recovery.escalate", { level: "L3", kind: signal.kind, detail: signal.detail });
      try {
        await actions.requestRestart(`recovery-ladder L3 (${signal.kind}): ${signal.detail}`);
      } catch (e) {
        // 请求未送达：不重置计数，下次 escalate 仍在 L3 重试。
        const de = toDomainError(e, "reliability.restart_request_failed");
        logger.error("recovery.restart_request_failed", { error: de.message });
        return outcome("L3", false, de.message);
      }
      logger.info("recovery.restart_requested", { kind: signal.kind });
      resetCounters();
      return outcome("L3", true, "restart requested");
    },
    inSafeMode: () => safeMode,
    exitSafeMode() {
      if (!safeMode) return;
      safeMode = false;
      logger.info("recovery.exit_safe_mode", {});
    },
  };
}
