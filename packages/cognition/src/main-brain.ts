/**
 * 主决策 Agent 循环（docs/03 · 3.5 / 3.6 / 3.10）：
 *  - 唤醒源：态势调度 / 防饿死周期检查 / 技能收尾 / 显式 wake；
 *  - 态势调度已处理主合并窗口；minDecisionIntervalMs 仅治理兼容唤醒路径；
 *    玩家指令与反射后续不受窗口约束；单决策在途，deciding 期间新唤醒置 pending 续跑；
 *  - 持续会话：只提交事件、确定性执行结果与验收通过的动作摘要；本轮 assistant/tool 草稿
 *    仅在本轮工具循环内暂存，避免未通过预检的方案污染跨轮记忆；历史由 KV 快照跨重启恢复；
 *  - 每轮：memory.assemble 装配新鲜上下文 → ≤maxToolSteps 工具循环（只读工具，串行）→
 *    DecisionOutput 结构化校验（失败一次重试机会）→ goalOps 原子应用（被抢占则整体作废）→
 *    nextAction 分发（skill 过接地闸 / server_command 审计 / delegate 研究循环 / wait 定时+事件）；
 *  - 决策失败：维持现状 + digest 放回；连续 ≥3 次发 health.stuck(model-layer)；
 *  - 定时器全部 clock 驱动（到期表 + checkTimers），ManualClock 可测。
 */
import type { Clock, IEventBus, ILogger } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import { estimateTokens, type IWorkingMemory } from "@voxmind/memory";
import type { ChatRequest, IModelRouter, Msg, ToolDef } from "@voxmind/model-gateway";
import type { IPerceptionQuery, ISnapshotProjector } from "@voxmind/perception";
import type { GoalNodeRow } from "@voxmind/persistence";
import type { ISkillEngine, ISkillRegistry } from "@voxmind/skills";
import {
  DecisionOutputSchema,
  GoalStackValidationError,
  type DecisionOutput,
  type DecisionTrace,
  type GoalOp,
  type IDigestBuffer,
  type IGoalStack,
  type IToolRegistry,
  type TraceSink,
  type WakeTrigger,
} from "./contracts";
import { reviewDecisionPolicy } from "./decision-policy";
import { runResearchDelegation } from "./delegation";
import { evaluateGoalSuccess } from "./goal-success";
import { TraceCollector } from "./traces";
import { errMsg, parseJsonWithSchema, preview, safeJsonStringify, splitKeywords } from "./util";

const SAY_THROTTLE_MS = 3000;
const SNAPSHOT_TOKEN_BUDGET = 2000;
const MEMORY_RECALL_K = 5;
const MEMORY_KEYWORDS_MAX = 5;
const FAIL_STREAK_STUCK = 3;
const FAILURE_RETRY_MAX_MS = 5 * 60_000;
const GROUNDED_PREFIXES = ["craft.", "mine.", "place.", "build."] as const;

type ActionPreflight =
  | { status: "ready"; normalizedSkillArgs?: Record<string, unknown> }
  | { status: "read-tool"; name: string; args: Record<string, unknown> }
  | {
      status: "rejected";
      outcome: "skill-validation-failed" | "grounding-vetoed";
      eventType: "skill.validation.failed" | "grounding.vetoed";
      summary: string;
      skillName: string;
    };

export interface MainBrainDeps {
  bus: IEventBus;
  digest: IDigestBuffer;
  goalStack: IGoalStack;
  toolRegistry: IToolRegistry;
  skillEngine: ISkillEngine;
  skillRegistry: ISkillRegistry;
  perceptionQuery: IPerceptionQuery;
  projector: ISnapshotProjector;
  workingMemory: IWorkingMemory;
  knowledge: IKnowledgeBase;
  router: IModelRouter;
  config: () => AppConfig;
  clock: Clock;
  idGen: () => string;
  logger: ILogger;
  traceSink: TraceSink;
  playerId: string;
  say: (text: string) => Promise<void>;
  serverCommand: (text: `/${string}`) => Promise<string>;
  audit: (action: string, detail: Record<string, unknown>) => void;
  prompts: { mainBrain: string; chatPersona: string };
  /** 当前任务一句话变化时回调（gatekeeper Tier2 输入缓存）。 */
  onTaskChanged: (desc: string) => void;
  /** 每轮开始前交付尚未进入 digest 的态势。 */
  beforeDecision?: () => void;
  /** 每轮真正开始时通知成本调度器记账。 */
  onDecisionStarted?: () => void;
}

export interface MainBrainHandle {
  wake(trigger: WakeTrigger, opts?: { immediate?: boolean }): void;
  deciding(): boolean;
  /** stop() 后允许因世界重连或生命周期恢复而再次启动。 */
  start(): void;
  /** clock 驱动定时器检查（timer.tick / 每次事件判定后调用）。 */
  checkTimers(): void;
  /** system.timer.tick 钩子：checkTimers + digest 防饿死检查。 */
  onTick(): void;
  /** REFLEX 抢占标记：在途决策 goalOps 将整体作废（3.10）。 */
  notePreempt(): void;
  /** 高优先级态势使在途决策失效；模型返回后不得应用其输出。 */
  noteInvalidation(reason: string): void;
  stop(): Promise<void>;
}

function firstStringValue(args: Record<string, unknown>): string | undefined {
  for (const v of Object.values(args)) if (typeof v === "string") return v;
  return undefined;
}

function buildPersonaText(cfg: AppConfig): string {
  const p = cfg.player.persona;
  const parts = [
    `名字：${p.name ?? "（未设定）"}`,
    ...(p.style !== undefined ? [`风格：${p.style}`] : []),
    `语言：${cfg.player.lang}`,
    `owners（可指挥你的玩家）：${cfg.player.owners.length > 0 ? cfg.player.owners.join("、") : "（无）"}`,
  ];
  return parts.join("\n");
}

function triggerInputText(trigger: WakeTrigger): string {
  switch (trigger.kind) {
    case "event":
      return `事件触发：${trigger.event.type}\n事件载荷：${preview(safeJsonStringify(trigger.event.payload), 800)}`;
    case "skill-finished":
      return `技能执行结果：${trigger.skill}，${trigger.ok ? "成功" : "失败"}${
        trigger.detail !== undefined ? `；详情：${trigger.detail}` : ""
      }`;
    case "situation":
      return `态势触发：[${trigger.lane}/r${trigger.revision}] ${trigger.summary}`;
    case "buffer-threshold":
      return "事件缓冲达到阈值，请重新评估当前策略";
    case "periodic":
      return "周期检查：请基于当前世界状态继续推进或调整计划";
    case "player-command":
      return `玩家输入：${trigger.text}`;
    case "recovery":
      return `运行恢复：${trigger.note}`;
  }
}

function traceTriggerDetail(trigger: WakeTrigger): NonNullable<DecisionTrace["triggerDetail"]> {
  switch (trigger.kind) {
    case "event":
      return { kind: trigger.kind, eventType: trigger.event.type };
    case "skill-finished":
      return {
        kind: trigger.kind,
        skill: trigger.skill,
        ok: trigger.ok,
        ...(trigger.detail !== undefined ? { detail: preview(trigger.detail, 180) } : {}),
      };
    case "situation":
      return {
        kind: trigger.kind,
        key: trigger.key,
        revision: trigger.revision,
        lane: trigger.lane,
        summary: preview(trigger.summary, 180),
      };
    case "buffer-threshold":
    case "periodic":
      return { kind: trigger.kind };
    case "player-command":
      return { kind: trigger.kind, text: preview(trigger.text, 180) };
    case "recovery":
      return { kind: trigger.kind, note: preview(trigger.note, 180) };
  }
}

export function createMainBrain(deps: MainBrainDeps): MainBrainHandle {
  const logger = deps.logger.child({ module: "main-brain" });
  const { digest } = deps;

  let state: "idle" | "deciding" = "idle";
  let stopped = false;
  let pendingTrigger: WakeTrigger | null = null;
  let windowTrigger: WakeTrigger | null = null;
  let windowTimerId: number | null = null;
  /** 合并窗口锚点：上一轮决策结束时刻（首轮前为 -Infinity → 首个唤醒立即处理）。 */
  let windowAnchorMs = Number.NEGATIVE_INFINITY;
  /** 防饿死锚点：上次决策时刻（初始为启动时刻）。 */
  let periodicAnchorMs = deps.clock.now();
  let lastSpokeMs = Number.NEGATIVE_INFINITY;
  let failStreak = 0;
  let policyVetoStreak = 0;
  let lastPolicyVetoCode: NonNullable<ReturnType<typeof reviewDecisionPolicy>>["code"] | null = null;
  let preempted = false;
  let invalidationEpoch = 0;
  let latestInvalidationReason = "";
  let currentRun: Promise<void> | null = null;
  let activeDecisionController: AbortController | null = null;
  let failureRetryTimerId: number | null = null;
  let unconditionalWaitStreak = 0;

  const resetPolicyVetoStreak = (): void => {
    policyVetoStreak = 0;
    lastPolicyVetoCode = null;
  };

  const reconcileSatisfiedGoals = async (correlationId: string): Promise<void> => {
    const nodes = await deps.goalStack.tree();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const depthOf = (nodeId: string): number => {
      let depth = 0;
      let current = byId.get(nodeId);
      const seen = new Set<string>();
      while (current?.parentId !== null && current?.parentId !== undefined && !seen.has(current.id)) {
        seen.add(current.id);
        depth += 1;
        current = byId.get(current.parentId);
      }
      return depth;
    };
    const isDescendantOf = (node: GoalNodeRow, ancestorId: string): boolean => {
      let parentId = node.parentId;
      const seen = new Set<string>();
      while (parentId !== null && !seen.has(parentId)) {
        if (parentId === ancestorId) return true;
        seen.add(parentId);
        parentId = byId.get(parentId)?.parentId ?? null;
      }
      return false;
    };
    const satisfied = nodes
      // 显式终态事实证明的是结果，不是路线。父节点已经满足时，继续保留其未完成
      // 子步骤只会让旧计划反过来否定世界真值；GoalStack 会原子收束这些后代。
      .filter(
        (node) =>
          node.status === "active" &&
          node.successPredicate !== undefined,
      )
      .map((node) => ({
        node,
        evaluation: evaluateGoalSuccess(node.successPredicate!, deps.perceptionQuery),
      }))
      .filter((candidate) => candidate.evaluation.satisfied)
      .sort((a, b) => depthOf(b.node.id) - depthOf(a.node.id));

    for (const candidate of satisfied) {
      const current = (await deps.goalStack.tree()).find((node) => node.id === candidate.node.id);
      if (current?.status !== "active") continue;
      const unsettledDescendants = nodes.filter(
        (node) =>
          (node.status === "active" || node.status === "pending") &&
          isDescendantOf(node, current.id),
      );
      await deps.goalStack.markStatus(current.id, "completed");
      const summary =
        `目标 ${current.id} 已由结构化成功判据自动完成：${candidate.evaluation.evidence}` +
        (unsettledDescendants.length > 0
          ? `；其 ${unsettledDescendants.length} 个未完成子节点已随结果收束`
          : "");
      deps.workingMemory.appendExecution(summary, deps.clock.now());
      digest.add({
        eventType: "goal.auto-completed",
        summary,
        importance: 0.85,
        ts: deps.clock.now(),
        count: 1,
      });
      logger.info("goal.auto-completed", {
        correlationId,
        goalId: current.id,
        evidence: candidate.evaluation.evidence,
      });
    }
  };

  const normalizeNewGoalPredicates = async (
    ops: GoalOp[],
    correlationId: string,
  ): Promise<GoalOp[]> => {
    if (!ops.some((op) => (op.op === "push" || op.op === "update") && op.node.successPredicate !== undefined)) {
      return ops;
    }
    const existing = new Map((await deps.goalStack.tree()).map((node) => [node.id, node]));
    return ops.map((op) => {
      if ((op.op !== "push" && op.op !== "update") || op.node.successPredicate === undefined) return op;
      const evaluation = evaluateGoalSuccess(op.node.successPredicate, deps.perceptionQuery);
      if (!evaluation.satisfied) return op;

      const previous = existing.get(op.node.id)?.successPredicate;
      const { successPredicate: _ignored, ...nodeWithoutPredicate } = op.node;
      const summary =
        `目标 ${op.node.id} 新声明的成功判据在声明前已经成立，不能证明本目标产生了新进展，` +
        `${previous === undefined ? "本次不启用自动判据" : "继续保留原判据"}：${evaluation.evidence}`;
      deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
      digest.add({
        eventType: "goal.predicate.already-satisfied-ignored",
        summary,
        importance: 0.9,
        ts: deps.clock.now(),
        count: 1,
      });
      logger.warn("goal.predicate.already-satisfied-ignored", {
        correlationId,
        goalId: op.node.id,
        evidence: evaluation.evidence,
      });
      return { ...op, node: nodeWithoutPredicate };
    });
  };

  const unmetGoalCompletion = async (ops: GoalOp[]): Promise<string | null> => {
    if (!ops.some((op) => op.op === "complete")) return null;
    const nodes = await deps.goalStack.tree();
    const predicates = new Map(nodes.map((node) => [node.id, node.successPredicate]));
    for (const op of ops) {
      if ((op.op === "push" || op.op === "update") && !predicates.has(op.node.id)) {
        predicates.set(op.node.id, op.node.successPredicate);
      }
      if (op.op !== "complete") continue;
      const predicate = predicates.get(op.node.id);
      if (predicate === undefined) continue;
      const evaluation = evaluateGoalSuccess(predicate, deps.perceptionQuery);
      if (!evaluation.satisfied) {
        return `目标 ${op.node.id} 的结构化成功判据尚未满足，禁止 complete：${evaluation.evidence}`;
      }
    }
    return null;
  };

  // ── clock 驱动定时器（到期表 + checkTimers；不依赖真实 setTimeout）──
  let timerSeq = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const waitUnsubs = new Set<() => void>();
  let activeWaitCancel: (() => void) | null = null;

  const clearActiveWait = (): void => {
    const cancel = activeWaitCancel;
    activeWaitCancel = null;
    try {
      cancel?.();
    } catch (e) {
      logger.warn("wait-cancel-error", { error: errMsg(e) });
    }
  };

  const mergePendingTrigger = (current: WakeTrigger | null, incoming: WakeTrigger): WakeTrigger => {
    if (current === null) return incoming;
    const rank = (t: WakeTrigger): number => {
      if (t.kind === "player-command") return 0;
      if (t.kind === "recovery") return 1;
      if (t.kind === "situation" && t.lane === "P1") return 2;
      if (t.kind === "skill-finished") return 3;
      if (t.kind === "situation" && t.lane === "P2") return 4;
      return 5;
    };
    if (rank(incoming) < rank(current)) return incoming;
    // 事件细节已经逐条进入 digest/会话历史；续跑只需要一个代表性触发器。
    return current;
  };

  const scheduleTimer = (due: number, fn: () => void): number => {
    timerSeq += 1;
    timers.set(timerSeq, { due, fn });
    return timerSeq;
  };
  const cancelTimer = (id: number): void => {
    timers.delete(id);
  };
  const clearFailureRetry = (): void => {
    if (failureRetryTimerId === null) return;
    cancelTimer(failureRetryTimerId);
    failureRetryTimerId = null;
  };
  const scheduleFailureRetry = (streak: number): void => {
    clearFailureRetry();
    const baseMs = Math.max(1_000, deps.config().gatekeeper.bufferMaxSec * 1_000);
    const delayMs = Math.min(FAILURE_RETRY_MAX_MS, baseMs * 2 ** Math.max(0, streak - 1));
    failureRetryTimerId = scheduleTimer(deps.clock.now() + delayMs, () => {
      failureRetryTimerId = null;
      wake({ kind: "recovery", note: `decision-failed-retry:${String(streak)}` });
    });
    logger.info("decision.retry-scheduled", { failStreak: streak, delayMs });
  };
  const checkTimers = (): void => {
    const now = deps.clock.now();
    const due: Array<() => void> = [];
    for (const [id, t] of timers) {
      if (t.due <= now) {
        timers.delete(id);
        due.push(t.fn);
      }
    }
    for (const fn of due) {
      try {
        fn();
      } catch (e) {
        logger.error("timer-handler-error", { error: errMsg(e) });
      }
    }
  };

  // ── 唤醒管理 ──
  const wake = (trigger: WakeTrigger, opts?: { immediate?: boolean }): void => {
    if (stopped) return;
    // 事件与技能收尾已由 cognition 入口记录；显式唤醒没有总线事件，补成持续会话中的 user 输入。
    if (
      trigger.kind !== "event" &&
      trigger.kind !== "skill-finished" &&
      trigger.kind !== "player-command" &&
      trigger.kind !== "situation"
    ) {
      deps.workingMemory.appendEvent(triggerInputText(trigger), deps.clock.now(), {
        critical: trigger.kind === "recovery",
      });
    }
    if (state === "deciding") {
      pendingTrigger = mergePendingTrigger(pendingTrigger, trigger); // 单决策在途：本轮结束后合并续跑
      return;
    }
    const now = deps.clock.now();
    const interval = deps.config().gatekeeper.minDecisionIntervalMs;
    if (opts?.immediate !== true && now - windowAnchorMs < interval) {
      // 合并窗口内：挂到窗口末尾一轮
      windowTrigger = trigger;
      if (windowTimerId === null) {
        windowTimerId = scheduleTimer(windowAnchorMs + interval, () => {
          windowTimerId = null;
          const t = windowTrigger;
          windowTrigger = null;
          if (t !== null) wake(t, { immediate: true });
        });
      }
      return;
    }
    startLoop(trigger);
  };

  const startLoop = (initial: WakeTrigger): void => {
    clearFailureRetry();
    state = "deciding";
    // 本轮即将消化 digest：窗口挂起唤醒的目的已达成，清掉避免空转
    windowTrigger = null;
    if (windowTimerId !== null) {
      cancelTimer(windowTimerId);
      windowTimerId = null;
    }
    currentRun = (async () => {
      let trigger: WakeTrigger | null = initial;
      while (trigger !== null && !stopped) {
        // 任意新决策都替代上一轮等待，避免旧定时器稍后产生过期唤醒。
        clearActiveWait();
        preempted = false;
        const controller = new AbortController();
        activeDecisionController = controller;
        const timeoutSignal = AbortSignal.timeout(deps.config().cognition.decisionTimeoutSec * 1000);
        const signal = AbortSignal.any([controller.signal, timeoutSignal]);
        try {
          await runOneDecision(trigger, signal);
        } catch (e) {
          // runOneDecision 内部已兜错；此处仅防未知异常砸掉循环
          logger.error("decision-loop-error", { error: errMsg(e) });
        } finally {
          if (activeDecisionController === controller) activeDecisionController = null;
        }
        windowAnchorMs = deps.clock.now();
        periodicAnchorMs = windowAnchorMs;
        trigger = pendingTrigger;
        pendingTrigger = null;
        if (trigger !== null) clearFailureRetry();
      }
    })().finally(() => {
      state = "idle";
      currentRun = null;
    });
  };

  // ── 单轮决策 ──
  const runOneDecision = async (trigger: WakeTrigger, decisionSignal: AbortSignal): Promise<void> => {
    const cfg = deps.config();
    const correlationId = deps.idGen();
    const startedTs = deps.clock.now();
    const startedMono = deps.clock.monotonic();
    deps.onDecisionStarted?.();
    deps.beforeDecision?.();
    const decisionEpoch = invalidationEpoch;
    deps.bus.publish("cognition", "agent.decision.requested", { trigger: trigger.kind }, { correlationId });

    let drained: ReturnType<IDigestBuffer["drain"]> = [];
    const collector = new TraceCollector();
    let contextBlocks: string[] = [];
    let modelInputChars = 0;
    let decision: DecisionOutput | null = null;
    let errorText: string | undefined;
    let outcomeNote: string | undefined;
    let wasPreempted = false;
    let wasInvalidated = false;
    let wasActionRejected = false;

    try {
      await reconcileSatisfiedGoals(correlationId);
      drained = digest.drain().sort((a, b) => b.importance - a.importance);
      void deps.workingMemory.compact().catch((e: unknown) => {
        logger.warn("working-memory.compact-schedule-failed", { error: errMsg(e) });
      });
      const eventDigestText =
        drained.length > 0
          ? drained
              .map(
                (d) =>
                  `- [${d.eventType}] ${d.summary}${d.count > 1 ? `（×${d.count}）` : ""}（重要度 ${d.importance.toFixed(2)}）`,
              )
              .join("\n")
          : "（自上次决策以来无新事件）";
      const goalStackText = await deps.goalStack.projectText();
      const path = await deps.goalStack.activePath();
      const taskDesc = path[path.length - 1]?.desc ?? "";
      deps.onTaskChanged(taskDesc);
      const snapshot = deps.projector.snapshot("survival-decision", SNAPSHOT_TOKEN_BUDGET);
      const keywords = splitKeywords(taskDesc, MEMORY_KEYWORDS_MAX);
      const tools: ToolDef[] = deps.toolRegistry
        .forAgent("main-brain")
        .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      const conversation = deps.workingMemory.conversationMessages();
      const fixedInputTokens =
        estimateTokens(JSON.stringify(conversation)) +
        estimateTokens(JSON.stringify(tools)) +
        cfg.cognition.decisionOutputReserveTokens;
      const systemTokens = estimateTokens(deps.prompts.mainBrain);
      const assemblyBudget = Math.max(
        systemTokens,
        cfg.cognition.maxDecisionTokens - fixedInputTokens,
      );
      const assembled = await deps.workingMemory.assemble({
        systemPrompt: deps.prompts.mainBrain,
        personaText: buildPersonaText(cfg),
        goalStackText,
        worldSnapshotText: snapshot.text,
        eventDigestText,
        ...(keywords.length > 0 ? { memoryQuery: { keywords, k: MEMORY_RECALL_K } } : {}),
        actionLogText: deps.workingMemory.actionLogText(),
        tokenBudget: assemblyBudget,
      });
      contextBlocks = assembled.blocks.map((b) => b.kind);
      const estimatedInputTokens = fixedInputTokens - cfg.cognition.decisionOutputReserveTokens + assembled.tokenEstimate;
      if (estimatedInputTokens > cfg.cognition.maxDecisionTokens) {
        logger.warn("decision.input-budget-overflow", {
          estimatedInputTokens,
          limit: cfg.cognition.maxDecisionTokens,
          fixedInputTokens,
          correlationId,
        });
      }
      // 事件、确定性执行结果和已验收动作摘要沿用同一会话；本轮 assistant/tool 草稿仅在
      // messages 中暂存，不能在预检前提交到工作记忆。当前快照始终作为最新 user 输入。
      const messages: Msg[] = [
        ...conversation,
        { role: "user", content: assembled.userText },
      ];
      modelInputChars =
        assembled.systemText.length + JSON.stringify(messages).length + JSON.stringify(tools).length;

      let toolSteps = 0;
      let modelRounds = 0;
      let forcedFinal = false;
      let parseRetried = false;
      let routeAffinity: ChatRequest["routeAffinity"];
      for (;;) {
        if (decisionSignal.aborted) {
          errorText = "决策已取消或超过整轮时限";
          break;
        }
        if (modelRounds >= cfg.cognition.maxModelRounds) {
          errorText = `已达模型往返上限（${cfg.cognition.maxModelRounds}）`;
          break;
        }
        const useTools = !forcedFinal && modelRounds < cfg.cognition.maxModelRounds - 1;
        if (!useTools) forcedFinal = true;
        modelRounds += 1;
        collector.addRequest(
          assembled.systemText.length +
            JSON.stringify(messages).length +
            (useTools ? JSON.stringify(tools).length : 0),
        );
        const r = await deps.router.chat("main-brain", {
          system: assembled.systemText,
          messages,
          ...(useTools ? { tools } : {}),
          ...(routeAffinity !== undefined ? { routeAffinity } : {}),
          metadata: { agentId: "main-brain", correlationId, playerId: deps.playerId },
        }, { signal: decisionSignal });
        if (!r.ok) {
          errorText = decisionSignal.aborted
            ? "决策已取消或超过整轮时限"
            : `模型调用失败（${r.error.kind}${"detail" in r.error ? `：${r.error.detail}` : ""}）`;
          if (!decisionSignal.aborted) {
            deps.workingMemory.appendExecution(`主Agent模型调用失败：${errorText}`, deps.clock.now(), {
              critical: true,
            });
          }
          break;
        }
        collector.addOutcome(r.value);
        routeAffinity = r.value.used;
        const resp = r.value.response;
        const calls = resp.toolCalls ?? [];
        if (useTools && calls.length > 0) {
          toolSteps += 1;
          const assistantMessage: Msg = {
            role: "assistant",
            ...(resp.text !== undefined ? { content: resp.text } : {}),
            toolCalls: calls,
          };
          messages.push(assistantMessage);
          deps.workingMemory.setActiveTools(calls.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })));
          try {
            for (const tc of calls) {
              let observation: string;
              try {
                observation = await deps.toolRegistry.invoke("main-brain", tc.name, tc.args, { correlationId });
              } catch (e) {
                observation = errMsg(e); // 越权/未知工具：错误文本回灌，模型可自纠
              }
              collector.addToolCall(tc.name, tc.args, observation);
              const toolMessage: Msg = { role: "tool", callId: tc.id, name: tc.name, content: observation };
              messages.push(toolMessage);
            }
          } finally {
            deps.workingMemory.setActiveTools([]);
          }
          if (decisionSignal.aborted) {
            errorText = "决策已取消或超过整轮时限";
            break;
          }
          if (toolSteps >= cfg.cognition.maxToolSteps) {
            forcedFinal = true;
            const limitMessage: Msg = {
              role: "user",
              content: "已达工具调用步数上限：请基于现有信息直接输出符合 DecisionOutput schema 的最终 JSON 决策，不要再调用工具。",
            };
            messages.push(limitMessage);
          }
          continue;
        }
        const text = resp.text ?? "";
        if (text !== "") {
          const assistantMessage: Msg = { role: "assistant", content: text };
          messages.push(assistantMessage);
        }
        const parsed = parseJsonWithSchema(text, DecisionOutputSchema);
        if (parsed.ok) {
          decision = parsed.value;
          break;
        }
        if (!parseRetried) {
          parseRetried = true;
          forcedFinal = true;
          const retryMessage: Msg = {
            role: "user",
            content: `你的输出未通过 DecisionOutput 校验：${parsed.error}。请只输出符合 schema 的 JSON，不要任何其他内容。`,
          };
          messages.push(retryMessage);
          continue;
        }
        errorText = `决策输出结构化失败：${parsed.error}`;
        break;
      }
    } catch (e) {
      errorText = `决策异常：${errMsg(e)}`;
    }

    wasPreempted = preempted;
    wasInvalidated = invalidationEpoch !== decisionEpoch;
    if (decision === null && (wasPreempted || wasInvalidated || stopped)) {
      for (const d of drained) digest.add(d);
      const cancellationReason: "preempted" | "stale" | "stopped" = wasPreempted
        ? "preempted"
        : wasInvalidated
          ? "stale"
          : "stopped";
      outcomeNote = cancellationReason;
      const summary = wasPreempted
        ? "主Agent在途决策已因本地反射取消"
        : wasInvalidated
          ? `主Agent在途决策已因态势变化取消：${latestInvalidationReason || "态势已变化"}`
          : "主Agent在途决策已因运行停止取消";
      deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
      deps.bus.publish(
        "cognition",
        "agent.decision.cancelled",
        { reason: cancellationReason },
        { correlationId },
      );
    } else if (decision === null) {
      // 失败：维持现状；digest 条目放回，等待周期检查/新事件驱动重试（09.2）
      for (const d of drained) digest.add(d);
      failStreak += 1;
      logger.warn("decision.failed", { correlationId, error: errorText ?? "unknown", failStreak });
      deps.workingMemory.appendExecution(`主Agent决策失败：${errorText ?? "unknown"}`, deps.clock.now(), { critical: true });
      deps.bus.publish("cognition", "agent.decision.failed", { error: errorText ?? "unknown" }, { correlationId });
      scheduleFailureRetry(failStreak);
      if (failStreak >= FAIL_STREAK_STUCK) {
        deps.bus.publish(
          "cognition",
          "health.stuck",
          { signal: "decision-failed", detail: errorText ?? "unknown", class: "model-layer" },
          { correlationId },
        );
      }
    } else {
      failStreak = 0;
      clearFailureRetry();
      try {
        if (wasPreempted || wasInvalidated) {
          resetPolicyVetoStreak();
          // 3.10：被中断的在途决策不产生任何目标栈变更，goalOps 整体作废
          outcomeNote = wasPreempted ? "preempted" : "stale";
          digest.add({
            eventType: wasPreempted ? "agent.decision.preempted" : "agent.decision.stale",
            summary: wasPreempted
              ? "决策在途被反射抢占：本轮 goalOps 与动作整体作废"
              : `决策期间出现使策略失效的新态势：${latestInvalidationReason || "态势已变化"}；本轮 goalOps 与动作整体作废`,
            importance: wasPreempted ? 0.7 : 0.9,
            ts: deps.clock.now(),
            count: 1,
          });
        } else {
          const serverCommandDisabled =
            decision.nextAction.kind === "server_command" && !cfg.cognition.allowServerCommands;
          if (serverCommandDisabled && decision.nextAction.kind === "server_command") {
            resetPolicyVetoStreak();
            wasActionRejected = true;
            outcomeNote = "server-command-disabled";
            const text = decision.nextAction.serverCommand.text;
            const summary = `服务器命令 ${text} 已由 cognition.allowServerCommands 配置禁用；本轮目标变更未应用，请改用普通生存技能。`;
            deps.audit("server_command", { text, error: "disabled-by-config", correlationId });
            digest.add({
              eventType: "server.command.disabled",
              summary,
              importance: 0.95,
              ts: deps.clock.now(),
              count: 1,
            });
            wake({ kind: "recovery", note: "server-command-disabled" });
          } else {
            const policyVeto = reviewDecisionPolicy(decision);
            if (policyVeto !== null) {
              wasActionRejected = true;
              outcomeNote = "decision-policy-vetoed";
              if (lastPolicyVetoCode === policyVeto.code) policyVetoStreak += 1;
              else {
                lastPolicyVetoCode = policyVeto.code;
                policyVetoStreak = 1;
              }
              const summary = `决策安全否决：${policyVeto.summary}`;
              digest.add({
                eventType: `decision.policy.${policyVeto.code}`,
                summary,
                importance: 1,
                ts: deps.clock.now(),
                count: 1,
              });
              deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
              logger.warn("decision.policy-vetoed", {
                code: policyVeto.code,
                policyVetoStreak,
              });
              if (policyVetoStreak === 1) {
                wake({ kind: "recovery", note: `decision-policy-vetoed:${policyVeto.code}` });
              }
            } else {
              resetPolicyVetoStreak();
              const preflight = preflightAction(decision);
              if (preflight.status === "rejected") {
                wasActionRejected = true;
                outcomeNote = preflight.outcome;
                digest.add({
                  eventType: preflight.eventType,
                  summary: preflight.summary,
                  importance: 0.9,
                  ts: deps.clock.now(),
                  count: 1,
                });
                logger.warn(preflight.eventType, {
                  skill: preflight.skillName,
                  summary: preflight.summary,
                });
                wake({ kind: "recovery", note: preflight.outcome });
              } else {
                if (preflight.status === "read-tool") {
                  wasActionRejected = true;
                } else if (decision.goalOps.length > 0) {
                  try {
                    const normalizedGoalOps = await normalizeNewGoalPredicates(
                      decision.goalOps,
                      correlationId,
                    );
                    const unmetCompletion = await unmetGoalCompletion(normalizedGoalOps);
                    if (unmetCompletion !== null) {
                      wasActionRejected = true;
                      outcomeNote = "goal-success-not-met";
                      digest.add({
                        eventType: "goal.success.not-met",
                        summary: unmetCompletion,
                        importance: 0.9,
                        ts: deps.clock.now(),
                        count: 1,
                      });
                      deps.workingMemory.appendExecution(unmetCompletion, deps.clock.now(), { critical: true });
                      logger.warn("goal.success.not-met", { summary: unmetCompletion });
                      wake({ kind: "recovery", note: "goal-success-not-met" });
                    } else {
                      await deps.goalStack.apply(normalizedGoalOps, deps.clock.now());
                    }
                  } catch (e) {
                    if (!(e instanceof GoalStackValidationError)) throw e;
                    wasActionRejected = true;
                    outcomeNote = "goal-validation-failed";
                    const activePath = await deps.goalStack.activePath();
                    const leaf = activePath[activePath.length - 1];
                    const pathHint =
                      activePath.length === 0
                        ? "当前无活动节点；新节点可直接成为活动根，kind 按实际粒度选择。"
                        : `当前活动路径：${activePath.map((node) => `${node.kind} ${node.id}`).join(" → ")}。`;
                    const leafHint =
                      leaf === undefined
                        ? ""
                        : leaf.kind === "step"
                          ? `step ${leaf.id} 已是最深层，禁止在其下 push 子节点；若它已达成，下一轮 goalOps 必须只包含 ${safeJsonStringify({ op: "complete", node: { id: leaf.id, kind: leaf.kind, desc: leaf.desc } })}，不要在同一轮追加 push/update/reprioritize；新阶段留到再下一轮。`
                          : `未显式 parentId 的 push 会挂到活动叶 ${leaf.kind} ${leaf.id} 下，新节点 kind 必须比父节点更深。`;
                    const summary = `目标变更未应用：${e.message}。${pathHint}${leafHint}`;
                    digest.add({
                      eventType: "goal.validation.failed",
                      summary,
                      importance: 0.9,
                      ts: deps.clock.now(),
                      count: 1,
                    });
                    deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
                    logger.warn("goal.validation-failed", { summary });
                    wake({ kind: "recovery", note: "goal-validation-failed" });
                  }
                }
                if (outcomeNote === undefined) {
                  const path2 = await deps.goalStack.activePath();
                  deps.onTaskChanged(path2[path2.length - 1]?.desc ?? "");
                  outcomeNote = await dispatchAction(
                    decision,
                    correlationId,
                    trigger,
                    preflight,
                    decisionSignal,
                  );
                  await handleSay(decision, correlationId, cfg, decisionSignal);
                }
              }
            }
          }
          deps.workingMemory.appendExecution(
            `主Agent动作 ${decision.nextAction.kind} 执行阶段：${outcomeNote}`,
            deps.clock.now(),
            {
              critical:
                outcomeNote.includes("failed") ||
                outcomeNote.includes("vetoed") ||
                outcomeNote.includes("disabled"),
            },
          );
        }
        // reasoningDigest 是模型生成内容，只有整轮未被抢占、未过时且通过全部预检后才可提交。
        // 被拒绝方案只保留上面的确定性失败事实，防止错误计划在后续轮次自我强化。
        if (!wasPreempted && !wasInvalidated && !wasActionRejected) {
          deps.workingMemory.appendAction(
            `决策[${decision.nextAction.kind}${outcomeNote !== undefined ? `/${outcomeNote}` : ""}]：${decision.reasoningDigest}`,
            deps.clock.now(),
          );
        }
      } catch (e) {
        errorText = `决策应用异常：${errMsg(e)}`;
        logger.error("decision.apply-error", { correlationId, error: errorText });
      }
    }

    const traceId = deps.idGen();
    const trace: DecisionTrace = {
      id: traceId,
      ts: startedTs,
      trigger: trigger.kind,
      triggerDetail: traceTriggerDetail(trigger),
      correlationId,
      summary: {
        reasoningDigest: decision?.reasoningDigest ?? "",
        nextAction: decision?.nextAction.kind ?? "none",
        goalChanged:
          decision !== null &&
          decision.goalOps.length > 0 &&
          !wasPreempted &&
          !wasInvalidated &&
          !wasActionRejected,
        ...(outcomeNote !== undefined ? { outcome: outcomeNote } : {}),
      },
      detail: {
        contextBlocks,
        modelInputChars,
        modelCalls: collector.modelCalls,
        modelRequestChars: collector.modelRequestChars,
        toolCalls: collector.toolCalls,
        decision,
        ...(errorText !== undefined ? { error: errorText } : {}),
        durationMs: deps.clock.monotonic() - startedMono,
        usage: { ...collector.usage },
        ...(collector.modelUsed !== undefined ? { modelUsed: collector.modelUsed } : {}),
      },
    };
    try {
      deps.traceSink(trace);
    } catch (e) {
      logger.error("trace-sink-error", { error: errMsg(e) });
    }
    if (decision !== null) {
      deps.bus.publish(
        "cognition",
        "agent.decision.made",
        { traceId, nextActionKind: decision.nextAction.kind },
        { correlationId },
      );
    }
  };

  // ── nextAction 分发（编排器确定性代码）──
  const preflightAction = (decision: DecisionOutput): ActionPreflight => {
    const action = decision.nextAction;
    if (action.kind !== "skill") return { status: "ready" };
    const { name, args } = action.skill;
    const registered = deps.skillRegistry.get(name);
    if (registered === null) {
      const readTool = deps.toolRegistry.forAgent("main-brain").find((tool) => tool.name === name);
      if (readTool !== undefined) return { status: "read-tool", name, args };
      const registeredNames = deps.skillRegistry
        .list()
        .map((skill) => skill.name)
        .join("、");
      return {
        status: "rejected",
        outcome: "skill-validation-failed",
        eventType: "skill.validation.failed",
        skillName: name,
        summary: `技能提交失败：${name} 未注册。已注册技能：${registeredNames || "（无）"}。nextAction.skill.name 必须从上述名称中原样选择；参数不确定时先通过 skills.describe 查询完整契约。只读工具只能在工具调用阶段使用，不能作为 nextAction.skill。`,
      };
    }
    const parsedArgs = registered.argsSchema.safeParse(args);
    if (!parsedArgs.success) {
      const detail = parsedArgs.error.issues
        .map((issue) => {
          const path = issue.path.map((part) => String(part)).join(".") || "(root)";
          return `${path}: ${issue.message}`;
        })
        .join("; ");
      return {
        status: "rejected",
        outcome: "skill-validation-failed",
        eventType: "skill.validation.failed",
        skillName: name,
        summary: `技能提交失败：${name} 参数不合法（${detail}）`,
      };
    }
    const normalizedSkillArgs = parsedArgs.data as Record<string, unknown>;
    if (GROUNDED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      const target = firstStringValue(normalizedSkillArgs);
      if (target !== undefined) {
        const verdict = deps.knowledge.guard.check(target);
        if (!verdict.allowed) {
          const suggestions =
            verdict.suggestions !== undefined && verdict.suggestions.length > 0
              ? `；建议改走：${verdict.suggestions.join("、")}`
              : "";
          return {
            status: "rejected",
            outcome: "grounding-vetoed",
            eventType: "grounding.vetoed",
            skillName: name,
            summary: `接地否决 ${name}（${target}）：${verdict.reason ?? "目标不存在或不可达"}${suggestions}`,
          };
        }
      }
    }
    return { status: "ready", normalizedSkillArgs };
  };

  const dispatchAction = async (
    decision: DecisionOutput,
    correlationId: string,
    trigger: WakeTrigger,
    preflight: Exclude<ActionPreflight, { status: "rejected" }>,
    signal: AbortSignal,
  ): Promise<string> => {
    const action = decision.nextAction;
    const hasWaitEvent =
      action.kind === "wait" && action.wait.untilEvent !== undefined && action.wait.untilEvent !== "";
    if (action.kind !== "wait" || hasWaitEvent || trigger.kind !== "periodic") unconditionalWaitStreak = 0;
    if (preflight.status === "read-tool") {
      try {
        const observation = await deps.toolRegistry.invoke(
          "main-brain",
          preflight.name,
          preflight.args,
          { correlationId },
        );
        // skills.describe({}) 的目录通常长于 300 字；若模型误把只读工具投到最终动作阶段，
        // 恢复通道必须把完整目录回灌，否则排在后面的技能会永久不可见并形成搜索循环。
        const replayChars = preflight.name === "skills.describe" ? 6_000 : 300;
        const summary = `只读工具纠偏执行 ${preflight.name}：${preview(observation, replayChars)}`;
        deps.workingMemory.appendExecution(summary, deps.clock.now());
        digest.add({
          eventType: "tool.replayed",
          summary,
          importance: 0.8,
          ts: deps.clock.now(),
          count: 1,
        });
        wake({ kind: "recovery", note: "read-tool-replayed" });
        return "read-tool-replayed";
      } catch (e) {
        const summary = `只读工具纠偏失败 ${preflight.name}：${preview(errMsg(e), 180)}`;
        deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
        digest.add({
          eventType: "tool.replay.failed",
          summary,
          importance: 0.9,
          ts: deps.clock.now(),
          count: 1,
        });
        wake({ kind: "recovery", note: "read-tool-replay-failed" });
        return "read-tool-replay-failed";
      }
    }
    const running = deps.skillEngine.current();
    if (running !== null) {
      const requestsSameSkill =
        action.kind === "skill" && action.skill.name === running.name;
      if (requestsSameSkill) {
        logger.debug("skill.duplicate-submit-skipped", {
          skill: running.name,
          invocationId: running.invocationId,
        });
        return "skill-already-running";
      }
      if (trigger.kind === "player-command") {
        await deps.skillEngine.abortCurrent("cancelled");
        logger.info("skill.owner-command-preempted", {
          runningSkill: running.name,
          invocationId: running.invocationId,
          nextAction: action.kind,
        });
      } else {
        const requested = action.kind === "skill" ? action.skill.name : action.kind;
        digest.add({
          eventType: "skill.action-deferred",
          signature: `skill.action-deferred:${running.invocationId}`,
          summary: `在途技能 ${running.name} 尚未结束；${requested} 延后到技能终态后重新决策`,
          importance: 0.65,
          ts: deps.clock.now(),
          count: 1,
        });
        logger.debug("skill.action-deferred", {
          runningSkill: running.name,
          invocationId: running.invocationId,
          requested,
          trigger: trigger.kind,
        });
        return "action-deferred-current-skill";
      }
    }
    switch (action.kind) {
      case "skill": {
        const { name } = action.skill;
        const normalizedArgs = preflight.normalizedSkillArgs;
        if (normalizedArgs === undefined) throw new Error(`技能 ${name} 缺少预检参数`);
        // 引擎外提交制：不 await 完成——skill.completed/failed 事件驱动下一轮
        deps.skillEngine.invoke(name, normalizedArgs, { correlationId }).catch((e: unknown) => {
          logger.error("skill.invoke-error", { skill: name, error: errMsg(e) });
        });
        return "skill-submitted";
      }
      case "server_command": {
        const text = action.serverCommand.text as `/${string}`;
        try {
          const reply = await deps.serverCommand(text);
          deps.audit("server_command", { text, reply, correlationId });
          digest.add({
            eventType: "server.command",
            summary: `服务器命令 ${text} 回执：${preview(reply, 80)}`,
            importance: 0.5,
            ts: deps.clock.now(),
            count: 1,
          });
          return "server-command-sent";
        } catch (e) {
          const msg = errMsg(e);
          deps.audit("server_command", { text, error: msg, correlationId });
          digest.add({
            eventType: "server.command",
            summary: `服务器命令 ${text} 发送失败：${preview(msg, 80)}`,
            importance: 0.6,
            ts: deps.clock.now(),
            count: 1,
          });
          wake({ kind: "recovery", note: "server-command-failed" });
          return "server-command-failed";
        }
      }
      case "delegate": {
        const res = await runResearchDelegation(
          { router: deps.router, toolRegistry: deps.toolRegistry, logger, playerId: deps.playerId },
          action.delegate,
          correlationId,
          {
            signal,
            maxToolSteps: deps.config().cognition.researchMaxToolSteps,
            maxModelRounds: deps.config().cognition.researchMaxModelRounds,
          },
        );
        if (res.ok) {
          digest.add({
            eventType: "delegation.result",
            summary: `研究结论（${action.delegate.agent}）：${preview(res.summary, 200)}（置信度 ${
              res.confidence !== undefined ? res.confidence.toFixed(2) : "?"
            }；来源 ${res.sources !== undefined && res.sources.length > 0 ? res.sources.join("、") : "-"}）`,
            importance: 0.7,
            ts: deps.clock.now(),
            count: 1,
          });
        } else {
          digest.add({
            eventType: "delegation.result",
            summary: `研究无结论（${action.delegate.agent}）：${res.reason ?? "未知原因"}`,
            importance: 0.7,
            ts: deps.clock.now(),
            count: 1,
          });
        }
        wake({ kind: "recovery", note: "delegation-finished" }); // 结论入 digest 后安排下一轮
        return res.ok ? "delegation-ok" : "delegation-failed";
      }
      case "wait": {
        const w = action.wait;
        let effectiveTimeoutSec = w.timeoutSec;
        if (!hasWaitEvent) {
          unconditionalWaitStreak += 1;
          const waitCfg = deps.config().cognition;
          if (unconditionalWaitStreak >= waitCfg.unconditionalWaitBackoffStartCount) {
            const exponent = unconditionalWaitStreak - waitCfg.unconditionalWaitBackoffStartCount + 1;
            const backedOff = w.timeoutSec * waitCfg.unconditionalWaitBackoffMultiplier ** exponent;
            effectiveTimeoutSec = Math.max(
              w.timeoutSec,
              Math.min(waitCfg.unconditionalWaitBackoffMaxSec, backedOff),
            );
            const summary =
              `连续第 ${String(unconditionalWaitStreak)} 次无事件条件等待，环境没有可确认进展；` +
              `原请求 ${String(w.timeoutSec)} 秒，本次等待 ${String(effectiveTimeoutSec)} 秒。` +
              "下轮必须重新检查时间、位置、游戏模式和阻塞条件，不得继续假设环境会自行推进。";
            digest.add({
              eventType: "decision.wait.backoff",
              signature: "decision.wait.backoff",
              summary,
              importance: 0.85,
              ts: deps.clock.now(),
              count: 1,
            });
            deps.workingMemory.appendExecution(summary, deps.clock.now(), { critical: true });
            logger.info("decision.wait-backoff", {
              streak: unconditionalWaitStreak,
              requestedTimeoutSec: w.timeoutSec,
              effectiveTimeoutSec,
            });
          }
        }
        let fired = false;
        let unsub: (() => void) | null = null;
        let timerId: number | null = null;
        const cleanup = (): void => {
          if (unsub !== null) {
            waitUnsubs.delete(unsub);
            unsub();
            unsub = null;
          }
          if (timerId !== null) {
            cancelTimer(timerId);
            timerId = null;
          }
        };
        const cancel = (): void => {
          if (fired) return;
          fired = true;
          cleanup();
        };
        const fire = (t: WakeTrigger): void => {
          if (fired) return;
          fired = true;
          cleanup();
          if (activeWaitCancel === cancel) activeWaitCancel = null;
          wake(t);
        };
        if (hasWaitEvent) {
          // 支持 'skill.completed:smelt.item' 形式：前缀订阅 + payload.skill 过滤
          const [typePart = "", filter] = w.untilEvent?.split(":") ?? [];
          const u = deps.bus.subscribePrefix(typePart, (e) => {
            if (filter !== undefined && filter !== "") {
              const skillName = (e.payload as { skill?: unknown } | null)?.skill;
              if (skillName !== filter) return;
            }
            fire({ kind: "event", event: e });
          });
          unsub = u;
          waitUnsubs.add(u);
        }
        timerId = scheduleTimer(deps.clock.now() + effectiveTimeoutSec * 1000, () => fire({ kind: "periodic" }));
        activeWaitCancel = cancel;
        return "waiting";
      }
    }
  };

  // ── sayToPlayer → Chat/Persona 润色 + 发声节流 ──
  const handleSay = async (
    decision: DecisionOutput,
    correlationId: string,
    cfg: AppConfig,
    signal: AbortSignal,
  ): Promise<void> => {
    const intent = decision.sayToPlayer;
    if (intent === null || intent.trim() === "") return;
    const now = deps.clock.now();
    if (now - lastSpokeMs < SAY_THROTTLE_MS) {
      logger.debug("say.throttled", { intent: preview(intent, 40) });
      return;
    }
    lastSpokeMs = now;
    let text = intent;
    try {
      const p = cfg.player.persona;
      const system = [
        deps.prompts.chatPersona,
        "",
        `persona：${p.name ?? "（未命名）"}${p.style !== undefined ? `，风格：${p.style}` : ""}`,
        `targetLang：${cfg.player.lang}`,
      ].join("\n");
      const r = await deps.router.chat("chat-persona", {
        system,
        messages: [{ role: "user", content: intent }],
        metadata: { agentId: "chat-persona", correlationId, playerId: deps.playerId },
      }, { signal });
      if (r.ok && r.value.response.text !== undefined && r.value.response.text.trim() !== "") {
        text = r.value.response.text.trim();
      }
    } catch (e) {
      logger.warn("say.persona-error", { error: errMsg(e) }); // 润色失败用原文
    }
    try {
      await deps.say(text);
    } catch (e) {
      logger.warn("say.failed", { error: errMsg(e) });
    }
  };

  return {
    wake,
    deciding: () => state === "deciding",
    start() {
      stopped = false;
      unconditionalWaitStreak = 0;
      // 重置防饿死锚点：暂停期间积压的 digest 不立即触发 periodic 唤醒
      periodicAnchorMs = deps.clock.now();
    },
    checkTimers,
    onTick() {
      checkTimers();
      if (stopped || state === "deciding") return;
      // 显式等待已经承担防饿死职责；仅 digest 积压不能绕过其退避时长。
      if (activeWaitCancel !== null) return;
      const cfg = deps.config();
      if (digest.size() > 0 && deps.clock.now() - periodicAnchorMs > cfg.gatekeeper.bufferMaxSec * 1000) {
        wake({ kind: "periodic" }); // 防饿死：digest 非空且距上次决策超时
      }
    },
    notePreempt() {
      if (state === "deciding") {
        preempted = true;
        activeDecisionController?.abort("preempted");
      }
    },
    noteInvalidation(reason) {
      invalidationEpoch += 1;
      latestInvalidationReason = reason;
      if (state === "deciding") activeDecisionController?.abort("invalidated");
    },
    async stop() {
      stopped = true;
      activeDecisionController?.abort("stopped");
      clearActiveWait();
      for (const u of waitUnsubs) {
        try {
          u();
        } catch (e) {
          logger.warn("wait-unsub-error", { error: errMsg(e) });
        }
      }
      waitUnsubs.clear();
      timers.clear();
      if (currentRun !== null) await currentRun;
      await deps.workingMemory.flush();
    },
  };
}
