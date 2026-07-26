import { describe, expect, it } from "vitest";
import { collectingLogger, domainError, err, ok } from "@voxmind/core";
import type { LogContext, LogLevel, Result } from "@voxmind/core";
import { createRecoveryLadder } from "@voxmind/reliability";
import type { RecoveryActions, StuckSignal } from "@voxmind/reliability";

const genericSignal: StuckSignal = { kind: "no-progress", detail: "skill stalled", class: "generic" };
const modelSignal: StuckSignal = { kind: "llm-failures", detail: "provider down", class: "model-layer" };

/** 假 actions：记录调用序列；soft/session 按队列出结果，队列耗尽后一律失败。 */
function makeFakeActions(behavior: { soft?: boolean[]; session?: boolean[] } = {}) {
  const calls: string[] = [];
  const safeModeSignals: StuckSignal[] = [];
  const restartReasons: string[] = [];
  const softQueue = [...(behavior.soft ?? [])];
  const sessionQueue = [...(behavior.session ?? [])];
  const toResult = (v: boolean | undefined): Result<void> =>
    v === true ? ok(undefined) : err(domainError("recovery.failed", "action failed", { retryable: true }));
  const actions: RecoveryActions = {
    softRecover: async () => {
      calls.push("softRecover");
      return toResult(softQueue.shift());
    },
    sessionReset: async () => {
      calls.push("sessionReset");
      return toResult(sessionQueue.shift());
    },
    requestRestart: async (reason) => {
      calls.push("requestRestart");
      restartReasons.push(reason);
    },
    quarantine: async () => {
      calls.push("quarantine");
    },
    enterModelSafeMode: async (s) => {
      calls.push("enterModelSafeMode");
      safeModeSignals.push(s);
    },
  };
  return { calls, actions, safeModeSignals, restartReasons };
}

describe("createRecoveryLadder", () => {
  it("escalates L1 x2 -> L2 -> L3 requestRestart when everything fails, then resets", async () => {
    const { calls, actions, restartReasons } = makeFakeActions();
    const ladder = createRecoveryLadder({ actions });

    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L1", ok: false });
    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L1", ok: false });
    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L2", ok: false });
    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L3", ok: true });
    expect(calls).toEqual(["softRecover", "softRecover", "sessionReset", "requestRestart"]);
    expect(restartReasons[0]).toContain("no-progress");

    // L3 请求送达后计数重置，下一个信号从 L1 重来
    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L1", ok: false });
  });

  it("a successful L1 resets the counter (no creep toward L2)", async () => {
    const { calls, actions } = makeFakeActions({ soft: [false, true] });
    const ladder = createRecoveryLadder({ actions });

    expect(await ladder.escalate(genericSignal)).toMatchObject({ level: "L1", ok: false });
    expect(await ladder.escalate(genericSignal)).toEqual({ level: "L1", ok: true });
    // 计数已重置：下一次仍是 L1（而非 L2）
    expect((await ladder.escalate(genericSignal)).level).toBe("L1");
    expect(calls.filter((c) => c === "sessionReset")).toHaveLength(0);
  });

  it("a successful L2 returns L2 outcome and resets to L1", async () => {
    const { actions } = makeFakeActions({ session: [true] });
    const ladder = createRecoveryLadder({ actions });

    await ladder.escalate(genericSignal); // L1 fail 1
    await ladder.escalate(genericSignal); // L1 fail 2
    expect(await ladder.escalate(genericSignal)).toEqual({ level: "L2", ok: true });
    expect((await ladder.escalate(genericSignal)).level).toBe("L1");
  });

  it("respects maxL1Attempts option", async () => {
    const { actions } = makeFakeActions();
    const ladder = createRecoveryLadder({ actions, maxL1Attempts: 1 });

    expect((await ladder.escalate(genericSignal)).level).toBe("L1");
    expect((await ladder.escalate(genericSignal)).level).toBe("L2");
  });

  it("model-layer signal goes straight to safe mode with the original signal", async () => {
    const { calls, actions, safeModeSignals } = makeFakeActions();
    const ladder = createRecoveryLadder({ actions });

    expect(ladder.inSafeMode()).toBe(false);
    expect(await ladder.escalate(modelSignal)).toEqual({ level: "safe-mode", ok: true });
    expect(calls).toEqual(["enterModelSafeMode"]);
    expect(safeModeSignals[0]).toEqual(modelSignal);
    expect(ladder.inSafeMode()).toBe(true);

    ladder.exitSafeMode();
    expect(ladder.inSafeMode()).toBe(false);
  });

  it("model-layer signals do not consume L1-L3 counters", async () => {
    const { calls, actions } = makeFakeActions();
    const ladder = createRecoveryLadder({ actions });

    await ladder.escalate(genericSignal); // L1 attempt 1 (fail)
    await ladder.escalate(modelSignal); // safe-mode，不动计数
    expect((await ladder.escalate(genericSignal)).level).toBe("L1"); // 仍是 L1 attempt 2
    expect((await ladder.escalate(genericSignal)).level).toBe("L2");
    expect(calls).toEqual(["softRecover", "enterModelSafeMode", "softRecover", "sessionReset"]);
  });

  it("treats a throwing recovery action as a failed attempt (no crash)", async () => {
    const { actions } = makeFakeActions();
    actions.softRecover = async () => {
      throw new Error("unexpected boom");
    };
    const ladder = createRecoveryLadder({ actions, maxL1Attempts: 1 });

    const o = await ladder.escalate(genericSignal);
    expect(o.ok).toBe(false);
    expect(o.level).toBe("L1");
    expect(o.detail).toContain("boom");
    expect((await ladder.escalate(genericSignal)).level).toBe("L2");
  });

  it("leaves an audit trail via logger during escalation", async () => {
    const sink: Array<{ level: LogLevel; event: string; ctx?: LogContext }> = [];
    const { actions } = makeFakeActions();
    const ladder = createRecoveryLadder({ actions, logger: collectingLogger(sink) });

    await ladder.escalate(genericSignal);
    await ladder.escalate(modelSignal);
    expect(sink.some((l) => l.event === "recovery.escalate")).toBe(true);
    expect(sink.some((l) => l.event === "recovery.level_failed")).toBe(true);
    expect(sink.some((l) => l.event === "recovery.enter_safe_mode")).toBe(true);
  });
});
