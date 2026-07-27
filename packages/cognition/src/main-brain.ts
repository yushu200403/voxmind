/**
 * 主决策 Agent 循环（docs/03 · 3.5 / 3.6 / 3.10）：
 *  - 唤醒源：WAKE_NOW 判定 / digest 阈值 / 防饿死周期检查 / 技能收尾 / 显式 wake；
 *  - 合并窗口：决策结束后 minDecisionIntervalMs 内的普通唤醒合并到窗口末尾一轮；
 *    玩家指令与反射后续不受窗口约束；单决策在途，deciding 期间新唤醒置 pending 续跑；
 *  - 每轮：memory.assemble 装配上下文 → ≤maxToolSteps 工具循环（只读工具，串行）→
 *    DecisionOutput 结构化校验（失败一次重试机会）→ goalOps 原子应用（被抢占则整体作废）→
 *    nextAction 分发（skill 过接地闸 / server_command 审计 / delegate 研究循环 / wait 定时+事件）；
 *  - 决策失败：维持现状 + digest 放回；连续 ≥3 次发 health.stuck(model-layer)；
 *  - 定时器全部 clock 驱动（到期表 + checkTimers），ManualClock 可测。
 */
import type { Clock, IEventBus, ILogger } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { IWorkingMemory } from "@voxmind/memory";
import type { IModelRouter, Msg, ToolDef } from "@voxmind/model-gateway";
import type { ISnapshotProjector } from "@voxmind/perception";
import type { ISkillEngine } from "@voxmind/skills";
import {
  DecisionOutputSchema,
  type DecisionOutput,
  type DecisionTrace,
  type IDigestBuffer,
  type IGoalStack,
  type IToolRegistry,
  type TraceSink,
  type WakeTrigger,
} from "./contracts";
import { runResearchDelegation } from "./delegation";
import { TraceCollector } from "./traces";
import { errMsg, parseJsonWithSchema, preview, splitKeywords } from "./util";

const SAY_THROTTLE_MS = 3000;
const SNAPSHOT_TOKEN_BUDGET = 2000;
const MEMORY_RECALL_K = 5;
const MEMORY_KEYWORDS_MAX = 5;
const FAIL_STREAK_STUCK = 3;
const GROUNDED_PREFIXES = ["craft.", "mine.", "build."] as const;

export interface MainBrainDeps {
  bus: IEventBus;
  digest: IDigestBuffer;
  goalStack: IGoalStack;
  toolRegistry: IToolRegistry;
  skillEngine: ISkillEngine;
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
}

export interface MainBrainHandle {
  wake(trigger: WakeTrigger, opts?: { immediate?: boolean }): void;
  deciding(): boolean;
  /** 可重入最小修复：stop() 后允许重启（world.connect / lifecycle resume）——仅清除停止标记。 */
  start(): void;
  /** clock 驱动定时器检查（timer.tick / 每次事件判定后调用）。 */
  checkTimers(): void;
  /** system.timer.tick 钩子：checkTimers + digest 防饿死检查。 */
  onTick(): void;
  /** REFLEX 抢占标记：在途决策 goalOps 将整体作废（3.10）。 */
  notePreempt(): void;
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
  let preempted = false;
  let currentRun: Promise<void> | null = null;

  // ── clock 驱动定时器（到期表 + checkTimers；不依赖真实 setTimeout）──
  let timerSeq = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const waitUnsubs = new Set<() => void>();

  const scheduleTimer = (due: number, fn: () => void): number => {
    timerSeq += 1;
    timers.set(timerSeq, { due, fn });
    return timerSeq;
  };
  const cancelTimer = (id: number): void => {
    timers.delete(id);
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
    if (state === "deciding") {
      pendingTrigger = trigger; // 单决策在途：本轮结束后立即续跑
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
        preempted = false;
        try {
          await runOneDecision(trigger);
        } catch (e) {
          // runOneDecision 内部已兜错；此处仅防未知异常砸掉循环
          logger.error("decision-loop-error", { error: errMsg(e) });
        }
        windowAnchorMs = deps.clock.now();
        periodicAnchorMs = windowAnchorMs;
        trigger = pendingTrigger;
        pendingTrigger = null;
      }
    })().finally(() => {
      state = "idle";
      currentRun = null;
    });
  };

  // ── 单轮决策 ──
  const runOneDecision = async (trigger: WakeTrigger): Promise<void> => {
    const cfg = deps.config();
    const correlationId = deps.idGen();
    const startedTs = deps.clock.now();
    const startedMono = deps.clock.monotonic();
    deps.bus.publish("cognition", "agent.decision.requested", { trigger: trigger.kind }, { correlationId });

    const drained = digest.drain().sort((a, b) => b.importance - a.importance);
    const collector = new TraceCollector();
    let contextBlocks: string[] = [];
    let modelInputChars = 0;
    let decision: DecisionOutput | null = null;
    let errorText: string | undefined;
    let outcomeNote: string | undefined;
    let wasPreempted = false;

    try {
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
      const assembled = await deps.workingMemory.assemble({
        systemPrompt: deps.prompts.mainBrain,
        personaText: buildPersonaText(cfg),
        goalStackText,
        worldSnapshotText: snapshot.text,
        eventDigestText,
        ...(keywords.length > 0 ? { memoryQuery: { keywords, k: MEMORY_RECALL_K } } : {}),
        actionLogText: deps.workingMemory.actionLogText(),
        tokenBudget: Math.max(1, Math.floor(cfg.cognition.maxDecisionTokens / 2)),
      });
      contextBlocks = assembled.blocks.map((b) => b.kind);
      modelInputChars = assembled.systemText.length + assembled.userText.length;

      const tools: ToolDef[] = deps.toolRegistry
        .forAgent("main-brain")
        .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      const messages: Msg[] = [{ role: "user", content: assembled.userText }];

      let toolSteps = 0;
      let forcedFinal = false;
      let parseRetried = false;
      for (;;) {
        const useTools = !forcedFinal;
        const r = await deps.router.chat("main-brain", {
          system: assembled.systemText,
          messages,
          ...(useTools ? { tools } : {}),
          metadata: { agentId: "main-brain", correlationId, playerId: deps.playerId },
        });
        if (!r.ok) {
          errorText = `模型调用失败（${r.error.kind}${"detail" in r.error ? `：${r.error.detail}` : ""}）`;
          break;
        }
        collector.addOutcome(r.value);
        const resp = r.value.response;
        const calls = resp.toolCalls ?? [];
        if (useTools && calls.length > 0) {
          toolSteps += 1;
          messages.push({
            role: "assistant",
            ...(resp.text !== undefined ? { content: resp.text } : {}),
            toolCalls: calls,
          });
          for (const tc of calls) {
            let observation: string;
            try {
              observation = await deps.toolRegistry.invoke("main-brain", tc.name, tc.args, { correlationId });
            } catch (e) {
              observation = errMsg(e); // 越权/未知工具：错误文本回灌，模型可自纠
            }
            collector.addToolCall(tc.name, tc.args, observation);
            messages.push({ role: "tool", callId: tc.id, name: tc.name, content: observation });
          }
          if (toolSteps >= cfg.cognition.maxToolSteps) {
            forcedFinal = true;
            messages.push({
              role: "user",
              content: "已达工具调用步数上限：请基于现有信息直接输出符合 DecisionOutput schema 的最终 JSON 决策，不要再调用工具。",
            });
          }
          continue;
        }
        const text = resp.text ?? "";
        const parsed = parseJsonWithSchema(text, DecisionOutputSchema);
        if (parsed.ok) {
          decision = parsed.value;
          break;
        }
        if (!parseRetried) {
          parseRetried = true;
          messages.push({ role: "assistant", content: text });
          messages.push({
            role: "user",
            content: `你的输出未通过 DecisionOutput 校验：${parsed.error}。请只输出符合 schema 的 JSON，不要任何其他内容。`,
          });
          continue;
        }
        errorText = `决策输出结构化失败：${parsed.error}`;
        break;
      }
    } catch (e) {
      errorText = `决策异常：${errMsg(e)}`;
    }

    if (decision === null) {
      // 失败：维持现状；digest 条目放回，等待周期检查/新事件驱动重试（09.2）
      for (const d of drained) digest.add(d);
      failStreak += 1;
      logger.warn("decision.failed", { correlationId, error: errorText ?? "unknown", failStreak });
      deps.bus.publish("cognition", "agent.decision.failed", { error: errorText ?? "unknown" }, { correlationId });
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
      wasPreempted = preempted;
      try {
        if (wasPreempted) {
          // 3.10：被中断的在途决策不产生任何目标栈变更，goalOps 整体作废
          outcomeNote = "preempted";
          digest.add({
            eventType: "agent.decision.preempted",
            summary: "决策在途被反射抢占：本轮 goalOps 与动作整体作废",
            importance: 0.7,
            ts: deps.clock.now(),
            count: 1,
          });
        } else {
          if (decision.goalOps.length > 0) await deps.goalStack.apply(decision.goalOps, deps.clock.now());
          const path2 = await deps.goalStack.activePath();
          deps.onTaskChanged(path2[path2.length - 1]?.desc ?? "");
          outcomeNote = await dispatchAction(decision, correlationId);
          await handleSay(decision, correlationId, cfg);
        }
        deps.workingMemory.appendAction(
          `决策[${decision.nextAction.kind}${outcomeNote !== undefined ? `/${outcomeNote}` : ""}]：${decision.reasoningDigest}`,
          deps.clock.now(),
        );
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
      correlationId,
      summary: {
        reasoningDigest: decision?.reasoningDigest ?? "",
        nextAction: decision?.nextAction.kind ?? "none",
        goalChanged: decision !== null && decision.goalOps.length > 0 && !wasPreempted,
        ...(outcomeNote !== undefined ? { outcome: outcomeNote } : {}),
      },
      detail: {
        contextBlocks,
        modelInputChars,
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
  const dispatchAction = async (decision: DecisionOutput, correlationId: string): Promise<string> => {
    const action = decision.nextAction;
    switch (action.kind) {
      case "skill": {
        const { name, args } = action.skill;
        // 接地闸（3.14 / 07.6）：craft./mine./build. 类技能先过 guard
        if (GROUNDED_PREFIXES.some((p) => name.startsWith(p))) {
          const target = firstStringValue(args);
          if (target !== undefined) {
            const verdict = deps.knowledge.guard.check(target);
            if (!verdict.allowed) {
              const suggestions =
                verdict.suggestions !== undefined && verdict.suggestions.length > 0
                  ? `；建议改走：${verdict.suggestions.join("、")}`
                  : "";
              digest.add({
                eventType: "grounding.vetoed",
                summary: `接地否决 ${name}（${target}）：${verdict.reason ?? "目标不存在或不可达"}${suggestions}`,
                importance: 0.9,
                ts: deps.clock.now(),
                count: 1,
              });
              wake({ kind: "recovery", note: "grounding-vetoed" }); // 反馈可学习：立即安排下一轮
              return "grounding-vetoed";
            }
          }
        }
        if (deps.skillEngine.current() !== null) await deps.skillEngine.abortCurrent("cancelled");
        // 引擎外提交制：不 await 完成——skill.completed/failed 事件驱动下一轮
        deps.skillEngine.invoke(name, args, { correlationId }).catch((e: unknown) => {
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
        }
        return "server-command-sent";
      }
      case "delegate": {
        const res = await runResearchDelegation(
          { router: deps.router, toolRegistry: deps.toolRegistry, logger, playerId: deps.playerId },
          action.delegate,
          correlationId,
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
        let fired = false;
        let unsub: (() => void) | null = null;
        let timerId: number | null = null;
        const fire = (t: WakeTrigger): void => {
          if (fired) return;
          fired = true;
          if (unsub !== null) {
            waitUnsubs.delete(unsub);
            unsub();
            unsub = null;
          }
          if (timerId !== null) {
            cancelTimer(timerId);
            timerId = null;
          }
          wake(t);
        };
        if (w.untilEvent !== undefined && w.untilEvent !== "") {
          // 支持 'skill.completed:smelt.item' 形式：前缀订阅 + payload.skill 过滤
          const [typePart = "", filter] = w.untilEvent.split(":");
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
        timerId = scheduleTimer(deps.clock.now() + w.timeoutSec * 1000, () => fire({ kind: "periodic" }));
        return "waiting";
      }
    }
  };

  // ── sayToPlayer → Chat/Persona 润色 + 发声节流 ──
  const handleSay = async (decision: DecisionOutput, correlationId: string, cfg: AppConfig): Promise<void> => {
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
      });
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
      // 重置防饿死锚点：暂停期间积压的 digest 不立即触发 periodic 唤醒
      periodicAnchorMs = deps.clock.now();
    },
    checkTimers,
    onTick() {
      checkTimers();
      if (stopped || state === "deciding") return;
      const cfg = deps.config();
      if (digest.size() > 0 && deps.clock.now() - periodicAnchorMs > cfg.gatekeeper.bufferMaxSec * 1000) {
        wake({ kind: "periodic" }); // 防饿死：digest 非空且距上次决策超时
      }
    },
    notePreempt() {
      if (state === "deciding") preempted = true;
    },
    async stop() {
      stopped = true;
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
    },
  };
}
