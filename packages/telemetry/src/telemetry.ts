/**
 * 遥测实现：结构化 JSON 日志（自动脱敏）+ 进程内指标。
 * 契约见 ./contracts.ts；不得改动契约签名。
 * @doc docs/16-coding-standards.md#165-日志指标追踪约定-必须
 */
import type { ILogger, LogContext, LogLevel } from "@voxmind/core";
import type {
  CreateTelemetryOptions,
  HistogramStat,
  IMetrics,
  ITelemetry,
  MetricLabels,
  Redactor,
} from "./contracts";

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/** 内置敏感键名模式（不区分大小写，子串匹配：accessToken / apiKey 等也命中）。 */
const BUILTIN_KEY_PATTERNS = [
  "authorization",
  "api[-_]?key",
  "apikey",
  "token",
  "cookie",
  "password",
  "secret",
  "credential",
];

const REDACTED = "[REDACTED]";
const CIRCULAR = "[Circular]";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 字符串值中的 token 掩码：保留前 6 字符 + …。 */
function maskString(s: string): string {
  return s
    .replace(/Bearer\s+\S+/g, (m) => `${m.slice(0, 6)}…`)
    .replace(/sk-[A-Za-z0-9]+/g, (m) => `${m.slice(0, 6)}…`);
}

function isPlainObject(v: object): v is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function createRedactor(extraKeys?: string[]): Redactor {
  const patterns = [...BUILTIN_KEY_PATTERNS, ...(extraKeys ?? []).map(escapeRegExp)];
  const keyRegex = new RegExp(patterns.join("|"), "i");

  const visit = (value: unknown, seen: Set<object>): unknown => {
    if (typeof value === "string") return maskString(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return CIRCULAR;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((v) => visit(v, seen));
      }
      if (isPlainObject(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
          out[k] = keyRegex.test(k) ? REDACTED : visit(v, seen);
        }
        return out;
      }
      // 非普通对象（Date/Error/Map…）不递归，原样返回交给序列化。
      return value;
    } finally {
      // 出栈后移除：允许同一对象在不同分支被共享引用，只拦真正的环。
      seen.delete(value);
    }
  };

  return (value) => visit(value, new Set());
}

// ---------------------------------------------------------------------------
// 指标
// ---------------------------------------------------------------------------

const HISTOGRAM_CAPACITY = 1000;

interface HistogramState {
  count: number;
  sum: number;
  min: number;
  max: number;
  /** 最近 N 个观测值（环形缓冲）。 */
  ring: number[];
  /** 缓冲写满后的下一个覆盖位置。 */
  next: number;
}

/** labels 规范化进指标名：name{k=v,...}，键按字典序排序。 */
function metricKey(name: string, labels?: MetricLabels): string {
  if (!labels) return name;
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return name;
  const parts = keys.map((k) => `${k}=${String(labels[k])}`);
  return `${name}{${parts.join(",")}}`;
}

/** 最近邻分位数：排序后取第 ceil(q*n) 个（1-based）。 */
function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function createMetrics(): IMetrics {
  const counters = new Map<string, number>();
  const gauges = new Map<string, number>();
  const histograms = new Map<string, HistogramState>();

  return {
    inc(name, delta = 1, labels) {
      const key = metricKey(name, labels);
      counters.set(key, (counters.get(key) ?? 0) + delta);
    },

    gauge(name, value, labels) {
      gauges.set(metricKey(name, labels), value);
    },

    observe(name, value, labels) {
      const key = metricKey(name, labels);
      let h = histograms.get(key);
      if (h === undefined) {
        h = { count: 0, sum: 0, min: value, max: value, ring: [], next: 0 };
        histograms.set(key, h);
      }
      h.count += 1;
      h.sum += value;
      if (value < h.min) h.min = value;
      if (value > h.max) h.max = value;
      if (h.ring.length < HISTOGRAM_CAPACITY) {
        h.ring.push(value);
      } else {
        h.ring[h.next] = value;
        h.next = (h.next + 1) % HISTOGRAM_CAPACITY;
      }
    },

    snapshot() {
      const histStats: Record<string, HistogramStat> = {};
      for (const [key, h] of histograms) {
        const sorted = [...h.ring].sort((a, b) => a - b);
        histStats[key] = {
          count: h.count,
          sum: h.sum,
          min: h.min,
          max: h.max,
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95),
          p99: percentile(sorted, 0.99),
        };
      }
      return {
        counters: Object.fromEntries(counters),
        gauges: Object.fromEntries(gauges),
        histograms: histStats,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createTelemetry(opts: CreateTelemetryOptions): ITelemetry {
  const { clock } = opts;
  const threshold = LEVEL_ORDER[opts.level];
  const sink =
    opts.sink ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`);
    });
  const redact = createRedactor(opts.extraRedactKeys);

  const emit = (level: LogLevel, bindings: LogContext, event: string, ctx?: LogContext): void => {
    if (LEVEL_ORDER[level] < threshold) return;
    const merged = redact({ ...bindings, ...ctx }) as Record<string, unknown>;
    const record: Record<string, unknown> = { ts: clock.now(), level, event, ...merged };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      // 序列化失败（BigInt/循环等极端情形）：ctx 字段降级 String()。
      const fallback: Record<string, unknown> = { ts: clock.now(), level, event };
      for (const [k, v] of Object.entries(merged)) {
        fallback[k] = String(v);
      }
      line = JSON.stringify(fallback);
    }
    sink(line);
  };

  const makeLogger = (bindings: LogContext): ILogger => ({
    error: (event, ctx) => emit("error", bindings, event, ctx),
    warn: (event, ctx) => emit("warn", bindings, event, ctx),
    info: (event, ctx) => emit("info", bindings, event, ctx),
    debug: (event, ctx) => emit("debug", bindings, event, ctx),
    child: (b) => makeLogger({ ...bindings, ...b }),
  });

  return { logger: makeLogger(opts.bindings ?? {}), metrics: createMetrics() };
}

export type { ILogger };
