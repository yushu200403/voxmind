import { describe, expect, it } from "vitest";
import {
  CancelledError,
  ManualClock,
  backoffDelay,
  createEventBus,
  createIdGenerator,
  domainError,
  err,
  immediateSleeper,
  ok,
  seededRng,
  withRetryResult,
  withTimeout,
  TimeoutError,
} from "@voxmind/core";

describe("Result & retry", () => {
  it("withRetryResult retries retryable errors up to maxAttempts", async () => {
    let calls = 0;
    const r = await withRetryResult(
      async () => {
        calls++;
        return err(domainError("net", "boom", { retryable: true }));
      },
      {
        policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 10 },
        sleeper: immediateSleeper,
        rng: seededRng(42),
      },
    );
    expect(calls).toBe(3);
    expect(r.ok).toBe(false);
  });

  it("withRetryResult does not retry non-retryable errors", async () => {
    let calls = 0;
    const r = await withRetryResult(
      async () => {
        calls++;
        return err(domainError("auth", "denied", { retryable: false }));
      },
      { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 10 }, sleeper: immediateSleeper },
    );
    expect(calls).toBe(1);
    expect(r.ok).toBe(false);
  });

  it("withRetryResult returns first success", async () => {
    let calls = 0;
    const r = await withRetryResult(
      async () => {
        calls++;
        return calls < 2 ? err(domainError("net", "boom", { retryable: true })) : ok(7);
      },
      { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 10 }, sleeper: immediateSleeper },
    );
    expect(r).toEqual({ ok: true, value: 7 });
  });

  it("withRetryResult does not announce or start a retry after caller cancellation", async () => {
    const controller = new AbortController();
    let calls = 0;
    let retries = 0;
    await expect(
      withRetryResult(
        async () => {
          calls++;
          controller.abort();
          return err(domainError("net", "boom", { retryable: true }));
        },
        {
          policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 10 },
          sleeper: immediateSleeper,
          signal: controller.signal,
          onRetry: () => {
            retries++;
          },
        },
      ),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toBe(1);
    expect(retries).toBe(0);
  });

  it("backoffDelay grows exponentially and caps at max", () => {
    const policy = { maxAttempts: 9, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 };
    expect(backoffDelay(policy, 1)).toBe(100);
    expect(backoffDelay(policy, 2)).toBe(200);
    expect(backoffDelay(policy, 3)).toBe(400);
    expect(backoffDelay(policy, 5)).toBe(1000);
  });

  it("withTimeout rejects with TimeoutError and aborts signal", async () => {
    let aborted = false;
    await expect(
      withTimeout(
        (signal) =>
          new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
        20,
        "test",
      ),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(aborted).toBe(true);
  });
});

describe("EventBus", () => {
  const mkBus = () => {
    const clock = new ManualClock();
    const idGen = createIdGenerator(clock, seededRng(1));
    const errors: unknown[] = [];
    const bus = createEventBus({ clock, idGen, onHandlerError: (e) => errors.push(e) });
    return { bus, clock, errors };
  };

  it("delivers typed events to exact/prefix/all subscribers", () => {
    const { bus } = mkBus();
    const got: string[] = [];
    bus.subscribe("skill.completed", (e) => {
      got.push(`exact:${e.payload.skill}`);
    });
    bus.subscribePrefix("skill.", (e) => {
      got.push(`prefix:${e.type}`);
    });
    bus.subscribeAll((e) => {
      got.push(`all:${e.type}`);
    });
    bus.publish("test", "skill.completed", { skill: "mine.block", invocationId: "i1" });
    expect(got).toEqual([
      "exact:mine.block",
      "prefix:skill.completed",
      "all:skill.completed",
    ]);
  });

  it("isolates handler errors", () => {
    const { bus, errors } = mkBus();
    const got: string[] = [];
    bus.subscribe("system.shutdown", () => {
      throw new Error("bad handler");
    });
    bus.subscribe("system.shutdown", () => {
      got.push("ok");
    });
    bus.publish("test", "system.shutdown", { reason: "r" });
    expect(errors).toHaveLength(1);
    expect(got).toEqual(["ok"]);
  });

  it("applies default priority from catalog", () => {
    const { bus } = mkBus();
    const e = bus.publish("test", "perception.health.criticalDrop", { health: 3 });
    expect(e.priority).toBe("reflex");
  });

  it("unsubscribe works", () => {
    const { bus } = mkBus();
    let n = 0;
    const un = bus.subscribe("system.timer.tick", () => {
      n++;
    });
    bus.publish("t", "system.timer.tick", { tickMs: 100 });
    un();
    bus.publish("t", "system.timer.tick", { tickMs: 100 });
    expect(n).toBe(1);
  });

  it("systemRng produces values in [0,1) without throwing (regression: randomInt 2^48 越界)", async () => {
    const { systemRng } = await import("@voxmind/core");
    const rng = systemRng();
    for (let i = 0; i < 200; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    expect(rng.int(10)).toBeGreaterThanOrEqual(0);
  });

  it("id generator is monotonic within same ms", () => {
    const clock = new ManualClock();
    const gen = createIdGenerator(clock, seededRng(2));
    const a = gen();
    const b = gen();
    expect(a).not.toBe(b);
    expect(b > a).toBe(true);
  });
});
