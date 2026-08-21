/**
 * 记忆契约：召回、写入管线、上下文装配。
 * @doc docs/06-memory-context.md#67-关键接口汇总
 */
import type { Clock, ILogger, Vec3 } from "@voxmind/core";
import type { Msg } from "@voxmind/model-gateway";
import type { IKvStore, MemorySource, MemoryType } from "@voxmind/persistence";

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
    | "action-log"
    | "conversation-history";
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
  /** 追加已提交的持续会话消息；主决策的轮内草稿不得在验收前调用。 */
  appendMessage(message: Msg, meta?: { kind?: AgentHistoryKind; ts?: number; critical?: boolean }): void;
  /** 追加事件，并在工具在途时附上当前工具详情。 */
  appendEvent(text: string, ts: number, meta?: { critical?: boolean; activityText?: string }): void;
  /** 追加技能/工具执行记录；失败和中断记录默认锚定。 */
  appendExecution(text: string, ts: number, meta?: { critical?: boolean }): void;
  /** 当前正在执行的工具，供并发事件注入上下文。 */
  setActiveTools(tools: Array<{ id: string; name: string; args: unknown }>): void;
  activeExecutionText(): string;
  /** 在模型调用前确保历史不超过保真窗口；失败时保留可审计降级摘要。 */
  compact(): Promise<WorkingMemoryCompactionResult>;
  /** 返回压缩摘要 + 最近高保真消息，顺序可直接交给模型。 */
  conversationMessages(): Msg[];
  /** 便于追踪和测试的历史文本投影。 */
  conversationText(): string;
  /** 等待会话快照写入持久层。 */
  flush(): Promise<void>;
}

export type AgentHistoryKind = "event" | "execution" | "assistant" | "tool" | "context";

export interface AgentHistoryEntry {
  id: string;
  ts: number;
  kind: AgentHistoryKind;
  message: Msg;
  critical: boolean;
}

export interface WorkingMemorySnapshot {
  schemaVersion: 1 | 2;
  summary: string;
  history: AgentHistoryEntry[];
}

export interface WorkingMemoryCompactionResult {
  compacted: boolean;
  compressedCount: number;
  retainedCount: number;
  usedFallback: boolean;
}

export interface WorkingMemoryDeps {
  clock: Clock;
  estimator?: TokenEstimator;
  memory: ILongTermMemory;
  actionLogWindow?: number;
  /** 压缩后保留的最近完整记录数；必须位于 25–50，默认 32。 */
  recentHistoryLimit?: number;
  /** 压缩模型（默认复用 memory-extract 小模型路由，缺失时使用确定性降级摘要）。 */
  router?: import("@voxmind/model-gateway").IModelRouter;
  playerId?: string;
  idGen?: () => string;
  logger?: ILogger;
  /** 可选玩家级 KV；启用后会话历史跨进程恢复。 */
  kv?: IKvStore;
  persistenceKey?: string;
}

/** 粗略 token 估算（中英混合：≈ len/2.5；供预算裁剪，非精确计费）。 */
export type TokenEstimator = (text: string) => number;
