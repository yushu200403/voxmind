/**
 * 技能执行引擎（docs/05 · 5.3 [必须]）。契约见 ./contracts.ts；不得改动契约签名。
 *  - 单主技能；reflex 可抢占（先 abortCurrent('preempted') 等 onAbort 清理，再跑反射技能）；
 *  - 生命周期事件 skill.started/progress/completed/failed/aborted 广播事件总线 + journal 钩子；
 *  - 超时→abort signal→onAbort→aborted('timeout')；preconditions 先行（失败不进 run）；
 *  - idempotencyKey 去重仅防重复入队（在途 + 最近 32 个已完成 key）；
 *  - correlationId 全程透传事件与 journal。
 *
 * zod v4 JSON Schema 实测（z.toJSONSchema，zod 4.4.3，2026-07-26 本机）：
 *   输出形如 { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
 *   properties: {...}, required: [...], additionalProperties: false }；.describe() 落为
 *   description 字段；.default() 的字段仍进 required（io:"output" 视角）——因此内置技能
 *   一律用 .optional() + 代码内兜底默认值，避免误导 LLM。
 */
import { z } from "zod";
import { CancelledError, TimeoutError, err, withTimeout } from "@voxmind/core";
import type { FailureReason, PublishOpts } from "@voxmind/core";
import type {
  ISkill,
  ISkillEngine,
  ISkillRegistry,
  InvokeOpts,
  Precheck,
  RunningSkill,
  SkillContext,
  SkillDescriptor,
  SkillEngineDeps,
  SkillResult,
} from "./contracts";

const DEFAULT_TIMEOUT_MS = 60_000;
const LONGRUNNING_TIMEOUT_FACTOR = 3;
const RECENT_KEYS_MAX = 32;

/**
 * 类型收窄助手：把具体 ISkill<A, R> 转为注册表要求的 ISkill<never, unknown>。
 * 背景：zod v4 的 ZodType<out Output> 协变，ZodType<A> 不可直接赋给 ZodType<never>，
 * 而方法参数位（run/preconditions）按方法双变规则本就兼容——运行时无任何转换。
 * （契约变更提案：register 改为泛型 register<A, R>(skill: ISkill<A, R>) 可去掉此助手。）
 */
export function toRegistrable<A, R>(skill: ISkill<A, R>): ISkill<never, unknown> {
  return skill as unknown as ISkill<never, unknown>;
}

export function createSkillRegistry(): ISkillRegistry {
  const skills = new Map<string, ISkill<never, unknown>>();
  return {
    register(skill) {
      if (skills.has(skill.name)) {
        throw new Error(`skill already registered: ${skill.name}`);
      }
      skills.set(skill.name, skill);
    },
    get(name) {
      return skills.get(name) ?? null;
    },
    list(): SkillDescriptor[] {
      return [...skills.values()].map((s) => ({
        name: s.name,
        description: s.description,
        tags: [...s.tags],
        argsJsonSchema: z.toJSONSchema(s.argsSchema as z.ZodType) as Record<string, unknown>,
      }));
    },
  };
}

interface CurrentEntry {
  running: RunningSkill;
  ctrl: AbortController;
  skill: ISkill<never, unknown>;
  ctx: SkillContext;
  /** abortCurrent 强制中止原因；落定后结果被强制为 aborted(该原因)。 */
  forcedAbort: "preempted" | "cancelled" | null;
  onAbortCalled: boolean;
  /** 全流程（含收尾事件/journal/清 current）落定的信号。 */
  done: Promise<void>;
}

export function createSkillEngine(deps: SkillEngineDeps): ISkillEngine {
  const log = deps.logger.child({ module: "skill-engine" });
  const baseTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  let currentEntry: CurrentEntry | null = null;
  /** 在途 idempotencyKey。 */
  const inflightKeys = new Set<string>();
  /** 最近 32 个已完成 key（FIFO 淘汰）。 */
  const recentKeys: string[] = [];
  const recentKeySet = new Set<string>();
  /** checkpoint 内存注记（仅重入参考提示，非引擎级断点续跑契约，docs/05 · 5.2）。 */
  const checkpoints = new Map<string, { invocationId: string; at: number; state: unknown }>();

  const failedNow = (
    reason: FailureReason,
    recoverable: boolean,
    observations?: string,
  ): SkillResult<never> => ({
    status: "failed",
    reason,
    recoverable,
    ...(observations !== undefined ? { observations } : {}),
  });

  const rememberKey = (key: string): void => {
    inflightKeys.delete(key);
    if (recentKeySet.has(key)) return;
    recentKeys.push(key);
    recentKeySet.add(key);
    if (recentKeys.length > RECENT_KEYS_MAX) {
      const evicted = recentKeys.shift();
      if (evicted !== undefined) recentKeySet.delete(evicted);
    }
  };

  const safeJournal = (entry: {
    invocationId: string;
    skill: string;
    argsJson: string;
    status: "started" | "success" | "failed" | "aborted";
    reasonJson?: string;
    corrId?: string;
  }): void => {
    if (deps.journal === undefined) return;
    try {
      deps.journal(entry);
    } catch (e) {
      log.error("skill-journal-hook-failed", {
        skill: entry.skill,
        invocationId: entry.invocationId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const safeOnAbort = async (entry: CurrentEntry): Promise<void> => {
    if (entry.onAbortCalled) return;
    entry.onAbortCalled = true;
    if (entry.skill.onAbort === undefined) return;
    try {
      await entry.skill.onAbort(entry.ctx);
    } catch (e) {
      log.error("skill-onabort-failed", {
        skill: entry.running.name,
        invocationId: entry.running.invocationId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  async function abortCurrent(reason: "preempted" | "cancelled"): Promise<void> {
    const entry = currentEntry;
    if (entry === null) return; // 无在途：no-op
    if (entry.forcedAbort === null) entry.forcedAbort = reason;
    entry.ctrl.abort(new CancelledError(reason));
    await entry.done; // 等 run promise 落定 + onAbort 清理 + 收尾完成
  }

  async function invoke<A>(name: string, args: A, opts?: InvokeOpts): Promise<SkillResult<unknown>> {
    const corr = opts?.correlationId;
    const pubOpts: PublishOpts | undefined = corr !== undefined ? { correlationId: corr } : undefined;

    // 1) 查注册表
    const skill = deps.registry.get(name);
    if (skill === null) {
      return failedNow({ kind: "precondition", missing: `skill:${name}` }, false, `技能 ${name} 未注册`);
    }

    // 2) args 校验（zod safeParse；失败不产生任何生命周期事件）
    const parsed = (skill.argsSchema as z.ZodType).safeParse(args);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.map((p) => String(p)).join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return failedNow({ kind: "precondition", missing: `invalid-args:${detail}` }, false, `参数校验失败: ${detail}`);
    }
    const argsValue: unknown = parsed.data;

    // 3) idempotencyKey 去重（在途 + 最近 32 个已完成）
    const key = opts?.idempotencyKey;
    if (key !== undefined && (inflightKeys.has(key) || recentKeySet.has(key))) {
      return failedNow(
        { kind: "precondition", missing: `duplicate:${key}` },
        false,
        "idempotencyKey 重复提交，已拒绝重复入队",
      );
    }

    // 4) 并发规则：main 忙时拒绝；reflex 先抢占清场
    const priority = opts?.priority ?? "main";
    if (currentEntry !== null) {
      if (priority === "main") {
        return failedNow(
          { kind: "precondition", missing: "engine-busy" },
          true,
          `技能 ${currentEntry.running.name} 在途；请先 abortCurrent 再调用`,
        );
      }
      while (currentEntry !== null) {
        await abortCurrent("preempted");
      }
    }

    // 5) 提交执行
    if (key !== undefined) inflightKeys.add(key);
    const invocationId = deps.idGen();
    const ctrl = new AbortController();
    const argsJson = JSON.stringify(argsValue) ?? "null";
    const timeoutMs =
      opts?.timeoutMs ??
      (skill.tags.includes("longrunning") ? baseTimeoutMs * LONGRUNNING_TIMEOUT_FACTOR : baseTimeoutMs);

    const ctx: SkillContext = {
      ...deps.ctxBase,
      signal: ctrl.signal,
      reportProgress: (p) => {
        deps.bus.publish(
          "skill-engine",
          "skill.progress",
          {
            skill: name,
            invocationId,
            ...(p.note !== undefined ? { note: p.note } : {}),
            ...(p.percent !== undefined ? { percent: p.percent } : {}),
          },
          pubOpts,
        );
      },
      checkpoint: (state) => {
        checkpoints.set(name, { invocationId, at: deps.clock.now(), state });
        log.debug("skill-checkpoint", { skill: name, invocationId });
      },
    };

    const entry: CurrentEntry = {
      running: { name, invocationId, startedAt: deps.clock.now(), priority },
      ctrl,
      skill,
      ctx,
      forcedAbort: null,
      onAbortCalled: false,
      done: Promise.resolve(),
    };
    currentEntry = entry;

    const pipeline = (async (): Promise<SkillResult<unknown>> => {
      deps.bus.publish("skill-engine", "skill.started", { skill: name, args: argsValue, invocationId }, pubOpts);
      safeJournal({
        invocationId,
        skill: name,
        argsJson,
        status: "started",
        ...(corr !== undefined ? { corrId: corr } : {}),
      });

      let result: SkillResult<unknown>;

      // preconditions 先行：失败不进 run
      let pre: Precheck;
      try {
        pre = skill.preconditions(argsValue as never, ctx);
      } catch (e) {
        pre = err<FailureReason>({
          kind: "adapter-error",
          detail: `preconditions threw: ${e instanceof Error ? e.message : String(e)}`,
        });
      }

      if (!pre.ok) {
        result = failedNow(pre.error, true, "前置校验未通过，未执行任何动作");
      } else {
        let rawRun: Promise<SkillResult<unknown>> | undefined;
        try {
          rawRun = (async () => skill.run(argsValue as never, ctx))();
          result = await withTimeout(rawRun, timeoutMs, `skill:${name}`);
        } catch (e) {
          // withTimeout 超时后 run 仍在后台：吞掉其最终 rejection，避免 unhandledRejection
          rawRun?.catch(() => undefined);
          if (e instanceof TimeoutError) {
            ctrl.abort(new TimeoutError(timeoutMs, `skill:${name}`));
            await safeOnAbort(entry);
            result = { status: "aborted", abortReason: "timeout" };
          } else {
            result = failedNow(
              { kind: "adapter-error", detail: e instanceof Error ? e.message : String(e) },
              false,
              "技能 run 抛出异常（应返回结构化 SkillResult）",
            );
          }
        }
      }

      // abortCurrent 强制中止：结果统一归一为 aborted(reason)
      if (entry.forcedAbort !== null) {
        await safeOnAbort(entry);
        result = { status: "aborted", abortReason: entry.forcedAbort };
      }

      // 收尾：事件 + journal + 清 current + 记 key
      if (result.status === "success") {
        deps.bus.publish(
          "skill-engine",
          "skill.completed",
          {
            skill: name,
            invocationId,
            ...(result.observations !== undefined ? { observations: result.observations } : {}),
          },
          pubOpts,
        );
        safeJournal({
          invocationId,
          skill: name,
          argsJson,
          status: "success",
          ...(corr !== undefined ? { corrId: corr } : {}),
        });
      } else if (result.status === "failed") {
        deps.bus.publish(
          "skill-engine",
          "skill.failed",
          {
            skill: name,
            invocationId,
            reason: result.reason,
            recoverable: result.recoverable,
            ...(result.observations !== undefined ? { observations: result.observations } : {}),
          },
          pubOpts,
        );
        safeJournal({
          invocationId,
          skill: name,
          argsJson,
          status: "failed",
          reasonJson: JSON.stringify(result.reason),
          ...(corr !== undefined ? { corrId: corr } : {}),
        });
      } else {
        deps.bus.publish(
          "skill-engine",
          "skill.aborted",
          { skill: name, invocationId, abortReason: result.abortReason },
          pubOpts,
        );
        safeJournal({
          invocationId,
          skill: name,
          argsJson,
          status: "aborted",
          reasonJson: JSON.stringify({ abortReason: result.abortReason }),
          ...(corr !== undefined ? { corrId: corr } : {}),
        });
      }

      if (key !== undefined) rememberKey(key);
      if (currentEntry === entry) currentEntry = null;
      return result;
    })();

    entry.done = pipeline.then(
      () => undefined,
      () => undefined,
    );
    return pipeline;
  }

  return {
    invoke,
    current(): RunningSkill | null {
      return currentEntry === null ? null : { ...currentEntry.running };
    },
    abortCurrent,
  };
}
