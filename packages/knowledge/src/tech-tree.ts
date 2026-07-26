/**
 * C 层：科技树查询（docs/07.5.2）。数据资产见 ./data/tech-tree.ts。
 * - pathTo：DFS 后序 + 去重 → 拓扑有序前置链（每个节点的 requires 都排在它之前）；
 * - nextAchievable：达成判定——item 节点看背包（数量 ≥ 使用方 needsItems 声明的数量，
 *   未声明按 1），capability/milestone 节点看能力集合；返回顺序 = 树定义顺序（确定性）；
 * - validateGoal：树节点存在或 canonicalize 成功 → valid，否则 invalid + reason；
 * - node/goal 解析：先按节点 id 精确匹配，再经 canonicalize（中文名/displayName 可用）。
 */
import type { IGameData } from "@voxmind/game-data";
import type { ITechTree, TechNode } from "./contracts";
import { TECH_NODES } from "./data/tech-tree";

export function createTechTree(gameData: IGameData): ITechTree {
  const byId = new Map<string, TechNode>(TECH_NODES.map((n) => [n.id, n]));

  function resolve(goal: string): TechNode | null {
    const direct = byId.get(goal.trim());
    if (direct !== undefined) return direct;
    const ref = gameData.canonicalize(goal);
    if (ref !== null) {
      const byCanonical = byId.get(ref.name);
      if (byCanonical !== undefined) return byCanonical;
    }
    return null;
  }

  function pathTo(goal: string): TechNode[] | null {
    const target = resolve(goal);
    if (target === null) return null;
    const order: TechNode[] = [];
    const seen = new Set<string>();
    const visit = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      const node = byId.get(id);
      if (node === undefined) return; // 防御：requires 引用经 CI 测试校验，不应出现。
      for (const r of node.requires) visit(r);
      order.push(node);
    };
    visit(target.id);
    return order;
  }

  function achieved(
    node: TechNode,
    inventory: Record<string, number>,
    capabilities: Set<string>,
  ): boolean {
    if (node.kind === "item") return (inventory[node.id] ?? 0) >= 1;
    return capabilities.has(node.id);
  }

  /** 节点 node 的前置 reqId 是否满足：item 看库存数量（needsItems 声明优先），其余看能力集。 */
  function requireSatisfied(
    node: TechNode,
    reqId: string,
    inventory: Record<string, number>,
    capabilities: Set<string>,
  ): boolean {
    const req = byId.get(reqId);
    if (req === undefined) return false;
    if (req.kind !== "item") return capabilities.has(req.id);
    const needed = node.needsItems?.find((i) => i.name === req.id)?.count ?? 1;
    return (inventory[req.id] ?? 0) >= needed;
  }

  function nextAchievable(
    inventory: Record<string, number>,
    capabilities: Set<string>,
  ): TechNode[] {
    return TECH_NODES.filter(
      (n) =>
        !achieved(n, inventory, capabilities) &&
        n.requires.every((r) => requireSatisfied(n, r, inventory, capabilities)),
    );
  }

  function validateGoal(goal: string): { valid: boolean; reason?: string } {
    if (resolve(goal) !== null) return { valid: true };
    if (gameData.canonicalize(goal) !== null) return { valid: true }; // 真实存在但不在树上：合法目标，交技能层。
    return {
      valid: false,
      reason: `「${goal}」既不是科技树节点，也不是原版 1.21.1 的物品/方块/实体`,
    };
  }

  return {
    pathTo,
    nextAchievable,
    validateGoal,
    node: (id) => resolve(id),
  };
}
