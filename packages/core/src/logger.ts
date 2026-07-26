/**
 * 结构化日志接口（实现见 @voxmind/telemetry）。
 * @doc docs/16-coding-standards.md#165-日志指标追踪约定-必须
 */
export type LogLevel = "error" | "warn" | "info" | "debug";

export type LogContext = Record<string, unknown>;

export interface ILogger {
  error(event: string, ctx?: LogContext): void;
  warn(event: string, ctx?: LogContext): void;
  info(event: string, ctx?: LogContext): void;
  debug(event: string, ctx?: LogContext): void;
  /** 派生子 logger，附加固定字段（module/playerId/correlationId…）。 */
  child(bindings: LogContext): ILogger;
}

export const noopLogger: ILogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  child: () => noopLogger,
};

/** 测试用：把日志收进数组。 */
export function collectingLogger(sink: Array<{ level: LogLevel; event: string; ctx?: LogContext }>): ILogger {
  const make = (bindings: LogContext): ILogger => ({
    error: (event, ctx) => sink.push({ level: "error", event, ctx: { ...bindings, ...ctx } }),
    warn: (event, ctx) => sink.push({ level: "warn", event, ctx: { ...bindings, ...ctx } }),
    info: (event, ctx) => sink.push({ level: "info", event, ctx: { ...bindings, ...ctx } }),
    debug: (event, ctx) => sink.push({ level: "debug", event, ctx: { ...bindings, ...ctx } }),
    child: (b) => make({ ...bindings, ...b }),
  });
  return make({});
}
