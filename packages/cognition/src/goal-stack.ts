/**
 * 目标/任务栈（docs/03 · 3.7）：GoalRepo 之上的领域封装。
 *  - apply 在内存顺序计算整批 goalOps，再由仓库原子替换（见 3.5.2）；
 *  - push 无 parentId 时挂到当前最深 active 节点；新节点 ord = 全树 maxOrd+1；
 *  - activePath 沿 status==='active' 从根到叶（同层多 active 取 ord 最大=最新压入）；
 *  - reprioritize = 把 ord 提到 maxOrd+1（插队语义，activePath 选择即生效）；
 *  - projectText 缩进树文本（▶ 活跃 / ✔ 完成 / ✘ 放弃或失败 / · 待办），
 *    ≤30 节点，已完成节点只保留最近 3 个。
 */
import {
  isGoalSuccessPredicate,
  type GoalNodeRow,
  type GoalRepo,
  type GoalSuccessCheck,
  type GoalSuccessPredicate,
} from "@voxmind/persistence";
import { GoalStackValidationError, type GoalOp, type GoalStatus, type IGoalStack } from "./contracts";

const PROJECT_MAX_NODES = 30;
const PROJECT_KEEP_TERMINAL = 3;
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

function successCheckText(check: GoalSuccessCheck): string {
  switch (check.kind) {
    case "inventory_at_least":
      return `背包 ${check.item}≥${check.count}`;
    case "nearby_block":
      return `${check.radius}格内有 ${check.block}`;
    case "environment_phase":
      return `时段为 ${check.phase}`;
    case "landmark_known":
      return `已知地标 ${check.landmark}`;
    case "position_near":
      return `位于 [${check.x},${check.y},${check.z}] ${check.radius}格内${
        check.dimension !== undefined ? `@${check.dimension}` : ""
      }`;
  }
}

function successPredicateText(predicate: GoalSuccessPredicate): string {
  const parts: string[] = [];
  if (predicate.allOf !== undefined) {
    parts.push(`全部满足(${predicate.allOf.map(successCheckText).join("；")})`);
  }
  if (predicate.anyOf !== undefined) {
    parts.push(`至少一项(${predicate.anyOf.map(successCheckText).join("；")})`);
  }
  return parts.join(" 且 ");
}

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
      ...(existing?.successPredicate !== undefined
        ? { successPredicate: existing.successPredicate }
        : op.node.successPredicate !== undefined
          ? { successPredicate: op.node.successPredicate }
          : {}),
      // 重复 push 是幂等更新，不是“复活”操作。终态节点必须保持终态；
      // 否则模型复用稳定 ID 会把已完成任务重新激活并重复劳动。
      status: existing?.status ?? "active",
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
    for (const node of nodes) {
      if (node.successPredicate !== undefined && !isGoalSuccessPredicate(node.successPredicate)) {
        throw new GoalStackValidationError(`目标节点 ${node.id} 的 successPredicate 不合法`);
      }
    }
    for (const node of active) {
      const siblingKey = `${node.parentId ?? "(root)"}:${node.kind}`;
      const siblingCount = (siblingCounts.get(siblingKey) ?? 0) + 1;
      siblingCounts.set(siblingKey, siblingCount);
      if (siblingCount > MAX_ACTIVE_SIBLINGS_PER_KIND) {
        throw new GoalStackValidationError(
          `同一父节点下最多保留 ${MAX_ACTIVE_SIBLINGS_PER_KIND} 个同类活动分支：${siblingKey}`,
        );
      }
      // 根节点代表当前独立意图，可以是任意粒度。强迫一个临时 task 先包装成 goal
      // 不增加一致性，只会让模型的等价规划因格式摩擦整轮失败。
      if (node.parentId === null) continue;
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

  const archiveUnsettledBelowTerminalAncestors = (nodes: GoalNodeRow[]): GoalNodeRow[] => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const terminal = new Set<GoalStatus>(["completed", "abandoned", "failed"]);
    return nodes.map((node) => {
      if (node.status !== "active" && node.status !== "pending") return node;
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
    const normalized = archiveUnsettledBelowTerminalAncestors(nodes);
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
                ...(op.node.successPredicate !== undefined
                  ? { successPredicate: op.node.successPredicate }
                  : {}),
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
      const currentNodes = nodes.filter((node) => node.status === "active" || node.status === "pending");
      const currentIds = new Set(currentNodes.map((node) => node.id));
      const byParent = childrenMap(currentNodes);
      const terminalNodes = nodes
        .filter((node) => node.status !== "active" && node.status !== "pending")
        .sort((a, b) => b.ts - a.ts);
      const recentTerminal = terminalNodes.slice(0, PROJECT_KEEP_TERMINAL);
      const terminalOmitted = terminalNodes.length - recentTerminal.length;
      const terminalReserve =
        recentTerminal.length > 0 ? 1 + recentTerminal.length + (terminalOmitted > 0 ? 1 : 0) : 0;
      const currentLimit = Math.max(1, PROJECT_MAX_NODES - terminalReserve - 1);
      const lines: string[] = [];
      const visited = new Set<string>();
      let currentOmitted = 0;

      const visit = (n: GoalNodeRow, depth: number): void => {
        visited.add(n.id);
        if (lines.length >= currentLimit) {
          currentOmitted += 1;
        } else {
          const attemptsNote =
            n.attempts > 0
              ? `（已尝试 ${n.attempts} 次${n.lastError !== undefined ? `，上次失败：${n.lastError}` : ""}）`
              : "";
          const criteriaNote =
            n.successCriteria !== undefined ? `；成功条件：${n.successCriteria}` : "";
          const predicateNote =
            n.successPredicate !== undefined ? `；自动判据：${successPredicateText(n.successPredicate)}` : "";
          lines.push(
            `${"  ".repeat(depth)}${STATUS_MARK[n.status]} [${n.kind}] ${n.desc}（id: ${n.id}）${criteriaNote}${predicateNote}${attemptsNote}`,
          );
        }
        for (const c of byParent.get(n.id) ?? []) visit(c, depth + 1);
      };

      const currentRoots = currentNodes.filter(
        (node) => node.parentId === null || !currentIds.has(node.parentId),
      );
      for (const root of currentRoots) visit(root, 0);
      for (const node of currentNodes) if (!visited.has(node.id)) visit(node, 0);
      if (lines.length === 0) lines.push("（当前无活动目标）");
      if (currentOmitted > 0) lines.push(`…（另有 ${currentOmitted} 个当前节点省略）`);

      if (recentTerminal.length > 0) {
        lines.push("[最近终态：仅供历史参考，不是当前目标]");
        for (const node of recentTerminal) {
          const errorNote = node.lastError !== undefined ? `；最后错误：${node.lastError}` : "";
          lines.push(`${STATUS_MARK[node.status]} [${node.kind}] ${node.desc}（id: ${node.id}）${errorNote}`);
        }
        if (terminalOmitted > 0) lines.push(`…（另有 ${terminalOmitted} 个历史终态节点省略）`);
      }
      return lines.join("\n");
    },

    async restore(nodes) {
      await repo.replaceAll(normalizeAndValidate(nodes));
    },
  };
}
