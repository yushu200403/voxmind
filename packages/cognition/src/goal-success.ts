/** 结构化目标成功判据：只读取新鲜感知，不调用模型、不产生副作用。 */
import type { IPerceptionQuery } from "@voxmind/perception";
import type { GoalSuccessCheck, GoalSuccessPredicate } from "@voxmind/persistence";

export interface GoalSuccessEvaluation {
  satisfied: boolean;
  evidence: string;
}

function evaluateCheck(
  check: GoalSuccessCheck,
  perception: IPerceptionQuery,
): GoalSuccessEvaluation {
  switch (check.kind) {
    case "inventory_at_least": {
      const inventory = perception.inventory();
      if (inventory === null) {
        return { satisfied: false, evidence: `背包状态未知，无法确认 ${check.item}≥${check.count}` };
      }
      const count = inventory.items
        .filter((item) => item.name === check.item)
        .reduce((sum, item) => sum + item.count, 0);
      return {
        satisfied: count >= check.count,
        evidence: `背包 ${check.item}=${count}/${check.count}`,
      };
    }
    case "nearby_block": {
      const block = perception.nearestBlock({ names: [check.block] }, check.radius);
      return {
        satisfied: block !== null,
        evidence:
          block === null
            ? `${check.radius}格内未观测到 ${check.block}`
            : `${check.radius}格内已观测到 ${check.block}`,
      };
    }
    case "environment_phase": {
      const env = perception.env();
      if (env === null) return { satisfied: false, evidence: `环境状态未知，无法确认 ${check.phase}` };
      return {
        satisfied: env.phase === check.phase,
        evidence: `当前时段 ${env.phase}/${check.phase}`,
      };
    }
    case "landmark_known": {
      const landmark = perception.landmark(check.landmark);
      return {
        satisfied: landmark !== null,
        evidence: landmark === null ? `尚无 ${check.landmark} 地标` : `已知 ${check.landmark} 地标`,
      };
    }
    case "position_near": {
      const self = perception.self();
      if (self === null) return { satisfied: false, evidence: "自身位置未知" };
      if (check.dimension !== undefined && self.dimension !== check.dimension) {
        return {
          satisfied: false,
          evidence: `当前维度 ${self.dimension}，要求 ${check.dimension}`,
        };
      }
      const dx = self.position.x - check.x;
      const dy = self.position.y - check.y;
      const dz = self.position.z - check.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      return {
        satisfied: distance <= check.radius,
        evidence: `距 [${check.x},${check.y},${check.z}] ${distance.toFixed(1)}/${check.radius} 格`,
      };
    }
  }
}

export function evaluateGoalSuccess(
  predicate: GoalSuccessPredicate,
  perception: IPerceptionQuery,
): GoalSuccessEvaluation {
  const allResults = (predicate.allOf ?? []).map((check) => evaluateCheck(check, perception));
  const anyResults = (predicate.anyOf ?? []).map((check) => evaluateCheck(check, perception));
  const allSatisfied = allResults.every((result) => result.satisfied);
  const anySatisfied = anyResults.length === 0 || anyResults.some((result) => result.satisfied);
  const evidence = [
    ...allResults.map((result) => `${result.satisfied ? "✓" : "✗"}${result.evidence}`),
    ...(anyResults.length > 0
      ? [`任选：${anyResults.map((result) => `${result.satisfied ? "✓" : "✗"}${result.evidence}`).join("；")}`]
      : []),
  ].join("；");
  return { satisfied: allSatisfied && anySatisfied, evidence };
}
