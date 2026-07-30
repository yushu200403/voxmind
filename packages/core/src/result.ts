/**
 * Result/错误模型 + 超时/重试工具。
 * @doc docs/16-coding-standards.md#164-错误处理约定-必须
 */
import type { Rng } from "./rng";

export interface DomainError {
  code: string;
  message: string;
  retryable: boolean;
  cause?: unknown;
  meta?: Record<string, unknown>;
}

export type Result<T, E = DomainError> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

export function domainError(
  code: string,
  message: string,
  opts?: { retryable?: boolean; cause?: unknown; meta?: Record<string, unknown> },
): DomainError {
  return {
    code,
    message,
    retryable: opts?.retryable ?? false,
    ...(opts?.cause !== undefined ? { cause: opts.cause } : {}),
    ...(opts?.meta !== undefined ? { meta: opts.meta } : {}),
  };
}

/** 把未知异常规范化为 DomainError（边界处用）。 */
export function toDomainError(e: unknown, code = "unexpected"): DomainError {
  if (isDomainError(e)) return e;
  const message = e instanceof Error ? e.message : String(e);
  return { code, message, retryable: false, cause: e };
}

export function isDomainError(e: unknown): e is DomainError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as DomainError).code === "string" &&
    typeof (e as DomainError).message === "string" &&
    typeof (e as DomainError).retryable === "boolean"
  );
}

export class TimeoutError extends Error {
  readonly kind = "timeout";
  constructor(
    readonly ms: number,
    label?: string,
  ) {
    super(`timeout after ${ms}ms${label ? `: ${label}` : ""}`);
    this.name = "TimeoutError";
  }
}

export class CancelledError extends Error {
  readonly kind = "cancelled";
  constructor(reason?: string) {
    super(`cancelled${reason ? `: ${reason}` : ""}`);
    this.name = "CancelledError";
  }
}

/**
 * 超时包裹：work 可以是 Promise，或接收 AbortSignal 的工厂（推荐，超时会向其发 abort）。
 * 超时抛 TimeoutError；work 先完成则清理定时器。
 */
export async function withTimeout<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  ms: number,
  label?: string,
): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // 先 reject 再 abort：保证调用方拿到 TimeoutError 而非 work 对 abort 的连锁错误
      reject(new TimeoutError(ms, label));
      ctrl.abort(new TimeoutError(ms, label));
    }, ms);
  });
  const p = typeof work === "function" ? work(ctrl.signal) : work;
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** 0..1，抖动比例（默认 0.2）。 */
  jitterRatio?: number;
}

export type Sleeper = (ms: number) => Promise<void>;

export const realSleeper: Sleeper = (ms) => new Promise((r) => setTimeout(r, ms));

/** 无等待（测试用）。 */
export const immediateSleeper: Sleeper = () => Promise.resolve();

/** 指数退避 + 抖动。attempt 从 1 开始计（第 1 次失败后）。 */
export function backoffDelay(policy: RetryPolicy, attempt: number, rng?: Rng): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  const jr = policy.jitterRatio ?? 0.2;
  if (jr <= 0 || !rng) return exp;
  const jitter = exp * jr * (rng.next() * 2 - 1);
  return Math.max(0, Math.round(exp + jitter));
}

export interface RetryOpts<E = unknown> {
  policy: RetryPolicy;
  /** 判断错误是否可重试；缺省视 DomainError.retryable，其他异常不重试。 */
  isRetryable?: (e: E) => boolean;
  sleeper?: Sleeper;
  rng?: Rng;
  signal?: AbortSignal;
  onRetry?: (e: E, attempt: number, delayMs: number) => void;
}

/** throw 语义的重试：fn 抛错且可重试时退避重试，超限抛最后一个错误。 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOpts,
): Promise<T> {
  const sleep = opts.sleeper ?? realSleeper;
  const canRetry =
    opts.isRetryable ?? ((e: unknown) => (isDomainError(e) ? e.retryable : false));
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.policy.maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw new CancelledError("retry aborted");
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;
      if (attempt >= opts.policy.maxAttempts || !canRetry(e)) throw e;
      if (opts.signal?.aborted) throw new CancelledError("retry aborted");
      const delay = backoffDelay(opts.policy, attempt, opts.rng);
      opts.onRetry?.(e, attempt, delay);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/** Result 语义的重试：fn 返回 err 且 isRetryable(error) 时重试，超限返回最后的 err。 */
export async function withRetryResult<T, E>(
  fn: (attempt: number) => Promise<Result<T, E>>,
  opts: RetryOpts<E>,
): Promise<Result<T, E>> {
  const sleep = opts.sleeper ?? realSleeper;
  const canRetry =
    opts.isRetryable ?? ((e: E) => (isDomainError(e) ? e.retryable : false));
  let last: Result<T, E> | undefined;
  for (let attempt = 1; attempt <= opts.policy.maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw new CancelledError("retry aborted");
    last = await fn(attempt);
    if (last.ok) return last;
    if (attempt >= opts.policy.maxAttempts || !canRetry(last.error)) return last;
    if (opts.signal?.aborted) throw new CancelledError("retry aborted");
    const delay = backoffDelay(opts.policy, attempt, opts.rng);
    opts.onRetry?.(last.error, attempt, delay);
    await sleep(delay);
  }
  // maxAttempts >= 1 保证 last 已赋值
  return last as Result<T, E>;
}
