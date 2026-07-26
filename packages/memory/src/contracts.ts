/**
 * 记忆契约：召回、写入管线、上下文装配。
 * @doc docs/06-memory-context.md#67-关键接口汇总
 */
import type { Vec3 } from "@voxmind/core";
import type { MemoryRow, MemorySource, MemoryType } from "@voxmind/persistence";

// ── 召回（6.3.3）──────────────────────────────────────
export interface RecallQuery {
  text?: string;
  keywords?: string[];
  near?: Vec3;
  radius?: number;
  type?: MemoryType[];
  k?: number;
  minImportance?: number;
}

export interface MemoryHit {
  id: string;
  type: MemoryType;
  content: string;
  importance: number;
  source: MemorySource;
  confidence: number;
  createdAt: number;
  position?: Vec3;
  /** 新鲜度标注（注入上下文时展示）。 */
  ageNote: string;
}

// ── 写入（6.3.2）──────────────────────────────────────
export interface SemanticFact {
  content: string;
  entities?: string[];
  position?: Vec3;
  dimension?: string;
  importance?: number;
  source: MemorySource;
  confidence?: number;
  type?: MemoryType;
}

export interface EpisodeMaterial {
  /** 素材文本（动作日志摘要/事件/子 Agent 结论）。 */
  text: string;
  kind: "action-log" | "event" | "delegation-summary" | "death" | "milestone";
  ts: number;
  position?: Vec3;
  dimension?: string;
}

export interface ILongTermMemory {
  recall(q: RecallQuery): Promise<MemoryHit[]>;
  /** 异步提炼写入（extract→resolve→store）；不阻塞决策。 */
  ingest(episode: EpisodeMaterial): Promise<void>;
  /** 直接写事实（地标沉淀等确定性来源）。 */
  writeFact(fact: SemanticFact): Promise<void>;
  /** 软遗忘/归档扫描（定期调用）。 */
  maintain(): Promise<{ archived: number }>;
  count(): Promise<number>;
}

// ── 上下文装配（6.2；供 cognition 使用）────────────────
export interface ContextBlock {
  kind:
    | "system"
    | "persona"
    | "goal-stack"
    | "world-snapshot"
    | "event-digest"
    | "retrieved-memory"
    | "retrieved-knowledge"
    | "action-log";
  text: string;
  priority: number;
  cacheable: boolean;
}

export interface AssembledContext {
  blocks: ContextBlock[];
  /** 拼接后的 user 消息文本（system 单独走 system 字段）。 */
  systemText: string;
  userText: string;
  tokenEstimate: number;
  droppedBlocks: string[];
}

export interface AssembleInput {
  systemPrompt: string;
  personaText: string;
  goalStackText: string;
  worldSnapshotText: string;
  eventDigestText: string;
  memoryQuery?: RecallQuery;
  knowledgePrefetchText?: string;
  actionLogText: string;
  tokenBudget: number;
}

export interface IWorkingMemory {
  assemble(input: AssembleInput): Promise<AssembledContext>;
  /** 滚动动作日志：追加并按窗口压缩。 */
  appendAction(note: string, ts: number): void;
  actionLogText(): string;
}

/** 粗略 token 估算（中英混合：≈ len/2.5；供预算裁剪，非精确计费）。 */
export type TokenEstimator = (text: string) => number;
