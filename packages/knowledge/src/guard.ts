/**
 * 反幻觉接地闸（docs/07.6 [必须]，确定性代码非 LLM）。
 * check(goalOrItem)：
 *   1) 科技树节点（含 canonicalize 解析）→ allowed；
 *   2) A 层 exists（canonicalize 成功）→ allowed（配方缺失不在此拦截，交技能层核验）；
 *   3) 都不是 → 否决：reason「X 在原版 1.21.1 中不存在」+ suggestions
 *      （suggestKeywords 同义/前缀建议；为空则退回 nextAchievable 前 3 个节点 id）。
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
    const suggestions =
      keywords.length > 0
        ? keywords.slice(0, 5)
        : deps.tech
            .nextAchievable({}, new Set<string>())
            .slice(0, 3)
            .map((n) => n.id);
    return {
      allowed: false,
      reason: `「${goalOrItem}」在原版 1.21.1 中不存在`,
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }

  return { check };
}
