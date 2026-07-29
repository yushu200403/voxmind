interface SkillFailureClassification {
  schedulingCancellation: boolean;
  detail: string;
  evidenceNote: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const CANCELLATION_PATTERN = /(?:aborted|cancelled|canceled|preempted|pathstopped|stopall|abortsignal)/i;

export function classifySkillInterruption(payload: unknown): SkillFailureClassification {
  const record = asRecord(payload);
  const reason = asRecord(record["reason"]);
  const abortReason = text(record["abortReason"]);
  const detail = [text(reason["detail"]), text(reason["kind"]), abortReason].filter((part) => part !== "").join("；");
  const schedulingCancellation = CANCELLATION_PATTERN.test(detail);
  return {
    schedulingCancellation,
    detail: detail || "未提供详情",
    evidenceNote: schedulingCancellation
      ? "该结果属于调度、抢占或生命周期取消，不能作为碰撞、寻路或物理死锁证据"
      : "该结果是一次执行失败，仍需结合只读感知和后续独立结果判断原因",
  };
}
