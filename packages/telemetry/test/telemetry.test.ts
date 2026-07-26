import { describe, expect, it } from "vitest";
import { ManualClock } from "@voxmind/core";
import { createRedactor, createTelemetry } from "../src/index";

function makeSinkTelemetry(level: "error" | "warn" | "info" | "debug", extra?: {
  extraRedactKeys?: string[];
  bindings?: Record<string, unknown>;
}) {
  const lines: string[] = [];
  const clock = new ManualClock(1_700_000_000_000);
  const t = createTelemetry({
    level,
    clock,
    sink: (line) => lines.push(line),
    ...(extra?.extraRedactKeys !== undefined ? { extraRedactKeys: extra.extraRedactKeys } : {}),
    ...(extra?.bindings !== undefined ? { bindings: extra.bindings } : {}),
  });
  return { ...t, lines, clock };
}

describe("createRedactor", () => {
  const redact = createRedactor();

  it("redacts sensitive keys in nested objects (case-insensitive)", () => {
    const out = redact({
      Authorization: "Bearer abc",
      config: {
        apiKey: "sk-123",
        api_key: "x",
        "API-KEY": "y",
        Token: "t",
        cookie: "c",
        PASSWORD: "p",
        clientSecret: "s",
        credentials: { user: "u" },
        safe: "keep-me",
      },
    }) as Record<string, unknown>;
    expect(out["Authorization"]).toBe("[REDACTED]");
    const cfg = out["config"] as Record<string, unknown>;
    expect(cfg["apiKey"]).toBe("[REDACTED]");
    expect(cfg["api_key"]).toBe("[REDACTED]");
    expect(cfg["API-KEY"]).toBe("[REDACTED]");
    expect(cfg["Token"]).toBe("[REDACTED]");
    expect(cfg["cookie"]).toBe("[REDACTED]");
    expect(cfg["PASSWORD"]).toBe("[REDACTED]");
    expect(cfg["clientSecret"]).toBe("[REDACTED]");
    expect(cfg["credentials"]).toBe("[REDACTED]");
    expect(cfg["safe"]).toBe("keep-me");
  });

  it("redacts inside arrays", () => {
    const out = redact([{ password: "p", name: "n" }, "plain"]) as unknown[];
    expect((out[0] as Record<string, unknown>)["password"]).toBe("[REDACTED]");
    expect((out[0] as Record<string, unknown>)["name"]).toBe("n");
    expect(out[1]).toBe("plain");
  });

  it("masks Bearer tokens and sk- keys in string values", () => {
    const out = redact({
      note: "header was Bearer abcdef123456 sent",
      raw: "key sk-AbCdEf987654 used",
    }) as Record<string, unknown>;
    expect(out["note"]).toBe("header was Bearer… sent");
    expect(out["raw"]).toBe("key sk-AbC… used");
    expect(String(out["note"])).not.toContain("abcdef123456");
    expect(String(out["raw"])).not.toContain("AbCdEf987654");
  });

  it("supports extra keys", () => {
    const r = createRedactor(["ssn"]);
    const out = r({ ssn: "123-45-6789", other: "ok" }) as Record<string, unknown>;
    expect(out["ssn"]).toBe("[REDACTED]");
    expect(out["other"]).toBe("ok");
  });

  it("handles circular references without throwing", () => {
    const a: Record<string, unknown> = { name: "a" };
    a["self"] = a;
    a["list"] = [a];
    const out = redact(a) as Record<string, unknown>;
    expect(out["name"]).toBe("a");
    expect(out["self"]).toBe("[Circular]");
    expect((out["list"] as unknown[])[0]).toBe("[Circular]");
    // 结果可安全 JSON 序列化
    expect(() => JSON.stringify(out)).not.toThrow();
  });

  it("allows shared (non-circular) references", () => {
    const shared = { v: 1 };
    const out = redact({ a: shared, b: shared }) as Record<string, unknown>;
    expect(out["a"]).toEqual({ v: 1 });
    expect(out["b"]).toEqual({ v: 1 });
  });

  it("passes through primitives and non-plain objects", () => {
    expect(redact(42)).toBe(42);
    expect(redact(null)).toBe(null);
    expect(redact(true)).toBe(true);
    const d = new Date(0);
    expect(redact(d)).toBe(d);
  });
});

describe("createTelemetry logger", () => {
  it("emits single-line parseable JSON with ts from injected clock", () => {
    const { logger, lines, clock } = makeSinkTelemetry("info");
    logger.info("boot", { module: "test", n: 1 });
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line).not.toContain("\n");
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed["ts"]).toBe(clock.now());
    expect(parsed["level"]).toBe("info");
    expect(parsed["event"]).toBe("boot");
    expect(parsed["module"]).toBe("test");
    expect(parsed["n"]).toBe(1);
  });

  it("filters by level (debug<info<warn<error)", () => {
    const { logger, lines } = makeSinkTelemetry("warn");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(lines).toHaveLength(2);
    const levels = lines.map((l) => (JSON.parse(l) as Record<string, unknown>)["level"]);
    expect(levels).toEqual(["warn", "error"]);
  });

  it("child merges bindings and grandchild overrides", () => {
    const { logger, lines } = makeSinkTelemetry("debug", { bindings: { module: "root" } });
    const child = logger.child({ playerId: "p1" });
    child.info("evt", { extra: 1 });
    const grandchild = child.child({ module: "sub" });
    grandchild.info("evt2");
    const first = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect(first["module"]).toBe("root");
    expect(first["playerId"]).toBe("p1");
    expect(first["extra"]).toBe(1);
    const second = JSON.parse(lines[1] ?? "") as Record<string, unknown>;
    expect(second["module"]).toBe("sub");
    expect(second["playerId"]).toBe("p1");
  });

  it("redacts ctx before emitting", () => {
    const { logger, lines } = makeSinkTelemetry("info", { extraRedactKeys: ["mySecretField"] });
    logger.info("login", {
      apiKey: "sk-realkey123",
      mySecretField: "hide",
      note: "Bearer abc123def",
    });
    const line = lines[0] ?? "";
    expect(line).not.toContain("sk-realkey123");
    expect(line).not.toContain("hide");
    expect(line).not.toContain("abc123def");
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed["apiKey"]).toBe("[REDACTED]");
    expect(parsed["mySecretField"]).toBe("[REDACTED]");
  });

  it("falls back to String() when JSON serialization fails", () => {
    const { logger, lines } = makeSinkTelemetry("info");
    logger.info("big", { n: 123n });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect(parsed["event"]).toBe("big");
    expect(parsed["n"]).toBe("123");
  });
});

describe("metrics", () => {
  it("counters accumulate and gauges overwrite", () => {
    const { metrics } = makeSinkTelemetry("info");
    metrics.inc("req");
    metrics.inc("req", 2);
    metrics.gauge("mem", 10);
    metrics.gauge("mem", 20);
    const snap = metrics.snapshot();
    expect(snap.counters["req"]).toBe(3);
    expect(snap.gauges["mem"]).toBe(20);
  });

  it("serializes labels into metric name with sorted keys", () => {
    const { metrics } = makeSinkTelemetry("info");
    metrics.inc("req", 1, { b: "x", a: 1 });
    metrics.inc("req", 1, { a: 1, b: "x" });
    const snap = metrics.snapshot();
    expect(snap.counters["req{a=1,b=x}"]).toBe(2);
  });

  it("histogram computes percentiles from 1..100", () => {
    const { metrics } = makeSinkTelemetry("info");
    // 打乱顺序喂入，验证排序取分位
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    for (let i = values.length - 1; i > 0; i--) {
      const j = (i * 7919) % (i + 1);
      const a = values[i] as number;
      values[i] = values[j] as number;
      values[j] = a;
    }
    for (const v of values) metrics.observe("lat", v);
    const h = metrics.snapshot().histograms["lat"];
    expect(h).toBeDefined();
    expect(h?.count).toBe(100);
    expect(h?.sum).toBe(5050);
    expect(h?.min).toBe(1);
    expect(h?.max).toBe(100);
    expect(h?.p50).toBe(50);
    expect(h?.p95).toBe(95);
    expect(h?.p99).toBe(99);
  });

  it("histogram keeps only the most recent 1000 observations for percentiles", () => {
    const { metrics } = makeSinkTelemetry("info");
    for (let v = 1; v <= 1500; v++) metrics.observe("lat", v);
    const h = metrics.snapshot().histograms["lat"];
    // count/sum/min/max 是累计口径
    expect(h?.count).toBe(1500);
    expect(h?.min).toBe(1);
    expect(h?.max).toBe(1500);
    // 分位数基于最近 1000 个观测（501..1500）
    expect(h?.p50).toBe(1000);
    expect(h?.p99).toBe(1490);
  });

  it("empty histogram name absent; single observation percentiles equal the value", () => {
    const { metrics } = makeSinkTelemetry("info");
    metrics.observe("one", 42);
    const snap = metrics.snapshot();
    expect(snap.histograms["missing"]).toBeUndefined();
    const h = snap.histograms["one"];
    expect(h?.p50).toBe(42);
    expect(h?.p95).toBe(42);
    expect(h?.p99).toBe(42);
  });
});
