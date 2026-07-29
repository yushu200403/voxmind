/**
 * 仓储契约（全异步 [必须]，docs/12.2）。业务只依赖本文件接口，不依赖引擎。
 * @doc docs/12-persistence-config.md#122-存储抽象仓储接口
 * @doc docs/12-persistence-config.md#123-数据-schema核心表示意
 */
import type { ItemStack, Result, Vec3 } from "@voxmind/core";

// ── 故障注入（混沌测试, docs/9.10.1 / 12.2）────────────
export interface FaultInjector {
  /** 写操作前调用；抛错即注入写失败。op 形如 'memories.insert'。 */
  beforeWrite?(op: string): void;
}

// ── 通用 KV ───────────────────────────────────────────
export interface IKvStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  del(key: string): Promise<void>;
}

// ── 目标栈（03.7）─────────────────────────────────────
export type GoalKind = "goal" | "milestone" | "task" | "step";
export type GoalStatus = "pending" | "active" | "completed" | "abandoned" | "failed";

export interface GoalNodeRow {
  id: string;
  parentId: string | null;
  kind: GoalKind;
  desc: string;
  successCriteria?: string;
  status: GoalStatus;
  attempts: number;
  lastError?: string;
  ord: number;
  ts: number;
}

export interface GoalRepo {
  upsert(node: GoalNodeRow): Promise<void>;
  byId(id: string): Promise<GoalNodeRow | null>;
  tree(): Promise<GoalNodeRow[]>;
  updateStatus(id: string, status: GoalStatus, lastError?: string): Promise<void>;
  bumpAttempts(id: string): Promise<number>;
  /** 检查点恢复：整树替换（事务）。 */
  replaceAll(nodes: GoalNodeRow[]): Promise<void>;
}

// ── 长期记忆（06.3）───────────────────────────────────
export type MemoryType = "episodic" | "semantic" | "procedural" | "reflective";
export type MemorySource = "observed" | "reported" | "inferred";

export interface MemoryRow {
  id: string;
  type: MemoryType;
  content: string;
  entities: string[];
  x?: number;
  y?: number;
  z?: number;
  dimension?: string;
  importance: number;
  source: MemorySource;
  confidence: number;
  createdAt: number;
  lastUsedAt: number;
  archived: boolean;
}

export interface MemorySearchQuery {
  /** 全文检索词（内部经 ftsTokenize 预分词）。 */
  text?: string;
  keywords?: string[];
  near?: Vec3;
  radius?: number;
  type?: MemoryType[];
  k?: number;
  minImportance?: number;
  includeArchived?: boolean;
}

export interface MemoryRepo {
  insert(row: MemoryRow): Promise<void>;
  update(id: string, patch: Partial<Omit<MemoryRow, "id">>): Promise<void>;
  byId(id: string): Promise<MemoryRow | null>;
  search(q: MemorySearchQuery): Promise<MemoryRow[]>;
  touch(id: string, ts: number): Promise<void>;
  archive(id: string): Promise<void>;
  delete(id: string): Promise<void>;
  count(): Promise<number>;
}

// ── 检查点（06.5 / 09.8）──────────────────────────────
export interface CheckpointRow {
  id: string;
  schemaVersion: number;
  blobJson: string;
  ts: number;
}

export interface CheckpointRepo {
  /** 与目标栈游标同事务提交；保留最近 keepN 份。 */
  save(row: CheckpointRow, keepN?: number): Promise<void>;
  latest(): Promise<CheckpointRow | null>;
  list(n: number): Promise<CheckpointRow[]>;
}

// ── 事件日志 / 技能日志 / 库存快照（12.3）──────────────
export interface EventLogRow {
  id: string;
  type: string;
  payloadJson: string;
  corrId?: string;
  ts: number;
}

export interface EventLogRepo {
  append(row: EventLogRow): Promise<void>;
  listSince(ts: number, limit: number): Promise<EventLogRow[]>;
  rotate(maxRows: number): Promise<number>;
}

export interface SkillJournalRow {
  id: string;
  skill: string;
  argsJson: string;
  status: "started" | "success" | "failed" | "aborted";
  reasonJson?: string;
  corrId?: string;
  ts: number;
}

export interface SkillJournalRepo {
  append(row: SkillJournalRow): Promise<void>;
  latest(n: number): Promise<SkillJournalRow[]>;
}

export interface InventorySnapRepo {
  save(ts: number, items: ItemStack[]): Promise<void>;
  latest(): Promise<{ ts: number; items: ItemStack[] } | null>;
}

// ── 控制面：玩家 / 审计 / 成本 / 决策追踪（12.3）────────
export interface PlayerRow {
  id: string;
  name: string;
  mode: "autonomous" | "assistant";
  serverRef: string;
  personaJson: string;
  lang: string;
  configOverridesJson: string;
  status: "created" | "running" | "stopped" | "quarantined";
  createdAt: number;
}

export interface PlayerSettingsUpdate {
  serverRef: string;
  personaJson: string;
  lang: string;
  configOverridesJson: string;
}

export interface PlayerRepo {
  create(row: PlayerRow): Promise<void>;
  byId(id: string): Promise<PlayerRow | null>;
  list(): Promise<PlayerRow[]>;
  updateStatus(id: string, status: PlayerRow["status"]): Promise<void>;
  updateSettings(id: string, update: PlayerSettingsUpdate): Promise<void>;
  updateConfig(id: string, configOverridesJson: string): Promise<void>;
  updatePersona(id: string, personaJson: string, lang: string): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface AuditRow {
  id: string;
  playerId?: string;
  actor: string;
  action: string;
  detailJson: string;
  ts: number;
}

export interface AuditRepo {
  append(row: AuditRow): Promise<void>;
  list(q: { playerId?: string; limit: number }): Promise<AuditRow[]>;
}

export interface CostRow {
  id: string;
  playerId: string;
  agent: string;
  adapter: string;
  endpointId: string;
  model: string;
  inTok: number;
  cachedTok: number;
  outTok: number;
  usd?: number;
  ts: number;
}

export interface CostRepo {
  append(row: CostRow): Promise<void>;
  sumSince(
    playerId: string,
    sinceTs: number,
  ): Promise<{
    inTok: number;
    cachedTok: number;
    outTok: number;
    usd: number;
    usdKnown: boolean;
  }>;
  list(q: { playerId?: string; sinceTs?: number; limit: number }): Promise<CostRow[]>;
}

export interface DecisionTraceRow {
  id: string;
  playerId: string;
  seq: number;
  summaryJson: string;
  detailJson: string;
  corrId?: string;
  createdAt: number;
}

export interface DecisionTraceRepo {
  /**
   * 插入新追踪；同一事务内按 (playerId, seq) 淘汰第 limit 条以前的记录 [必须]。
   * 返回分配的 seq。
   */
  append(row: Omit<DecisionTraceRow, "seq">, limit: number): Promise<number>;
  listSummaries(playerId: string, opts: { limit: number; beforeSeq?: number }): Promise<Array<Omit<DecisionTraceRow, "detailJson">>>;
  detail(playerId: string, id: string): Promise<DecisionTraceRow | null>;
  count(playerId: string): Promise<number>;
}

// ── 打开句柄 ──────────────────────────────────────────
export interface PlayerStores {
  kv: IKvStore;
  goals: GoalRepo;
  memories: MemoryRepo;
  checkpoints: CheckpointRepo;
  eventLog: EventLogRepo;
  skillJournal: SkillJournalRepo;
  inventorySnaps: InventorySnapRepo;
  /** 在线备份（VACUUM INTO 一致快照）。 */
  backupTo(filePath: string): Promise<Result<void>>;
  close(): Promise<void>;
}

export interface ControlStores {
  players: PlayerRepo;
  audit: AuditRepo;
  costs: CostRepo;
  decisionTraces: DecisionTraceRepo;
  kv: IKvStore;
  backupTo(filePath: string): Promise<Result<void>>;
  close(): Promise<void>;
}

export interface OpenStoresOptions {
  faults?: FaultInjector;
}
