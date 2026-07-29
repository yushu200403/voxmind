/**
 * 治理管线（8.6）：按 endpoint 的并发闸（信号量）+ 熔断器（连续失败/半开）+
 * withTimeout + withRetry（指数退避+抖动，仅可重试错误）。
 * 限流简化为并发闸（RPM/TPM 令牌桶推迟到有真实厂商配额数据后校准）。
 * @doc docs/08-model-layer.md#86-调用治理生产级必须
 */
import type { Clock, ILogger, Result, Rng, Sleeper } from "@voxmind/core";
import {
  CancelledError,
  TimeoutError,
  err,
  realSleeper,
  withRetryResult,
  withTimeout,
} from "@voxmind/core";
import type { ChatResponse, GovernanceOpts, ModelError } from "./contracts";
import { isRetryableModelError } from "./contracts";

class Semaphore {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  constructor(private readonly max: number) {}
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new CancelledError("semaphore acquire aborted"));
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = {
        resolve,
        reject,
        ...(signal !== undefined ? { signal } : {}),
      };
      if (signal !== undefined) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(new CancelledError("semaphore acquire aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }
  release(): void {
    for (;;) {
      const next = this.queue.shift();
      if (next === undefined) {
        this.active -= 1;
        return;
      }
      if (next.onAbort !== undefined) next.signal?.removeEventListener("abort", next.onAbort);
      if (next.signal?.aborted) {
        next.reject(new CancelledError("semaphore acquire aborted"));
        continue;
      }
      next.resolve(); // 名额移交给排队者，active 不变
      return;
    }
  }
}

export type BreakerState = "closed" | "open" | "half-open";

interface EndpointState {
  sem: Semaphore;
  breaker: BreakerState;
  /** 连续可重试失败计数（成功清零）。 */
  failures: number;
  /** breaker 打开时刻（clock.monotonic）。 */
  openedAt: number;
}

export interface GovernedCallOpts {
  timeoutMs: number;
  /** 重试次数（总尝试 = retries + 1）。 */
  retries: number;
  signal?: AbortSignal;
}

export interface IGovernance {
  execute(
    endpointId: string,
    call: (signal: AbortSignal) => Promise<Result<ChatResponse, ModelError>>,
    opts: GovernedCallOpts,
  ): Promise<Result<ChatResponse, ModelError>>;
  breakerState(endpointId: string): BreakerState;
}

export function createGovernance(deps: {
  clock: Clock;
  rng: Rng;
  logger: ILogger;
  opts?: GovernanceOpts;
  /** 测试注入 immediateSleeper；生产默认真实 sleep。 */
  sleeper?: Sleeper;
}): IGovernance {
  const maxConcurrent = deps.opts?.maxConcurrentPerEndpoint ?? 4;
  const threshold = deps.opts?.breakerThreshold ?? 5;
  const cooldownMs = deps.opts?.breakerCooldownMs ?? 30_000;
  const sleeper = deps.sleeper ?? realSleeper;
  const states = new Map<string, EndpointState>();

  const stateFor = (endpointId: string): EndpointState => {
    let st = states.get(endpointId);
    if (st === undefined) {
      st = { sem: new Semaphore(maxConcurrent), breaker: "closed", failures: 0, openedAt: 0 };
      states.set(endpointId, st);
    }
    return st;
  };

  const attemptOnce = async (
    endpointId: string,
    st: EndpointState,
    call: (signal: AbortSignal) => Promise<Result<ChatResponse, ModelError>>,
    opts: GovernedCallOpts,
  ): Promise<Result<ChatResponse, ModelError>> => {
    // 熔断检查：打开且冷却未到 → 直接 provider-unavailable（不占并发、不计失败）
    if (st.breaker === "open") {
      if (deps.clock.monotonic() - st.openedAt < cooldownMs) {
        return err({ kind: "provider-unavailable" });
      }
      st.breaker = "half-open";
      deps.logger.info("model.breaker.half-open", { endpointId });
    }
    let acquired = false;
    let result: Result<ChatResponse, ModelError>;
    try {
      result = await withTimeout(
        async (sig) => {
          const combined = opts.signal === undefined ? sig : AbortSignal.any([sig, opts.signal]);
          await st.sem.acquire(combined);
          acquired = true;
          return await call(combined);
        },
        opts.timeoutMs,
        `model:${endpointId}`,
      );
    } catch (e) {
      if (e instanceof TimeoutError || e instanceof CancelledError) {
        result = err({ kind: "timeout" });
      } else {
        throw e;
      }
    } finally {
      if (acquired) st.sem.release();
    }
    // 调用方主动取消不代表 Provider 故障；真实超时与可重试错误才参与熔断记账。
    if (!opts.signal?.aborted) {
      if (result.ok) {
        st.failures = 0;
        if (st.breaker !== "closed") deps.logger.info("model.breaker.closed", { endpointId });
        st.breaker = "closed";
      } else if (isRetryableModelError(result.error)) {
        st.failures += 1;
        if (st.breaker === "half-open" || st.failures >= threshold) {
          st.breaker = "open";
          st.openedAt = deps.clock.monotonic();
          st.failures = 0;
          deps.logger.warn("model.breaker.open", { endpointId, error: result.error.kind });
        }
      }
    }
    return result;
  };

  return {
    async execute(endpointId, call, opts) {
      const st = stateFor(endpointId);
      try {
        return await withRetryResult<ChatResponse, ModelError>(
          () => attemptOnce(endpointId, st, call, opts),
          {
            policy: {
              maxAttempts: opts.retries + 1,
              baseDelayMs: 200,
              maxDelayMs: 4000,
              jitterRatio: 0.2,
            },
            isRetryable: isRetryableModelError,
            sleeper,
            rng: deps.rng,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
            onRetry: (e, attempt, delayMs) =>
              deps.logger.warn("model.retry", { endpointId, attempt, delayMs, error: e.kind }),
          },
        );
      } catch (e) {
        if (e instanceof CancelledError) return err({ kind: "timeout" });
        throw e;
      }
    },
    breakerState: (endpointId) => stateFor(endpointId).breaker,
  };
}
