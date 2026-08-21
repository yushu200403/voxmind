/**
 * 认知层契约：判定、决策输出、目标栈、工具注册、追踪。
 * @doc docs/03-agents-orchestration.md#34-分层判定gatekeeper成本与响应的核心
 * @doc docs/03-agents-orchestration.md#353-决策输出-schema节选
 */
import { z } from "zod";
import type { VoxEvent } from "@voxmind/core";
import type {
  GoalKind,
  GoalNodeRow,
  GoalStatus,
  GoalSuccessPredicate,
} from "@voxmind/persistence";

// ── Gatekeeper（3.4）──────────────────────────────────
export type Disposition = "REFLEX" | "WAKE_NOW" | "BUFFER" | "IGNORE";

export interface GatekeeperVerdict {
  disposition: Disposition;
  priority: "reflex" | "high" | "normal" | "low";
  importance: number;
  reason: string;
  reflexSkill?: string;
  /** 判定出自哪一级（观测/测试用）。 */
  tier: 0 | 1 | 2;
}

/** Tier2 结构化输出 schema（8.5 结构化经此校验）。 */
export const Tier2OutputSchema = z.object({
  disposition: z.enum(["WAKE_NOW", "BUFFER", "IGNORE"]),
  priority: z.enum(["high", "normal", "low"]),
  importance: z.number().min(0).max(1),
  reason: z.string(),
});

export interface IGatekeeper {
  judge(e: VoxEvent): Promise<GatekeeperVerdict>;
}

// ── 事件 digest 缓冲（3.4 [必须]）─────────────────────
export interface DigestEntry {
  eventType: string;
  summary: string;
  importance: number;
  ts: number;
  count: number;
  /** 语义稳定签名；态势条目优先按此合并。 */
  signature?: string;
}

export interface IDigestBuffer {
  add(entry: DigestEntry): void;
  /** 取出并清空（唤醒时注入决策上下文）。 */
  drain(): DigestEntry[];
  peek(): DigestEntry[];
  size(): number;
  totalImportance(): number;
}

// ── 决策输出（3.5.3）──────────────────────────────────
const GoalSuccessCheckSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("inventory_at_least"),
    item: z.string().min(1),
    count: z.number().int().min(1).max(2304),
  }),
  z.object({
    kind: z.literal("nearby_block"),
    block: z.string().min(1),
    radius: z.number().min(1).max(16),
  }),
  z.object({
    kind: z.literal("environment_phase"),
    phase: z.enum(["dawn", "day", "dusk", "night"]),
  }),
  z.object({
    kind: z.literal("landmark_known"),
    landmark: z.enum([
      "spawn",
      "bed",
      "home",
      "chest",
      "crafting_table",
      "furnace",
      "ore_vein",
      "village",
      "portal",
      "custom",
    ]),
  }),
  z.object({
    kind: z.literal("position_near"),
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    radius: z.number().positive().max(256),
    dimension: z.enum(["overworld", "the_nether", "the_end"]).optional(),
  }),
]);

const CanonicalGoalSuccessPredicateSchema = z
  .object({
    allOf: z.array(GoalSuccessCheckSchema).min(1).max(8).optional(),
    anyOf: z.array(GoalSuccessCheckSchema).min(1).max(8).optional(),
  })
  .refine((predicate) => predicate.allOf !== undefined || predicate.anyOf !== undefined, {
    message: "successPredicate 至少需要 allOf 或 anyOf",
  });

/**
 * 模型常把“所有检查项”自然地输出成数组。输入边界兼容这种等价短写，进入领域层前
 * 统一规范化为 { allOf }，避免让无关的包装格式使整轮有效决策作废。
 */
export const GoalSuccessPredicateSchema: z.ZodType<GoalSuccessPredicate> = z.preprocess(
  (value) => (Array.isArray(value) ? { allOf: value } : value),
  CanonicalGoalSuccessPredicateSchema,
);

const CanonicalGoalOpSchema = z.object({
  op: z.enum(["push", "update", "complete", "abandon", "reprioritize"]),
  node: z.object({
    id: z.string(),
    kind: z.enum(["goal", "milestone", "task", "step"]),
    desc: z.string(),
    parentId: z.string().nullable().optional(),
    successCriteria: z.string().optional(),
    successPredicate: GoalSuccessPredicateSchema.optional(),
  }),
});

/**
 * complete / abandon / reprioritize 的领域含义只依赖稳定 ID。模型重复抄写 kind/desc
 * 不增加任何真实性保证，反而会让一个语义明确的终态操作因无关字段缺失而整轮失败。
 * 输入边界因此接受 {op,node:{id}}（以及等价的 {op,id}），再规范化到既有领域类型；
 * push / update 仍要求完整节点，因为它们确实在创建或改变目标定义。
 */
export const GoalOpSchema = z.preprocess((value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!["complete", "abandon", "reprioritize"].includes(String(record["op"]))) return value;
  const rawNode = record["node"];
  const node =
    typeof rawNode === "object" && rawNode !== null && !Array.isArray(rawNode)
      ? (rawNode as Record<string, unknown>)
      : typeof record["id"] === "string"
        ? { id: record["id"] }
        : null;
  if (node === null || typeof node["id"] !== "string") return value;
  return {
    ...record,
    node: { kind: "goal", desc: "", ...node },
  };
}, CanonicalGoalOpSchema);
export type GoalOp = z.infer<typeof GoalOpSchema>;

export const NextActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("skill"),
    skill: z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }),
  }),
  z.object({
    kind: z.literal("server_command"),
    serverCommand: z.object({ text: z.string().startsWith("/") }),
  }),
  z.object({
    kind: z.literal("delegate"),
    delegate: z.object({ agent: z.string(), brief: z.string() }),
  }),
  z.object({
    kind: z.literal("wait"),
    wait: z.object({
      reason: z.string(),
      untilEvent: z.string().optional(),
      timeoutSec: z.number().positive(),
    }),
  }),
]);
export type NextAction = z.infer<typeof NextActionSchema>;

export const DecisionOutputSchema = z.object({
  reasoningDigest: z.string(),
  goalOps: z.array(GoalOpSchema),
  nextAction: NextActionSchema,
  sayToPlayer: z.string().nullable(),
});
export type DecisionOutput = z.infer<typeof DecisionOutputSchema>;

// ── 目标栈（3.7）──────────────────────────────────────
export class GoalStackValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalStackValidationError";
  }
}

export interface IGoalStack {
  tree(): Promise<GoalNodeRow[]>;
  /** 决策收束后一次性原子应用 goalOps（3.5.2）。 */
  apply(ops: GoalOp[], ts: number): Promise<void>;
  /** 当前活跃任务链（goal→…→当前叶子）。 */
  activePath(): Promise<GoalNodeRow[]>;
  markStatus(id: string, status: GoalStatus, lastError?: string): Promise<void>;
  bumpAttempts(id: string): Promise<number>;
  /** 文本投影（上下文装配用，精简）。 */
  projectText(): Promise<string>;
  /** 检查点恢复。 */
  restore(nodes: GoalNodeRow[]): Promise<void>;
}

export type { GoalKind, GoalNodeRow, GoalStatus };

// ── 工具注册与最小权限（3.9 / 3.14）────────────────────
export interface CognitionToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 执行器：返回注入回上下文的观察文本。抛错=工具失败（回灌错误文本）。 */
  execute(args: unknown, ctx: { correlationId: string }): Promise<string>;
  readonly_: true;
}

export interface IToolRegistry {
  register(tool: CognitionToolDef): void;
  /** 授权工具集（越权调用拒绝 + 审计）。 */
  grant(agentId: string, toolNames: string[]): void;
  forAgent(agentId: string): CognitionToolDef[];
  invoke(agentId: string, name: string, args: unknown, ctx: { correlationId: string }): Promise<string>;
}

// ── Agent 定义（3.9）──────────────────────────────────
export interface AgentDef {
  id: string;
  role: string;
  systemPromptId: string;
  tools: string[];
  /** 模型路由键（8.3）。 */
  model: string;
  budgets: { steps: number; tokens: number; timeoutSec: number };
}

// ── 决策追踪（3.13）───────────────────────────────────
export type DecisionTriggerDetail =
  | { kind: "event"; eventType: string }
  | { kind: "skill-finished"; skill: string; ok: boolean; detail?: string }
  | {
      kind: "situation";
      key: string;
      revision: number;
      lane: SituationLane;
      summary: string;
    }
  | { kind: "buffer-threshold" }
  | { kind: "periodic" }
  | { kind: "player-command"; text: string }
  | { kind: "recovery"; note: string };

export interface DecisionTrace {
  id: string;
  ts: number;
  trigger: string;
  /** 供追踪界面解释本轮为何被唤醒；旧记录可能没有该字段。 */
  triggerDetail?: DecisionTriggerDetail;
  correlationId: string;
  summary: {
    reasoningDigest: string;
    nextAction: string;
    goalChanged: boolean;
    outcome?: string;
  };
  detail: {
    contextBlocks: string[];
    modelInputChars: number;
    /** 本轮所有模型往返的请求次数。 */
    modelCalls: number;
    /** 系统提示、消息与工具定义在每次往返中重发的累计字符数。 */
    modelRequestChars: number;
    toolCalls: Array<{ name: string; args: unknown; resultPreview: string }>;
    decision: DecisionOutput | null;
    error?: string;
    durationMs: number;
    usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
    modelUsed?: string;
  };
}

export type TraceSink = (t: DecisionTrace) => void;

// ── 态势调度 ──────────────────────────────────────────
export type SituationLane = "P1" | "P2" | "P3";
export type SituationStatus = "opened" | "updated" | "resolved";

export interface SituationWake {
  kind: "situation";
  key: string;
  revision: number;
  lane: SituationLane;
  summary: string;
  invalidatesDecision: boolean;
}

// ── 唤醒触发 ──────────────────────────────────────────
export type WakeTrigger =
  | { kind: "event"; event: VoxEvent }
  | { kind: "skill-finished"; skill: string; ok: boolean; detail?: string }
  | SituationWake
  | { kind: "buffer-threshold" }
  | { kind: "periodic" }
  | { kind: "player-command"; text: string }
  | { kind: "recovery"; note: string };
