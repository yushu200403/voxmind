/**
 * 知识库契约：A 结构化真值 / B 全文检索 / C 科技树 / 接地闸。
 * 工具命名以 docs/07.10 为单一事实源。
 * @doc docs/07-knowledge-base.md#710-对-ai-暴露的知识工具汇总供-03-注册
 */
import type { ItemReq } from "@voxmind/core";
import type { BiomeFact, BlockRefFact, FoodFact, MobRefFact, RecipeFact, SmeltFact } from "./facts-types";

export type { MobRefFact };

// ── A 层：结构化事实（7.3）────────────────────────────
export interface ExistsVerdict {
  exists: boolean;
  canonical?: string;
  kind?: "item" | "block" | "entity";
}

export interface MaterialTreeNode {
  item: string;
  count: number;
  /** 可选配方分支（每个分支是一组原料）。 */
  recipes: Array<{ ingredients: ItemReq[]; requiresTable: boolean }>;
  /** 递归子需求（首选分支展开）；循环处标记 cyclic。 */
  children: MaterialTreeNode[];
  cyclic?: boolean;
  unknown?: boolean;
}

export interface IStructuredKB {
  exists(name: string): ExistsVerdict;
  getItem(name: string): {
    name: string;
    displayName: string;
    zhName?: string;
    stackSize: number;
    maxDurability?: number;
  } | null;
  getBlock(name: string): BlockRefFact | null;
  getRecipe(item: string): RecipeFact[] | null;
  getSmelting(item: string): SmeltFact | null;
  whatCanCraftFrom(items: string[]): string[];
  requirementsFor(item: string, count?: number): MaterialTreeNode | null;
  getMob(name: string): MobRefFact | null;
  getBiome(name: string): BiomeFact | null;
  getFood(name: string): FoodFact | null;
}

// ── B 层：攻略全文检索（7.4）──────────────────────────
export interface SearchHit {
  docId: string;
  title: string;
  snippet: string;
  score: number;
  tags: string[];
  source: string;
  lang: string;
}

export interface DocContent {
  docId: string;
  title: string;
  sections: Array<{ heading: string; text: string }>;
  source: string;
  license: string;
  lang: string;
}

export interface IDocKB {
  search(keywords: string, opts?: { topK?: number; tags?: string[]; lang?: "zh" | "en" | "auto" }): SearchHit[];
  read(docId: string, section?: string): DocContent | null;
  /** 确定性实现：同义词典 + 索引词频 + 前缀匹配（不走模型）。 */
  suggestKeywords(topic: string): string[];
}

// ── C 层：科技树（7.5）────────────────────────────────
export type TechNodeKind = "item" | "capability" | "milestone";

export interface TechNode {
  id: string;
  kind: TechNodeKind;
  /** 这条常见进度参考路线中的前置节点；不是目标在开放世界中的完备必要条件。 */
  requires: string[];
  needsItems?: ItemReq[];
  gatedBy?: string[];
  /** 指向 B 层攻略 docId 的可选弱引用；未覆盖允许为空。 */
  hint?: string;
  desc: string;
}

export interface ITechTree {
  /** 到目标的一条常见拓扑参考链；不覆盖探索、战利品、交易等所有替代路径。 */
  pathTo(goal: string): TechNode[] | null;
  /** 参考图中当前满足前置的候选节点；不是 Agent 必须选择的下一步。 */
  nextAchievable(inventory: Record<string, number>, capabilities: Set<string>): TechNode[];
  /** 仅确认目标为已知科技节点或真实原版对象，不证明当前世界状态下可达。 */
  validateGoal(goal: string): { valid: boolean; reason?: string };
  node(id: string): TechNode | null;
}

// ── 接地闸（7.6 [必须]，确定性代码）────────────────────
export interface GroundingVerdict {
  allowed: boolean;
  /** 否决原因（面向模型的可读反馈，如"X 在原版 1.21.1 不存在"）。 */
  reason?: string;
  canonical?: string;
  /** 否决时可选的可信近似词；没有可靠建议时省略。 */
  suggestions?: string[];
}

export interface IGroundingGuard {
  /** 校验目标/物品/配方存在性与可达性（goal 可为 tech 节点 id 或物品名）。 */
  check(goalOrItem: string): GroundingVerdict;
}

// ── 聚合 ──────────────────────────────────────────────
export interface IKnowledgeBase {
  facts: IStructuredKB;
  docs: IDocKB;
  tech: ITechTree;
  guard: IGroundingGuard;
  /** 运行时知识集信息；buildId 是确定性诊断标识，不代表内容哈希或独立构建产物。 */
  status(): { mcVersion: string; buildId: string; docCount: number };
}
