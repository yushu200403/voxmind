import { describe, expect, it } from "vitest";
import { ManualClock } from "@voxmind/core";
import { createHealth, createRestartTracker } from "@voxmind/reliability";

function setupTracker() {
  const clock = new ManualClock();
  const tracker = createRestartTracker({
    clock,
    windowMs: 60_000,
    maxRestartsInWindow: 3,
    baseBackoffMs: 1000,
    maxBackoffMs: 4000,
  });
  return { clock, tracker };
}

describe("createRestartTracker", () => {
  it("backs off exponentially with a cap, and flags a storm past the window limit", () => {
    const { clock, tracker } = setupTracker();

    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 1000 });
    clock.advance(10);
    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 2000 });
    clock.advance(10);
    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 4000 });
    clock.advance(10);
    // 第 4 次：超过 maxRestartsInWindow=3 → storm；退避封顶 4000
    expect(tracker.record()).toEqual({ verdict: "storm", nextBackoffMs: 4000 });
  });

  it("slides the window: old restarts stop counting", () => {
    const { clock, tracker } = setupTracker();
    tracker.record();
    tracker.record();
    tracker.record();

    clock.advance(60_000); // 窗口边界：旧记录全部滑出
    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 1000 });
  });

  it("counts only restarts still inside the window", () => {
    const { clock, tracker } = setupTracker();
    tracker.record(); // 将滑出
    clock.advance(59_000);
    tracker.record();
    clock.advance(2_000); // 第一条已出窗
    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 2000 });
  });

  it("reset clears the window", () => {
    const { tracker } = setupTracker();
    tracker.record();
    tracker.record();
    tracker.reset();
    expect(tracker.record()).toEqual({ verdict: "ok", nextBackoffMs: 1000 });
  });
});

describe("createHealth", () => {
  it("starts live but not ready, with default state", () => {
    const h = createHealth();
    expect(h.report()).toEqual({ liveness: true, readiness: false, state: "starting" });
  });

  it("tracks readiness and state with detail", () => {
    const h = createHealth("init");
    h.setReady(true);
    h.setState("connected", { server: "test:25565" });
    expect(h.report()).toEqual({
      liveness: true,
      readiness: true,
      state: "connected",
      detail: { server: "test:25565" },
    });
  });

  it("setState without detail clears the previous detail", () => {
    const h = createHealth();
    h.setState("connected", { server: "x" });
    h.setState("idle");
    const report = h.report();
    expect(report.state).toBe("idle");
    expect(report).not.toHaveProperty("detail");
    h.setReady(false);
    expect(h.report().readiness).toBe(false);
  });
});
