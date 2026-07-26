import { describe, expect, it } from "vitest";
import { ManualClock } from "@voxmind/core";
import { createWatchdog } from "@voxmind/reliability";
import type { StuckSignal } from "@voxmind/reliability";

function setup(opts?: { timeoutMs?: number; cls?: "generic" | "model-layer" }) {
  const clock = new ManualClock();
  const wd = createWatchdog({ clock });
  const signals: StuckSignal[] = [];
  wd.onStuck((s) => signals.push(s));
  wd.arm({
    source: "skill-progress",
    timeoutMs: opts?.timeoutMs ?? 5000,
    kind: "no-progress",
    ...(opts?.cls !== undefined ? { class: opts.cls } : {}),
  });
  return { clock, wd, signals };
}

describe("createWatchdog", () => {
  it("does not fire at exactly timeoutMs, fires once past it", () => {
    const { clock, wd, signals } = setup();
    clock.advance(5000);
    wd.tick();
    expect(signals).toHaveLength(0);

    clock.advance(1);
    wd.tick();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: "no-progress", class: "generic" });
    expect(signals[0]?.detail).toContain("skill-progress");
  });

  it("debounces: same stuck source reports only once until fed", () => {
    const { clock, wd, signals } = setup();
    clock.advance(6000);
    wd.tick();
    wd.tick();
    clock.advance(60_000);
    wd.tick();
    expect(signals).toHaveLength(1);
  });

  it("feed resets the timer and re-enables reporting after recovery", () => {
    const { clock, wd, signals } = setup();
    clock.advance(6000);
    wd.tick();
    expect(signals).toHaveLength(1);

    wd.feed("skill-progress");
    wd.tick();
    expect(signals).toHaveLength(1); // 刚喂过，不再报

    clock.advance(4000);
    wd.tick();
    expect(signals).toHaveLength(1); // 未超时

    clock.advance(1001);
    wd.tick();
    expect(signals).toHaveLength(2); // 再次卡死可再报
  });

  it("feed before timeout prevents firing", () => {
    const { clock, wd, signals } = setup();
    clock.advance(4000);
    wd.feed("skill-progress");
    clock.advance(4000);
    wd.tick();
    expect(signals).toHaveLength(0);
  });

  it("disarm stops checking; feeding unknown source is a no-op", () => {
    const { clock, wd, signals } = setup();
    wd.disarm("skill-progress");
    clock.advance(60_000);
    wd.tick();
    expect(signals).toHaveLength(0);
    expect(() => wd.feed("nonexistent")).not.toThrow();
  });

  it("re-arming a source resets lastFeed and debounce state", () => {
    const { clock, wd, signals } = setup();
    clock.advance(6000);
    wd.arm({ source: "skill-progress", timeoutMs: 5000, kind: "no-progress" });
    wd.tick();
    expect(signals).toHaveLength(0);
  });

  it("passes through model-layer class from the spec", () => {
    const { clock, wd, signals } = setup({ cls: "model-layer" });
    clock.advance(5001);
    wd.tick();
    expect(signals[0]?.class).toBe("model-layer");
  });

  it("unsubscribe stops callbacks; other subscribers still fire", () => {
    const clock = new ManualClock();
    const wd = createWatchdog({ clock });
    const a: StuckSignal[] = [];
    const b: StuckSignal[] = [];
    const unsubA = wd.onStuck((s) => a.push(s));
    wd.onStuck((s) => b.push(s));
    wd.arm({ source: "s", timeoutMs: 100, kind: "event-stall" });
    unsubA();
    clock.advance(101);
    wd.tick();
    expect(a).toHaveLength(0);
    expect(b).toHaveLength(1);
  });

  it("a throwing callback does not block other subscribers", () => {
    const clock = new ManualClock();
    const wd = createWatchdog({ clock });
    const got: StuckSignal[] = [];
    wd.onStuck(() => {
      throw new Error("listener boom");
    });
    wd.onStuck((s) => got.push(s));
    wd.arm({ source: "s", timeoutMs: 100, kind: "heartbeat-missing" });
    clock.advance(101);
    expect(() => wd.tick()).not.toThrow();
    expect(got).toHaveLength(1);
  });

  it("start/stop are idempotent and safe (semantics tested via tick only)", () => {
    const { wd } = setup();
    wd.start();
    wd.start();
    wd.stop();
    wd.stop();
  });
});
