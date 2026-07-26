/**
 * 长期记忆 + 工作记忆装配实现（M1）。
 * @doc docs/06-memory-context.md#62-短期记忆上下文装配与压缩
 * @doc docs/06-memory-context.md#63-长期记忆mem0-式设计
 * @doc prompts/memory-extract.md
 *
 * 要点：
 *  - LongTermMemory：落 persistence.MemoryRepo；recall 映射 MemoryHit + ageNote + touch；
 *  - ingest：MVP ADD-only + 去重（同 entities 且 content 前 80 字符相同→跳过）+ 软遗忘（docs 6.3.2
 *    允许的降级路径）；death/milestone/delegation-summary 走规则成文；其余素材有 router 时走
 *    chatStructured('memory-extract')，失败/无 router 降级为跳过 + logger.warn（不静默）；
 *  - maintain：importance*0.7 + recency*0.3 组合分升序归档到 maxRows 量内；
 *  - 全部方法不向调用方抛错（内部 catch + logger.error，写入失败不砸决策主线）；
 *  - WorkingMemory.assemble：按 ContextBlock.priority（docs 6.2.2）预算裁剪，system 永不丢。
 */
import { z } from "zod";
import type { Clock, ILogger, Vec3 } from "@voxmind/core";
import type { ChatRequest, IModelRouter } from "@voxmind/model-gateway";
import type { MemoryRepo, MemoryRow, MemorySearchQuery, MemorySource, MemoryType } from "@voxmind/persistence";
import type {
  AssembledContext,
  AssembleInput,
  ContextBlock,
  EpisodeMaterial,
  ILongTermMemory,
  IWorkingMemory,
  MemoryHit,
  RecallQuery,
  SemanticFact,
  TokenEstimator,
} from "./contracts";

// ── token 估算 ────────────────────────────────────────

/** 粗略 token 估算：ceil(ascii 字符数/4 + 非 ascii（CJK 等）字符数/1.6)，逐字符分类统计。 */
export const estimateTokens: TokenEstimator = (text) => {
  let ascii = 0;
  let cjk = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else cjk += 1;
  }
  if (ascii === 0 && cjk === 0) return 0;
  return Math.ceil(ascii / 4 + cjk / 1.6);
};

// ── 新鲜度标注 ────────────────────────────────────────

/** (now-createdAt) → "x秒/分钟/小时/天前"。 */
function formatAgeNote(nowMs: number, createdAtMs: number): string {
  const diffSec = Math.floor(Math.max(0, nowMs - createdAtMs) / 1000);
  if (diffSec < 60) return `${diffSec}秒前`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}小时前`;
  return `${Math.floor(hour / 24)}天前`;
}

// ── 模型抽取（memory-extract 档，形状同 prompts/memory-extract.md）──

const extractedMemorySchema = z.object({
  type: z.enum(["episodic", "semantic", "procedural", "reflective"]),
  content: z.string().min(1),
  entities: z.array(z.string()),
  x: z.number().nullable(),
  y: z.number().nullable(),
  z: z.number().nullable(),
  importance: z.number().min(0).max(1),
  source: z.enum(["observed", "reported", "inferred"]),
});

const extractResponseSchema = z.object({
  memories: z.array(extractedMemorySchema),
});

/**
 * 抽取指令（与 prompts/memory-extract.md v1 同步维护；prompt 文件是评审基线，
 * 这里内联避免库代码在运行期做文件定位）。
 */
const EXTRACT_SYSTEM_PROMPT = [
  "你是 AI 玩家的记忆提炼器。给你一段近期经历素材（动作日志/事件/结论），抽取值得长期记住的记忆候选。",
  "只抽有复用价值的：地点坐标、教训、行之有效的做法、关于这个世界的稳定事实；一次性琐事不抽。",
  "source 分级：直接观测=observed；他人聊天说的=reported；你推断的=inferred。坐标必须来自素材原文，禁止编造。",
  '严格输出 JSON：{"memories":[{"type":"episodic|semantic|procedural|reflective","content":"≤80字中文","entities":["canonical_id"],"x":null,"y":null,"z":null,"importance":0.0~1.0,"source":"observed|reported|inferred"}]}。没有值得记的输出 {"memories":[]}。',
].join("\n");

function buildExtractUserText(ep: EpisodeMaterial): string {
  const pos = ep.position !== undefined ? `\n位置：[${ep.position.x}, ${ep.position.y}, ${ep.position.z}]` : "";
  const dim = ep.dimension !== undefined ? `\n维度：${ep.dimension}` : "";
  return `素材种类：${ep.kind}\n时间戳：${ep.ts}${pos}${dim}\n素材内容：\n${ep.text}`;
}

/** 模型抽取来源 → 写库置信度。 */
const CONFIDENCE_BY_SOURCE: Record<MemorySource, number> = {
  observed: 0.9,
  reported: 0.6,
  inferred: 0.5,
};

/** 规则成文路径（确定性素材，直接结构化写入，source=observed）。 */
const RULE_KINDS: Partial<Record<EpisodeMaterial["kind"], { label: string; importance: number }>> = {
  death: { label: "死亡", importance: 0.9 },
  milestone: { label: "里程碑", importance: 0.8 },
  "delegation-summary": { label: "委派结论", importance: 0.6 },
};

/** 查重比对的 content 前缀长度。 */
const DEDUP_PREFIX_LEN = 80;

// ── 长期记忆 ──────────────────────────────────────────

export function createLongTermMemory(deps: {
  repo: MemoryRepo;
  clock: Clock;
  idGen: () => string;
  logger: ILogger;
  router?: IModelRouter;
  playerId: string;
  maxRows?: number;
}): ILongTermMemory {
  const { repo, clock, idGen, playerId } = deps;
  const logger = deps.logger.child({ module: "memory" });
  const router = deps.router;
  const maxRows = deps.maxRows ?? 5000;

  const toHit = (row: MemoryRow, nowMs: number): MemoryHit => ({
    id: row.id,
    type: row.type,
    content: row.content,
    importance: row.importance,
    source: row.source,
    confidence: row.confidence,
    createdAt: row.createdAt,
    ...(row.x !== undefined && row.y !== undefined && row.z !== undefined
      ? { position: { x: row.x, y: row.y, z: row.z } }
      : {}),
    ageNote: formatAgeNote(nowMs, row.createdAt),
  });

  /** 查重：同 entities 检索既有记忆，content 前 80 字符相同视为重复。 */
  async function isDuplicate(content: string, entities: string[]): Promise<boolean> {
    const q: MemorySearchQuery = entities.length > 0 ? { keywords: entities, k: 100 } : { k: 200 };
    const rows = await repo.search(q);
    const prefix = content.slice(0, DEDUP_PREFIX_LEN);
    return rows.some((r) => r.content.slice(0, DEDUP_PREFIX_LEN) === prefix);
  }

  /** 统一写入：可选查重 → 落 MemoryRow。返回是否真的写入。 */
  async function insertRow(p: {
    type: MemoryType;
    content: string;
    entities: string[];
    position?: Vec3;
    dimension?: string;
    importance: number;
    source: MemorySource;
    confidence: number;
    dedupe: boolean;
  }): Promise<boolean> {
    if (p.dedupe && (await isDuplicate(p.content, p.entities))) {
      logger.debug("memory.ingest.duplicate_skipped", { prefix: p.content.slice(0, DEDUP_PREFIX_LEN) });
      return false;
    }
    const now = clock.now();
    const row: MemoryRow = {
      id: idGen(),
      type: p.type,
      content: p.content,
      entities: p.entities,
      ...(p.position !== undefined ? { x: p.position.x, y: p.position.y, z: p.position.z } : {}),
      ...(p.dimension !== undefined ? { dimension: p.dimension } : {}),
      importance: p.importance,
      source: p.source,
      confidence: p.confidence,
      createdAt: now,
      lastUsedAt: now,
      archived: false,
    };
    await repo.insert(row);
    return true;
  }

  /** 规则成文：`标签：素材文本（位置 [x, y, z]，维度 …）`。 */
  function ruleContent(label: string, ep: EpisodeMaterial): string {
    const parts: string[] = [];
    if (ep.position !== undefined) parts.push(`位置 [${ep.position.x}, ${ep.position.y}, ${ep.position.z}]`);
    if (ep.dimension !== undefined) parts.push(`维度 ${ep.dimension}`);
    const suffix = parts.length > 0 ? `（${parts.join("，")}）` : "";
    return `${label}：${ep.text}${suffix}`;
  }

  async function ingestByExtract(ep: EpisodeMaterial, r: IModelRouter): Promise<void> {
    const req: ChatRequest = {
      system: EXTRACT_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildExtractUserText(ep) }],
      maxTokens: 1024,
      temperature: 0,
      metadata: { agentId: "memory-extract", correlationId: idGen(), playerId },
    };
    let extracted: z.infer<typeof extractResponseSchema>;
    try {
      const res = await r.chatStructured("memory-extract", req, extractResponseSchema);
      if (!res.ok) {
        // 降级规则路径：action-log/event 属非关键素材，跳过但不静默
        logger.warn("memory.ingest.extract_failed_skipped", { kind: ep.kind, ts: ep.ts, error: res.error.kind });
        return;
      }
      extracted = res.value.value;
    } catch (e) {
      logger.warn("memory.ingest.extract_threw_skipped", { kind: ep.kind, ts: ep.ts, error: String(e) });
      return;
    }
    for (const m of extracted.memories) {
      const position = m.x !== null && m.y !== null && m.z !== null ? { x: m.x, y: m.y, z: m.z } : undefined;
      await insertRow({
        type: m.type,
        content: m.content,
        entities: m.entities,
        ...(position !== undefined ? { position } : {}),
        ...(ep.dimension !== undefined ? { dimension: ep.dimension } : {}),
        importance: m.importance,
        source: m.source,
        confidence: CONFIDENCE_BY_SOURCE[m.source],
        dedupe: true,
      });
    }
  }

  return {
    async recall(q: RecallQuery): Promise<MemoryHit[]> {
      try {
        const sq: MemorySearchQuery = {
          ...(q.text !== undefined ? { text: q.text } : {}),
          ...(q.keywords !== undefined ? { keywords: q.keywords } : {}),
          ...(q.near !== undefined ? { near: q.near } : {}),
          ...(q.radius !== undefined ? { radius: q.radius } : {}),
          ...(q.type !== undefined ? { type: q.type } : {}),
          ...(q.k !== undefined ? { k: q.k } : {}),
          ...(q.minImportance !== undefined ? { minImportance: q.minImportance } : {}),
        };
        const rows = await repo.search(sq);
        const now = clock.now();
        // touch 是"使用痕迹"副作用写：失败降级为告警，不丢掉已召回的结果
        try {
          for (const r of rows) await repo.touch(r.id, now);
        } catch (e) {
          logger.warn("memory.recall.touch_failed", { error: String(e) });
        }
        return rows.map((r) => toHit(r, now));
      } catch (e) {
        logger.error("memory.recall.failed", { error: String(e) });
        return [];
      }
    },

    async ingest(episode: EpisodeMaterial): Promise<void> {
      try {
        const rule = RULE_KINDS[episode.kind];
        if (rule !== undefined) {
          await insertRow({
            type: "episodic",
            content: ruleContent(rule.label, episode),
            entities: [],
            ...(episode.position !== undefined ? { position: episode.position } : {}),
            ...(episode.dimension !== undefined ? { dimension: episode.dimension } : {}),
            importance: rule.importance,
            source: "observed",
            confidence: 0.9,
            dedupe: true,
          });
          return;
        }
        if (router === undefined) {
          logger.warn("memory.ingest.no_router_skipped", { kind: episode.kind, ts: episode.ts });
          return;
        }
        await ingestByExtract(episode, router);
      } catch (e) {
        logger.error("memory.ingest.failed", { kind: episode.kind, error: String(e) });
      }
    },

    async writeFact(fact: SemanticFact): Promise<void> {
      try {
        await insertRow({
          type: fact.type ?? "semantic",
          content: fact.content,
          entities: fact.entities ?? [],
          ...(fact.position !== undefined ? { position: fact.position } : {}),
          ...(fact.dimension !== undefined ? { dimension: fact.dimension } : {}),
          importance: fact.importance ?? 0.5,
          source: fact.source,
          confidence: fact.confidence ?? 0.9,
          dedupe: false,
        });
      } catch (e) {
        logger.error("memory.writeFact.failed", { error: String(e) });
      }
    },

    async maintain(): Promise<{ archived: number }> {
      let archived = 0;
      try {
        const active = await repo.search({ k: 1_000_000 });
        if (active.length <= maxRows) return { archived: 0 };
        let minLast = Infinity;
        let maxLast = -Infinity;
        for (const r of active) {
          if (r.lastUsedAt < minLast) minLast = r.lastUsedAt;
          if (r.lastUsedAt > maxLast) maxLast = r.lastUsedAt;
        }
        const span = maxLast - minLast;
        const score = (r: MemoryRow): number =>
          r.importance * 0.7 + (span > 0 ? (r.lastUsedAt - minLast) / span : 1) * 0.3;
        const sorted = [...active].sort(
          (a, b) => score(a) - score(b) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
        );
        const target = active.length - maxRows;
        for (let i = 0; i < target; i++) {
          const r = sorted[i];
          if (r === undefined) break;
          await repo.archive(r.id);
          archived += 1;
        }
        logger.info("memory.maintain.archived", { archived, maxRows });
      } catch (e) {
        // 中途失败：不抛给调用方，且保留已成功归档的部分计数
        logger.error("memory.maintain.failed", { error: String(e), archived });
      }
      return { archived };
    },

    async count(): Promise<number> {
      try {
        return await repo.count();
      } catch (e) {
        logger.error("memory.count.failed", { error: String(e) });
        return 0;
      }
    },
  };
}

// ── 工作记忆装配 ──────────────────────────────────────

/** 块元数据（priority/cacheable 按 docs/6.2.2；header 为 userText 段标题，system 无标题）。 */
const BLOCK_META: Record<ContextBlock["kind"], { priority: number; cacheable: boolean; header: string | null }> = {
  system: { priority: 100, cacheable: true, header: null },
  persona: { priority: 90, cacheable: true, header: "[人设]" },
  "goal-stack": { priority: 80, cacheable: false, header: "[当前目标]" },
  "world-snapshot": { priority: 70, cacheable: false, header: "[世界状态]" },
  "event-digest": { priority: 60, cacheable: false, header: "[近期事件]" },
  "retrieved-memory": { priority: 50, cacheable: false, header: "[相关记忆]" },
  "retrieved-knowledge": { priority: 40, cacheable: false, header: "[背景知识]" },
  "action-log": { priority: 30, cacheable: false, header: "[近期动作]" },
};

const SOURCE_LABEL: Record<MemorySource, string> = {
  observed: "观测",
  reported: "转述",
  inferred: "推断",
};

export function createWorkingMemory(deps: {
  clock: Clock;
  estimator?: TokenEstimator;
  memory: ILongTermMemory;
  actionLogWindow?: number;
}): IWorkingMemory {
  const estimate = deps.estimator ?? estimateTokens;
  const windowSize = deps.actionLogWindow ?? 40;
  // TODO(docs/6.2.2): M1 先用简单滚动窗口（超出丢最旧）；滚动摘要（较旧片段小模型压缩）后续接入。
  const actions: Array<{ note: string; ts: number }> = [];

  const renderBlock = (b: ContextBlock): string => {
    const header = BLOCK_META[b.kind].header;
    return header === null ? b.text : `${header}\n${b.text}`;
  };

  return {
    appendAction(note: string, ts: number): void {
      actions.push({ note, ts });
      while (actions.length > windowSize) actions.shift();
    },

    actionLogText(): string {
      return [...actions]
        .sort((a, b) => a.ts - b.ts)
        .map((a) => a.note)
        .join("\n");
    },

    async assemble(input: AssembleInput): Promise<AssembledContext> {
      const mk = (kind: ContextBlock["kind"], text: string): ContextBlock => ({
        kind,
        text,
        priority: BLOCK_META[kind].priority,
        cacheable: BLOCK_META[kind].cacheable,
      });

      // system 永远在场；其余空段不生成块
      const blocks: ContextBlock[] = [mk("system", input.systemPrompt)];
      if (input.personaText.trim() !== "") blocks.push(mk("persona", input.personaText));
      if (input.goalStackText.trim() !== "") blocks.push(mk("goal-stack", input.goalStackText));
      if (input.worldSnapshotText.trim() !== "") blocks.push(mk("world-snapshot", input.worldSnapshotText));
      if (input.eventDigestText.trim() !== "") blocks.push(mk("event-digest", input.eventDigestText));
      if (input.memoryQuery !== undefined) {
        const hits = await deps.memory.recall(input.memoryQuery);
        if (hits.length > 0) {
          const lines = hits.map((h) => `- ${h.content}（${h.ageNote}，来源：${SOURCE_LABEL[h.source]}）`);
          blocks.push(mk("retrieved-memory", lines.join("\n")));
        }
      }
      const knowledge = input.knowledgePrefetchText;
      if (knowledge !== undefined && knowledge.trim() !== "") blocks.push(mk("retrieved-knowledge", knowledge));
      if (input.actionLogText.trim() !== "") blocks.push(mk("action-log", input.actionLogText));

      blocks.sort((a, b) => b.priority - a.priority);

      // 预算裁剪：从低 priority 起整块丢弃直到预算内；system 永不丢
      const tokenOf = new Map<ContextBlock, number>();
      let total = 0;
      for (const b of blocks) {
        const t = estimate(renderBlock(b));
        tokenOf.set(b, t);
        total += t;
      }
      const kept: ContextBlock[] = [...blocks];
      const droppedBlocks: string[] = [];
      while (total > input.tokenBudget) {
        let idx = -1;
        for (let i = kept.length - 1; i >= 0; i--) {
          const b = kept[i];
          if (b !== undefined && b.kind !== "system") {
            idx = i;
            break;
          }
        }
        if (idx < 0) break; // 只剩 system，永不丢
        const removed = kept.splice(idx, 1)[0];
        if (removed !== undefined) {
          droppedBlocks.push(removed.kind);
          total -= tokenOf.get(removed) ?? 0;
        }
      }

      const systemBlock = kept.find((b) => b.kind === "system");
      const userText = kept
        .filter((b) => b.kind !== "system")
        .map(renderBlock)
        .join("\n\n");
      return {
        blocks: kept,
        systemText: systemBlock?.text ?? "",
        userText,
        tokenEstimate: total,
        droppedBlocks,
      };
    },
  };
}
