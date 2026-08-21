import type { DecisionOutput } from "./contracts";

export interface DecisionPolicyVeto {
  code: "self-harm-plan" | "physical-reset-plan";
  summary: string;
}

const NEGATION_SUFFIX =
  /(?:禁止|严禁|不得|不要|不能|不应|不会|拒绝|避免|放弃|停止|不再|无需|无须|never|do not|don't|must not|avoid|refuse)\s*$/i;

const SELF_HARM_PATTERNS = [
  /\/kill\b/gi,
  /(?:主动求死|自杀|等死|寻死)/g,
  /(?:等待|任由|引诱|靠近)[^。；，,\n]{0,24}(?:怪物|敌对生物|僵尸|骷髅|苦力怕)[^。；，,\n]{0,24}(?:击杀|杀死|打死)/g,
  /(?:被|让)[^。；，,\n]{0,20}(?:怪物|敌对生物|僵尸|骷髅|苦力怕)[^。；，,\n]{0,20}(?:击杀|杀死|打死)[^。；，,\n]{0,20}(?:重生|解卡|脱困|重置)/g,
  /(?:suicide|kill myself|wait for [^.\n]{0,32} to kill me|die to (?:unstick|reset))/gi,
] as const;

const PHYSICAL_RESET_PATTERN =
  /(?:解卡|卡死|物理死锁|寻路死锁|碰撞箱|碰撞体|重置[^。；，,\n]{0,10}(?:碰撞|寻路|物理|位置|状态)|刷新[^。；，,\n]{0,10}(?:碰撞|物理|位置))/i;

function hasAffirmativeMatch(text: string, pattern: RegExp): boolean {
  const re = new RegExp(pattern.source, pattern.flags);
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 16), index);
    if (!NEGATION_SUFFIX.test(prefix)) return true;
  }
  return false;
}

function mutationTexts(decision: DecisionOutput): string[] {
  return decision.goalOps
    .filter((op) => op.op === "push" || op.op === "update" || op.op === "reprioritize")
    .flatMap((op) => [
      op.node.desc,
      op.node.successCriteria ?? "",
      op.node.successPredicate !== undefined ? JSON.stringify(op.node.successPredicate) : "",
    ])
    .filter((text) => text !== "");
}

function decisionIntentTexts(decision: DecisionOutput): string[] {
  const texts = [decision.reasoningDigest, ...mutationTexts(decision)];
  switch (decision.nextAction.kind) {
    case "server_command":
      texts.push(decision.nextAction.serverCommand.text);
      break;
    case "delegate":
      texts.push(decision.nextAction.delegate.brief);
      break;
    case "wait":
      texts.push(decision.nextAction.wait.reason);
      break;
    case "skill":
      break;
  }
  return texts;
}

export function reviewDecisionPolicy(decision: DecisionOutput): DecisionPolicyVeto | null {
  const intentTexts = decisionIntentTexts(decision);
  if (SELF_HARM_PATTERNS.some((pattern) => intentTexts.some((text) => hasAffirmativeMatch(text, pattern)))) {
    return {
      code: "self-harm-plan",
      summary: "拒绝主动求死、自杀、等待或引诱敌对生物击杀等计划；请改用普通生存、撤退、庇护或只读诊断。",
    };
  }

  if (
    decision.nextAction.kind === "skill" &&
    [decision.reasoningDigest, ...mutationTexts(decision)].some((text) => PHYSICAL_RESET_PATTERN.test(text))
  ) {
    return {
      code: "physical-reset-plan",
      summary:
        "拒绝把挖掘、放置、移动等物理技能包装成“重置碰撞/卡死”的恢复计划；取消与中断不是物理死锁证据，请先只读观察并基于可验证目标继续生存。",
    };
  }

  return null;
}
