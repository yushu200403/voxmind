/**
 * 目标/任务栈（docs/03 · 3.7）：GoalRepo 之上的领域封装。
 *  - apply 顺序执行 goalOps（决策收束后由编排器一次性提交，见 3.5.2）；
 *  - push 无 parentId 时挂到当前最深 active 节点；新节点 ord = 全树 maxOrd+1；
 *  - activePath 沿 status==='active' 从根到叶（同层多 active 取 ord 最大=最新压入）；
 *  - reprioritize = 把 ord 提到 maxOrd+1（插队语义，activePath 选择即生效）；
 *  - projectText 缩进树文本（▶ 活跃 / ✔ 完成 / ✘ 放弃或失败 / · 待办），
 *    ≤30 节点，已完成节点只保留最近 3 个。
 */
import type { GoalNodeRow, GoalRepo } from "@voxmind/persistence";
import type { GoalOp, GoalStatus, IGoalStack } from "./contracts";

const PROJECT_MAX_NODES = 30;
const PROJECT_KEEP_COMPLETED = 3;

const STATUS_MARK: Record<GoalStatus, string> = {
  active: "▶",
  completed: "✔",
  abandoned: "✘",
  failed: "✘",
  pending: "·",
};

export function createGoalStack(deps: { repo: GoalRepo }): IGoalStack {
  const { repo } = deps;

  const childrenMap = (nodes: GoalNodeRow[]): Map<string | null, GoalNodeRow[]> => {
    const m = new Map<string | null, GoalNodeRow[]>();
    for (const n of nodes) {
      const list = m.get(n.parentId);
      if (list === undefined) m.set(n.parentId, [n]);
      else list.push(n);
    }
    return m;
  };

  const pickActive = (list: GoalNodeRow[] | undefined): GoalNodeRow | undefined => {
    const act = (list ?? []).filter((n) => n.status === "active");
    if (act.length === 0) return undefined;
    return act.reduce((best, n) => (n.ord > best.ord || (n.ord === best.ord && n.ts >= best.ts) ? n : best));
  };

  const activePathOf = (nodes: GoalNodeRow[]): GoalNodeRow[] => {
    const byParent = childrenMap(nodes);
    const path: GoalNodeRow[] = [];
    const seen = new Set<string>();
    let cur = pickActive(byParent.get(null));
    while (cur !== undefined && !seen.has(cur.id)) {
      path.push(cur);
      seen.add(cur.id);
      cur = pickActive(byParent.get(cur.id));
    }
    return path;
  };

  const maxOrdOf = (nodes: GoalNodeRow[]): number => nodes.reduce((m, n) => Math.max(m, n.ord), 0);

  const doPush = async (op: GoalOp, ts: number): Promise<void> => {
    const nodes = await repo.tree();
    let parentId: string | null;
    if (op.node.parentId !== undefined) {
      parentId = op.node.parentId;
    } else {
      const path = activePathOf(nodes);
      parentId = path[path.length - 1]?.id ?? null;
    }
    if (parentId === op.node.id) parentId = null; // 防自指
    const existing = nodes.find((n) => n.id === op.node.id);
    const row: GoalNodeRow = {
      id: op.node.id,
      parentId,
      kind: op.node.kind,
      desc: op.node.desc,
      ...(op.node.successCriteria !== undefined ? { successCriteria: op.node.successCriteria } : {}),
      status: "active",
      attempts: existing?.attempts ?? 0,
      ord: existing?.ord ?? maxOrdOf(nodes) + 1,
      ts,
    };
    await repo.upsert(row);
  };

  return {
    tree: () => repo.tree(),

    async apply(ops, ts) {
      for (const op of ops) {
        switch (op.op) {
          case "push":
            await doPush(op, ts);
            break;
          case "update": {
            const existing = await repo.byId(op.node.id);
            if (existing === null) {
              // 容错：update 不存在的节点按 push 处理（upsert 合并语义）
              await doPush(op, ts);
            } else {
              const row: GoalNodeRow = {
                ...existing,
                kind: op.node.kind,
                desc: op.node.desc,
                ...(op.node.successCriteria !== undefined ? { successCriteria: op.node.successCriteria } : {}),
                ...(op.node.parentId !== undefined ? { parentId: op.node.parentId } : {}),
                ts,
              };
              await repo.upsert(row);
            }
            break;
          }
          case "complete":
            await repo.updateStatus(op.node.id, "completed");
            break;
          case "abandon":
            await repo.updateStatus(op.node.id, "abandoned");
            break;
          case "reprioritize": {
            const existing = await repo.byId(op.node.id);
            if (existing !== null) {
              const nodes = await repo.tree();
              await repo.upsert({ ...existing, ord: maxOrdOf(nodes) + 1, ts });
            }
            break;
          }
        }
      }
    },

    async activePath() {
      return activePathOf(await repo.tree());
    },

    markStatus: (id, status, lastError) => repo.updateStatus(id, status, lastError),
    bumpAttempts: (id) => repo.bumpAttempts(id),

    async projectText() {
      const nodes = await repo.tree();
      if (nodes.length === 0) return "（目标栈为空）";
      const byParent = childrenMap(nodes);
      const keepCompleted = new Set(
        nodes
          .filter((n) => n.status === "completed")
          .sort((a, b) => b.ts - a.ts)
          .slice(0, PROJECT_KEEP_COMPLETED)
          .map((n) => n.id),
      );
      const lines: string[] = [];
      const visited = new Set<string>();
      let omitted = 0;

      const visit = (n: GoalNodeRow, depth: number): void => {
        visited.add(n.id);
        if (n.status === "completed" && !keepCompleted.has(n.id)) {
          omitted += 1;
        } else if (lines.length >= PROJECT_MAX_NODES) {
          omitted += 1;
        } else {
          const attemptsNote =
            n.attempts > 0
              ? `（已尝试 ${n.attempts} 次${n.lastError !== undefined ? `，上次失败：${n.lastError}` : ""}）`
              : "";
          lines.push(`${"  ".repeat(depth)}${STATUS_MARK[n.status]} [${n.kind}] ${n.desc}${attemptsNote}`);
        }
        for (const c of byParent.get(n.id) ?? []) visit(c, depth + 1);
      };

      for (const root of byParent.get(null) ?? []) visit(root, 0);
      // 孤儿节点（父节点缺失的异常数据）当额外根渲染，不静默丢失
      for (const n of nodes) if (!visited.has(n.id) && (n.parentId === null || !nodes.some((x) => x.id === n.parentId))) visit(n, 0);
      if (omitted > 0) lines.push(`…（另有 ${omitted} 个节点省略）`);
      return lines.join("\n");
    },

    restore: (nodes) => repo.replaceAll(nodes),
  };
}
