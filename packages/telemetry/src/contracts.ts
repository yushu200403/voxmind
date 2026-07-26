/**
 * 遥测契约：日志工厂、指标、脱敏。
 * @doc docs/16-coding-standards.md#165-日志指标追踪约定-必须
 */
import type { Clock, ILogger, LogLevel } from "@voxmind/core";

export interface MetricLabels {
  [k: string]: string | number;
}

export interface IMetrics {
  inc(name: string, delta?: number, labels?: MetricLabels): void;
  /** 观测一个值（直方图语义：延迟/大小等）。 */
  observe(name: string, value: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  snapshot(): MetricsSnapshot;
}

export interface HistogramStat {
  count: number;
  sum: number;
  min: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface MetricsSnapshot {
  counters: Record<string, number>;
  gauges: Record<string, number>;
  histograms: Record<string, HistogramStat>;
}

export interface CreateTelemetryOptions {
  level: LogLevel;
  clock: Clock;
  /** 每行 JSON 输出去处；默认 process.stdout。 */
  sink?: (line: string) => void;
  /** 附加脱敏键名（内置：authorization/api[-_]?key/token/cookie/password/secret/credential）。 */
  extraRedactKeys?: string[];
  /** 根 logger 固定字段（如 { module: 'control-plane' }）。 */
  bindings?: Record<string, unknown>;
}

export interface ITelemetry {
  logger: ILogger;
  metrics: IMetrics;
}

/** 递归脱敏：命中键名的值替换为 '[REDACTED]'；字符串中的 Bearer token 掩码。 */
export type Redactor = (value: unknown) => unknown;
