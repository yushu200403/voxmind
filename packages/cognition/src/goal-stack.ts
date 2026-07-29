/**
 * 目标/任务栈（docs/03 · 3.7）：GoalRepo 之上的领域封装。
 *  - apply 在内存顺序计算整批 goalOps，再由仓库原子替换（见 3.5.2）；
 *  - push 无 parentId 时挂到当前最深 active 节点；新节点 ord = 全树 maxOrd+1；
 *  - activePath 沿 status==='active' 从根到叶（同层多 active 取 ord 最大=最新压入）；
 *  - reprioritize = 把 ord 提到 maxOrd+1（插队语义，activePath 选择即生效）；
 *  - projectText 缩进树文本（▶ 活跃 / ✔ 完成 / ✘ 放弃或失败 / · 待办），
 *    ≤30 节点，已完成节点只保留最近 3 个。
 */
import type { GoalNodeRow, GoalRepo } from "@voxmind/persistence";
import { GoalStackValidationError, type GoalOp, type GoalStatus, type IGoalStack } from "./contracts";

const PROJECT_MAX_NODES = 30;
const PROJECT_KEEP_COMPLETED = 3;
const MAX_ACTIVE_DEPTH = 4;
const MAX_ACTIVE_SIBLINGS_PER_KIND = 2;
const KIND_DEPTH = { goal: 0, milestone: 1, task: 2, step: 3 } as const;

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

  const pushInto = (nodes: GoalNodeRow[], op: GoalOp, ts: number): GoalNodeRow[] => {
    const existing = nodes.find((n) => n.id === op.node.id);
    let parentId: string | null;
    if (op.node.parentId !== undefined) {
      parentId = op.node.parentId;
    } else if (op.node.kind === "goal") {
      parentId = null;
    } else if (existing !== undefined) {
      parentId = existing.parentId;
    } else {
      const path = activePathOf(nodes);
      parentId = path[path.length - 1]?.id ?? null;
    }
    if (parentId === op.node.id) parentId = null; // 防自指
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
    return existing === undefined ? [...nodes, row] : nodes.map((n) => (n.id === row.id ? row : n));
  };

  const validateActiveStructure = (nodes: GoalNodeRow[]): void => {
    const active = nodes.filter((node) => node.status === "active");
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const siblingCounts = new Map<string, number>();
    for (const node of active) {
      const siblingKey = `${node.parentId ?? "(root)"}:${node.kind}`;
      const siblingCount = (siblingCounts.get(siblingKey) ?? 0) + 1;
      siblingCounts.set(siblingKey, siblingCount);
      if (siblingCount > MAX_ACTIVE_SIBLINGS_PER_KIND) {
        throw new GoalStackValidationError(
          `同一父节点下最多保留 ${MAX_ACTIVE_SIBLINGS_PER_KIND} 个同类活动分支：${siblingKey}`,
        );
      }
      if (node.parentId === null) {
        if (node.kind !== "goal") {
          throw new GoalStackValidationError(`活动根节点 ${node.id} 必须是 goal，实际为 ${node.kind}`);
        }
        continue;
      }
      const parent = byId.get(node.parentId);
      if (parent === undefined) {
        throw new GoalStackValidationError(`活动节点 ${node.id} 的父节点 ${node.parentId} 不存在`);
      }
      if (parent.status !== "active") {
        throw new GoalStackValidationError(`活动节点 ${node.id} 不能挂在非活动父节点 ${parent.id} 下`);
      }
      if (KIND_DEPTH[node.kind] <= KIND_DEPTH[parent.kind]) {
        throw new GoalStackValidationError(
          `目标层级倒置：${parent.kind} ${parent.id} 下不能挂 ${node.kind} ${node.id}`,
        );
      }

      const seen = new Set<string>([node.id]);
      let depth = 1;
      let current: GoalNodeRow | undefined = parent;
      while (current !== undefined) {
        if (seen.has(current.id)) {
          throw new GoalStackValidationError(`目标树存在循环引用：${node.id}`);
        }
        seen.add(current.id);
        depth += 1;
        if (depth > MAX_ACTIVE_DEPTH) {
          throw new GoalStackValidationError(`活动目标路径最多 ${MAX_ACTIVE_DEPTH} 层：${node.id} 超出限制`);
        }
        current = current.parentId === null ? undefined : byId.get(current.parentId);
      }
    }
  };

  const archiveActiveBelowTerminalAncestors = (nodes: GoalNodeRow[]): GoalNodeRow[] => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const terminal = new Set<GoalStatus>(["completed", "abandoned", "failed"]);
    return nodes.map((node) => {
      if (node.status !== "active") return node;
      const seen = new Set<string>([node.id]);
      let parentId = node.parentId;
      while (parentId !== null) {
        if (seen.has(parentId)) return { ...node, status: "abandoned" };
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (parent === undefined) break;
        if (terminal.has(parent.status)) return { ...node, status: "abandoned" };
        parentId = parent.parentId;
      }
      return node;
    });
  };

  const normalizeAndValidate = (nodes: GoalNodeRow[]): GoalNodeRow[] => {
    const normalized = archiveActiveBelowTerminalAncestors(nodes);
    validateActiveStructure(normalized);
    return normalized;
  };

  return {
    tree: () => repo.tree(),

    async apply(ops, ts) {
      let nodes = await repo.tree();
      for (const op of ops) {
        switch (op.op) {
          case "push":
            nodes = pushInto(nodes, op, ts);
            break;
          case "update": {
            const existing = nodes.find((n) => n.id === op.node.id);
            if (existing === undefined) {
              // 容错：update 不存在的节点按 push 处理（upsert 合并语义）
              nodes = pushInto(nodes, op, ts);
            } else {
              const row: GoalNodeRow = {
                ...existing,
                kind: op.node.kind,
                desc: op.node.desc,
                ...(op.node.successCriteria !== undefined ? { successCriteria: op.node.successCriteria } : {}),
                ...(op.node.parentId !== undefined ? { parentId: op.node.parentId } : {}),
                ts,
              };
              if (row.parentId === row.id) row.parentId = null;
              nodes = nodes.map((n) => (n.id === row.id ? row : n));
            }
            break;
          }
          case "complete": {
            if (!nodes.some((n) => n.id === op.node.id)) {
              throw new GoalStackValidationError(`不能完成不存在的目标节点：${op.node.id}`);
            }
            nodes = nodes.map((n) => (n.id === op.node.id ? { ...n, status: "completed" } : n));
            break;
          }
          case "abandon": {
            if (!nodes.some((n) => n.id === op.node.id)) {
              throw new GoalStackValidationError(`不能放弃不存在的目标节点：${op.node.id}`);
            }
            nodes = nodes.map((n) => (n.id === op.node.id ? { ...n, status: "abandoned" } : n));
            break;
          }
          case "reprioritize": {
            const existing = nodes.find((n) => n.id === op.node.id);
            if (existing === undefined) {
              throw new GoalStackValidationError(`不能重排不存在的目标节点：${op.node.id}`);
            }
            const row = { ...existing, ord: maxOrdOf(nodes) + 1, ts };
            nodes = nodes.map((n) => (n.id === row.id ? row : n));
            break;
          }
        }
      }
      await repo.replaceAll(normalizeAndValidate(nodes));
    },

    async activePath() {
      return activePathOf(await repo.tree());
    },

    async markStatus(id, status, lastError) {
      const nodes = await repo.tree();
      if (!nodes.some((node) => node.id === id)) {
        throw new GoalStackValidationError(`不能更新不存在的目标节点：${id}`);
      }
      const updated = nodes.map((node) =>
        node.id === id
          ? {
              ...node,
              status,
              ...(lastError !== undefined ? { lastError } : {}),
            }
          : node,
      );
      await repo.replaceAll(normalizeAndValidate(updated));
    },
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

    async restore(nodes) {
      await repo.replaceAll(normalizeAndValidate(nodes));
    },
  };
}
