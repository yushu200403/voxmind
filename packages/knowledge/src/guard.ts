/**
 * 反幻觉接地闸（docs/07.6 [必须]，确定性代码非 LLM）。
 * check(goalOrItem)：
 *   1) 科技树节点（含 canonicalize 解析）→ allowed；
 *   2) A 层 exists（canonicalize 成功）→ allowed（配方缺失不在此拦截，交技能层核验）；
 *   3) 都不是 → 否决：reason「X 在原版 1.21.1 中不存在」+ 可选 suggestions。
 *      suggestions 只来自同义/前缀近似；没有可靠近似时不拿科技树路线充当替代答案。
 */
import type { GroundingVerdict, IDocKB, IGroundingGuard, IStructuredKB, ITechTree } from "./contracts";

export function createGroundingGuard(deps: {
  facts: IStructuredKB;
  docs: IDocKB;
  tech: ITechTree;
}): IGroundingGuard {
  function check(goalOrItem: string): GroundingVerdict {
    const node = deps.tech.node(goalOrItem);
    if (node !== null) return { allowed: true, canonical: node.id };

    const verdict = deps.facts.exists(goalOrItem);
    if (verdict.exists) {
      return {
        allowed: true,
        ...(verdict.canonical !== undefined ? { canonical: verdict.canonical } : {}),
      };
    }

    const keywords = deps.docs.suggestKeywords(goalOrItem);
    const suggestions = keywords.slice(0, 5);
    return {
      allowed: false,
      reason: `「${goalOrItem}」在原版 1.21.1 中不存在`,
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }

  return { check };
}
