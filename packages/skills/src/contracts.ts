/**
 * 技能契约与执行引擎契约。
 * @doc docs/05-skills-actions.md#52-技能契约iskill必须
 * @doc docs/05-skills-actions.md#53-执行引擎skill-engine
 */
import type {
  FailureReason,
  IEventBus,
  ILogger,
  ItemReq,
  Result,
} from "@voxmind/core";
import type { IActuator, ICapabilities } from "@voxmind/mc-adapter";
import type { IPerceptionQuery, LandmarkRef } from "@voxmind/perception";
import type { RecipeFact, SmeltFact } from "@voxmind/game-data";

// ── 技能可见的知识只读视图（结构化真值子集；由 knowledge 实现兼容形状）──
export interface SkillKbView {
  exists(name: string): boolean;
  getBlock(name: string): { name: string; diggable: boolean; harvestTools: string[] } | null;
  getRecipe(item: string): RecipeFact[] | null;
  getSmelting(item: string): SmeltFact | null;
  requirementsFor(item: string, count?: number): { needed: ItemReq[]; missing: ItemReq[] } | null;
}

// ── 上下文与结果 ──────────────────────────────────────
export interface SkillProgress {
  note?: string;
  percent?: number;
}

export interface SkillContext {
  world: IPerceptionQuery;
  act: IActuator;
  caps: ICapabilities;
  kb: SkillKbView;
  log: ILogger;
  signal: AbortSignal;
  reportProgress(p: SkillProgress): void;
  /** 内部进度注记：仅供重入时参考提示，不构成引擎级断点续跑契约（5.2）。 */
  checkpoint(state: unknown): void;
  /** 地标登记（营地/床/箱子…；经感知层单写者）。 */
  registerLandmark(lm: LandmarkRef): void;
}

export type SkillTag = "reflex" | "reactive" | "longrunning" | "interruptible" | "dangerous" | "core" | "helper";

export type SkillResult<R = unknown> =
  | { status: "success"; value: R; observations?: string }
  | { status: "failed"; reason: FailureReason; recoverable: boolean; observations?: string }
  | { status: "aborted"; abortReason: "preempted" | "cancelled" | "timeout" };

export type Precheck = Result<void, FailureReason>;

export interface SkillEstimate {
  expectedMs?: number;
  risk?: "low" | "medium" | "high";
  notes?: string;
}

export interface ISkill<A = unknown, R = unknown> {
  /** 唯一，命名空间化：'mine.block' / 'craft.item'。 */
  name: string;
  /** 供只读技能契约查询按需披露的用途说明。 */
  description: string;
  /** zod schema（查询时转 JSON Schema，提交时用于确定性校验）。 */
  argsSchema: import("zod").ZodType<A>;
  tags: SkillTag[];
  estimateCost?(args: A, ctx: SkillContext): SkillEstimate;
  preconditions(args: A, ctx: SkillContext): Precheck;
  run(args: A, ctx: SkillContext): Promise<SkillResult<R>>;
  onAbort?(ctx: SkillContext): Promise<void>;
}

// ── 注册表 ────────────────────────────────────────────
export interface SkillDescriptor {
  name: string;
  description: string;
  tags: SkillTag[];
  argsJsonSchema: Record<string, unknown>;
}

export interface ISkillRegistry {
  register(skill: ISkill<never, unknown>): void;
  get(name: string): ISkill<never, unknown> | null;
  list(): SkillDescriptor[];
}

// ── 执行引擎 ──────────────────────────────────────────
export interface InvokeOpts {
  timeoutMs?: number;
  /** 引擎级去重：同 key 在队列/在途中直接拒绝重复入队（不承诺世界级幂等）。 */
  idempotencyKey?: string;
  correlationId?: string;
  /** reflex 技能可抢占当前主技能。 */
  priority?: "main" | "reflex";
}

export interface RunningSkill {
  name: string;
  invocationId: string;
  startedAt: number;
  priority: "main" | "reflex";
}

export interface ISkillEngine {
  invoke<A>(name: string, args: A, opts?: InvokeOpts): Promise<SkillResult<unknown>>;
  current(): RunningSkill | null;
  abortCurrent(reason: "preempted" | "cancelled"): Promise<void>;
}

export interface SkillEngineDeps {
  registry: ISkillRegistry;
  ctxBase: Omit<SkillContext, "signal" | "reportProgress" | "checkpoint">;
  bus: IEventBus;
  clock: import("@voxmind/core").Clock;
  idGen: () => string;
  logger: ILogger;
  defaultTimeoutMs?: number;
  /** 技能生命周期落 journal 的钩子（player-runtime 接 persistence.skillJournal）。 */
  journal?: (entry: {
    invocationId: string;
    skill: string;
    argsJson: string;
    status: "started" | "success" | "failed" | "aborted";
    reasonJson?: string;
    corrId?: string;
  }) => void;
}
