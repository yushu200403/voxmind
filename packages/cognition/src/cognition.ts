/**
 * 认知层装配（Wave D）。契约见 ./contracts.ts；不得改动契约签名。
 * 装配要点：
 *  - Gatekeeper：Tier0 反射规则（criticalDrop/lava/drowning → REFLEX + reflexSkill）→
 *    Tier1 确定性规则（owner @/control.command/skill.completed → WAKE_NOW；威胁类模糊保守 WAKE_NOW；
 *    夜幕/背包满/闲聊 → BUFFER；远怪白天 → IGNORE）→ Tier2 小模型（gatekeeper 路由，timeout 1.5s
 *    不重试，超时威胁类视同 WAKE_NOW 其余 BUFFER；同签名短时缓存）；
 *  - 态势调度：高频事件按稳定 key/revision 归并，P1/P2/P3 双时间窗与普通调用额度治理；
 *  - digest：maxDigestEntries 硬上限，超限低分淘汰并按签名合并计数摘要；
 *  - 决策循环：单决策在途；P1 使旧决策失效；上下文经 memory.assemble；
 *    只读工具（perception.query 系 / kb.* 全家 / memory.recall / goal.view / skills.describe/precheck）
 *    经 ToolRegistry 最小权限；最终 DecisionOutput 结构化校验；goalOps 原子应用；
 *    nextAction=skill → 接地闸 guard.check → skillEngine.invoke（引擎外提交制）；
 *    nextAction=server_command → chat.command + 审计；wait → 定时器/事件双出口；
 *  - 反射：低频 reflex-policy Agent 生成有 TTL 的策略；热路径只同步读取缓存，硬底线与
 *    保守降级始终由本地代码执行。REFLEX 直接 skillEngine.invoke(priority:'reflex')；
 *  - 决策失败（模型层）：维持现状 + 退避重试，连环失败发 health.stuck(model-layer)；
 *  - 追踪：每决策一条 DecisionTrace → traceSink（player-runtime 经遥测上报控制面持久化）。
 */
import type { Clock, IEventBus, ILogger, Rng, Unsub, Vec3, VoxEvent } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { ILongTermMemory, IWorkingMemory } from "@voxmind/memory";
import type { IModelRouter } from "@voxmind/model-gateway";
import type { IPerceptionQuery, ISnapshotProjector } from "@voxmind/perception";
import type { GoalRepo } from "@voxmind/persistence";
import type { ISkillEngine, ISkillRegistry } from "@voxmind/skills";
import type { GatekeeperVerdict, IGatekeeper, IGoalStack, TraceSink, WakeTrigger } from "./contracts";
import { createDigestBuffer, summarizeEvent } from "./digest";
import { createGatekeeper } from "./gatekeeper";
import { createGoalStack } from "./goal-stack";
import { createMainBrain } from "./main-brain";
import { loadPrompts } from "./prompts";
import { createReflexPolicyAgent } from "./reflex-policy";
import { classifySkillInterruption } from "./skill-failure";
import { createSituationScheduler, type SituationScheduler } from "./situation-scheduler";
import { createToolRegistry } from "./tool-registry";
import { registerCognitionTools, type SkillCtxBase } from "./tools";
import { errMsg, preview } from "./util";

export interface CognitionDeps {
  bus: IEventBus;
  perceptionQuery: IPerceptionQuery;
  projector: ISnapshotProjector;
  skillEngine: ISkillEngine;
  skillRegistry: ISkillRegistry;
  memory: ILongTermMemory;
  workingMemory: IWorkingMemory;
  knowledge: IKnowledgeBase;
  router: IModelRouter;
  goalRepo: GoalRepo;
  config: () => AppConfig;
  clock: Clock;
  rng: Rng;
  idGen: () => string;
  logger: ILogger;
  traceSink: TraceSink;
  playerId: string;
  /** 发声与服务器命令通道（player-runtime 注入 chat.say / chat.command 包装）。 */
  say: (text: string) => Promise<void>;
  serverCommand: (text: `/${string}`) => Promise<string>;
  audit: (action: string, detail: Record<string, unknown>) => void;
  /** 提示词目录；默认使用 cwd 下的 prompts。 */
  promptsDir?: string;
  /** skills.precheck 使用的只读 SkillContext 基座；
   *  缺省用 perceptionQuery+knowledge 构造降级版（act 为抛错代理）。 */
  skillCtxBase?: SkillCtxBase;
}

export interface CognitionHandle {
  gatekeeper: IGatekeeper;
  goalStack: IGoalStack;
  /** 显式唤醒（恢复决策/玩家指令）。 */
  wake(trigger: WakeTrigger): void;
  /** 幂等；stop() 后可再次 start()（暂停恢复/世界重连）。 */
  start(): void;
  /** 幂等；退订事件并等在途决策落定。 */
  stop(): Promise<void>;
  /** 当前是否有决策在途（测试/观测）。 */
  deciding(): boolean;
}

export function createCognition(deps: CognitionDeps): CognitionHandle {
  const logger = deps.logger.child({ module: "cognition", playerId: deps.playerId });
  const prompts = loadPrompts(deps.promptsDir ?? "prompts");

  const digest = createDigestBuffer({ maxEntries: () => deps.config().gatekeeper.maxDigestEntries });
  const goalStack = createGoalStack({ repo: deps.goalRepo });

  const reflexPolicy = createReflexPolicyAgent({
    router: deps.router,
    perception: deps.perceptionQuery,
    config: deps.config,
    clock: deps.clock,
    logger,
    playerId: deps.playerId,
    systemPrompt: prompts.reflexPolicy,
    onUpdated: (policy, sourceRoute) => {
      const summary = `反射策略已更新（${sourceRoute}）：战斗=${policy.combat.stance}，水肺保护=${
        policy.underwater.honorWaterBreathing ? "启用" : "停用"
      }；${policy.rationale}`;
      digest.add({
        eventType: "agent.reflex-policy.updated",
        summary,
        importance: 0.45,
        ts: deps.clock.now(),
        count: 1,
      });
      deps.workingMemory.appendEvent(summary, deps.clock.now());
    },
  });

  /** 当前任务一句话缓存（gatekeeper Tier2 输入；主决策每轮更新）。 */
  let currentTaskDesc = "";

  const gatekeeper = createGatekeeper({
    router: deps.router,
    config: deps.config,
    clock: deps.clock,
    logger,
    tier2Prompt: prompts.gatekeeperTier2,
    currentTask: () => currentTaskDesc,
    playerId: deps.playerId,
  });

  const toolRegistry = createToolRegistry({ logger, audit: deps.audit });
  registerCognitionTools({
    registry: toolRegistry,
    perceptionQuery: deps.perceptionQuery,
    knowledge: deps.knowledge,
    memory: deps.memory,
    goalStack,
    skillRegistry: deps.skillRegistry,
    logger,
    ...(deps.skillCtxBase !== undefined ? { skillCtxBase: deps.skillCtxBase } : {}),
  });

  let situationScheduler: SituationScheduler | null = null;

  const mainBrain = createMainBrain({
    bus: deps.bus,
    digest,
    goalStack,
    toolRegistry,
    skillEngine: deps.skillEngine,
    skillRegistry: deps.skillRegistry,
    perceptionQuery: deps.perceptionQuery,
    projector: deps.projector,
    workingMemory: deps.workingMemory,
    knowledge: deps.knowledge,
    router: deps.router,
    config: deps.config,
    clock: deps.clock,
    idGen: deps.idGen,
    logger,
    traceSink: deps.traceSink,
    playerId: deps.playerId,
    say: deps.say,
    serverCommand: deps.serverCommand,
    audit: deps.audit,
    prompts: { mainBrain: prompts.mainBrain, chatPersona: prompts.chatPersona },
    onTaskChanged: (desc) => {
      currentTaskDesc = desc;
    },
    beforeDecision: () => {
      situationScheduler?.deliverPending();
    },
    onDecisionStarted: () => {
      situationScheduler?.noteDecisionStarted();
    },
  });

  let ignoredCount = 0;

  const eventPayloadText = (e: VoxEvent): string => {
    let payload = "";
    try {
      payload = JSON.stringify(e.payload) ?? "";
    } catch {
      payload = String(e.payload);
    }
    return preview(payload, 900);
  };

  const recordFullEvent = (verdict: GatekeeperVerdict, e: VoxEvent, activityText?: string): void => {
    // 遵守玩家聊天持久化开关：关闭时仍由本轮 digest 提供决策输入，但不写入跨重启会话。
    if (e.type === "perception.chat.message" && !deps.config().memory.persistPlayerChat) return;
    const interruption =
      e.type === "skill.failed" || e.type === "skill.aborted"
        ? classifySkillInterruption(e.payload)
        : null;
    deps.workingMemory.appendEvent(
      `[${verdict.disposition}/${verdict.priority}] ${summarizeEvent(e)}\n事件详情：${eventPayloadText(e)}${
        interruption !== null ? `\n证据分类：${interruption.evidenceNote}` : ""
      }`,
      e.ts,
      {
        critical:
          verdict.disposition === "REFLEX" ||
          (e.type === "skill.failed" && interruption?.schedulingCancellation !== true) ||
          e.type === "perception.player.died" ||
          e.type === "control.command",
        ...(activityText !== undefined ? { activityText } : {}),
      },
    );
  };

  situationScheduler = createSituationScheduler({
    config: deps.config,
    clock: deps.clock,
    logger,
    digest,
    currentSkill: () => deps.skillEngine.current(),
    onWake: (trigger) => {
      mainBrain.wake(trigger, { immediate: true });
    },
    onInvalidate: (reason) => {
      mainBrain.noteInvalidation(reason);
    },
    onUrgent: (reason) => {
      const decision = reflexPolicy.decideUrgentThreat();
      const skillName = decision.action === "engage" ? "combat.engage" : "survive.fleeDanger";
      const args = decision.action === "engage" ? decision.args : {};
      digest.add({
        eventType: "situation.urgent-reflex",
        summary: `紧急态势触发 ${skillName}：${decision.reason}；${reason}`,
        importance: 1,
        ts: deps.clock.now(),
        count: 1,
      });
      mainBrain.notePreempt();
      deps.skillEngine
        .invoke(skillName, args, {
          priority: "reflex",
          ...(decision.action === "engage"
            ? { timeoutMs: deps.config().cognition.reflexPolicyCombatTimeoutSec * 1000 }
            : {}),
        })
        .then((result) => {
          if (
            skillName !== "combat.engage" ||
            result.status !== "failed" ||
            result.reason.kind === "interrupted-by-threat" ||
            deps.skillEngine.current()?.priority === "reflex"
          ) {
            return;
          }
          return deps.skillEngine.invoke("survive.fleeDanger", {}, { priority: "reflex" });
        })
        .catch(async (err: unknown) => {
          logger.error("urgent-reflex.invoke-error", {
            skill: skillName,
            error: errMsg(err),
          });
          if (skillName !== "combat.engage" || deps.skillEngine.current()?.priority === "reflex") {
            return;
          }
          try {
            await deps.skillEngine.invoke("survive.fleeDanger", {}, { priority: "reflex" });
          } catch (fallbackError: unknown) {
            logger.error("urgent-reflex.fallback-error", {
              skill: "survive.fleeDanger",
              error: errMsg(fallbackError),
            });
          }
        });
    },
    onDeliver: (situations) => {
      const memorySituations = deps.config().memory.persistPlayerChat
        ? situations
        : situations.filter((s) => !s.key.startsWith("chat:"));
      if (memorySituations.length === 0) return;
      const activityText = memorySituations.find((s) => s.activityText !== undefined)?.activityText;
      deps.workingMemory.appendEvent(
        `态势交付：\n${memorySituations
          .map((s) => `- [${s.lane}/r${s.revision}] ${s.summary}`)
          .join("\n")}`,
        deps.clock.now(),
        {
          critical: memorySituations.some((s) => s.lane === "P1"),
          ...(activityText !== undefined ? { activityText } : {}),
        },
      );
    },
  });

  const dispatchVerdict = (verdict: GatekeeperVerdict, e: VoxEvent, activityText?: string): void => {
    switch (verdict.disposition) {
      case "IGNORE":
        ignoredCount += 1;
        logger.debug("gatekeeper.ignored", { type: e.type, reason: verdict.reason, total: ignoredCount });
        break;

      case "BUFFER": {
        if (
          e.type === "perception.player.died" ||
          e.type === "perception.chat.message"
        ) {
          recordFullEvent(verdict, e, activityText);
        }
        situationScheduler?.ingest(e, verdict, activityText);
        break;
      }

      case "WAKE_NOW": {
        if (e.type === "control.command") {
          recordFullEvent(verdict, e, activityText);
          // 3.12.1 / 3.7：玩家指令并入目标栈由主决策在循环里 goalOps push（提示词约束）
          const text =
            typeof (e.payload as { text?: unknown } | null)?.text === "string"
              ? (e.payload as { text: string }).text
              : "";
          digest.add({
            eventType: e.type,
            summary: `玩家指令：${text}`,
            importance: verdict.importance,
            ts: e.ts,
            count: 1,
          });
          mainBrain.noteInvalidation(`玩家新指令：${text}`);
          mainBrain.wake({ kind: "player-command", text }, { immediate: true }); // 不受合并窗口约束
        } else {
          if (
            e.type === "skill.completed" ||
            e.type === "skill.failed" ||
            e.type === "perception.player.respawned" ||
            e.type === "perception.chat.message"
          ) {
            recordFullEvent(verdict, e, activityText);
          }
          situationScheduler?.ingest(e, verdict, activityText);
        }
        break;
      }

      case "REFLEX": {
        recordFullEvent(verdict, e, activityText);
        const skillName = verdict.reflexSkill ?? "survive.fleeDanger";
        const running = deps.skillEngine.current();
        if (running?.priority === "reflex") {
          digest.add({
            eventType: "reflex.evidence-merged",
            signature: `reflex.evidence-merged:${running.invocationId}`,
            summary: `反射 ${running.name} 在途；新的 ${skillName} 保命证据已归并，待当前反射终态后统一重评估`,
            importance: 1,
            ts: e.ts,
            count: 1,
          });
          logger.debug("reflex.inflight-evidence-merged", {
            runningSkill: running.name,
            requestedSkill: skillName,
            invocationId: running.invocationId,
          });
          break;
        }
        digest.add({
          eventType: e.type,
          summary: `反射触发 ${skillName}：${verdict.reason}`,
          importance: 0.9,
          ts: e.ts,
          count: 1,
        });
        mainBrain.notePreempt(); // 在途决策 goalOps 整体作废（3.10）
        let args: Record<string, unknown> = {};
        if (skillName === "survive.fleeDanger" && e.type === "perception.danger.lava") {
          const position = (e.payload as { position?: unknown } | null)?.position;
          if (position !== null && typeof position === "object") {
            const candidate = position as Partial<Vec3>;
            if (
              typeof candidate.x === "number" && Number.isFinite(candidate.x) &&
              typeof candidate.y === "number" && Number.isFinite(candidate.y) &&
              typeof candidate.z === "number" && Number.isFinite(candidate.z)
            ) {
              args = { from: { x: candidate.x, y: candidate.y, z: candidate.z } };
            }
          }
        }
        deps.skillEngine
          .invoke(skillName, args, {
            priority: "reflex",
            ...(e.correlationId !== undefined ? { correlationId: e.correlationId } : {}),
          })
          .then((res) => {
            // 反射结束后一律触发一轮新决策（3.10），不受合并窗口约束
            mainBrain.wake(
              {
                kind: "skill-finished",
                skill: skillName,
                ok: res.status === "success",
                detail: res.status === "success" ? "反射技能完成" : `反射技能${res.status}`,
              },
              { immediate: true },
            );
          })
          .catch((err: unknown) => {
            logger.error("reflex.invoke-error", { skill: skillName, error: errMsg(err) });
          });
        break;
      }
    }
  };

  const onEvent = async (e: VoxEvent): Promise<void> => {
    // Gatekeeper Tier2 可能等待模型；记录事件到达瞬间的工具状态，避免异步判定造成时序丢失。
    const activityText = deps.workingMemory.activeExecutionText();
    reflexPolicy.observe(e);
    reflexPolicy.tick();
    const deferPolicyTimer =
      e.type === "system.timer.tick" && deps.skillEngine.current()?.priority === "reflex";
    const verdict = (deferPolicyTimer ? null : reflexPolicy.eventOverride(e)) ?? await gatekeeper.judge(e);
    dispatchVerdict(verdict, e, activityText);
    situationScheduler?.tick();
    mainBrain.checkTimers(); // 判定后驱动 clock 定时器（合并窗口/wait 超时）
  };

  const unsubs: Unsub[] = [];
  let started = false;
  let deferredWake: WakeTrigger | null = null;

  return {
    gatekeeper,
    goalStack,

    wake(trigger) {
      if (trigger.kind === "player-command") {
        deps.workingMemory.appendEvent(`玩家指令：${trigger.text}`, deps.clock.now(), { critical: true });
        digest.add({
          eventType: "control.command",
          summary: `玩家指令：${trigger.text}`,
          importance: 0.9,
          ts: deps.clock.now(),
          count: 1,
        });
        mainBrain.noteInvalidation(`玩家新指令：${trigger.text}`);
      }
      if (!started) {
        if (
          deferredWake === null ||
          trigger.kind === "player-command" ||
          deferredWake.kind !== "player-command"
        ) {
          deferredWake = trigger;
        }
        return;
      }
      // 玩家指令与恢复决策不受合并窗口约束
      mainBrain.wake(trigger, {
        immediate: trigger.kind === "player-command" || trigger.kind === "recovery",
      });
    },

    start() {
      if (started) return;
      started = true;
      situationScheduler?.reset();
      reflexPolicy.start();
      mainBrain.start(); // stop() 后可再次启动（世界重连/生命周期恢复）。
      unsubs.push(deps.bus.subscribePrefix("perception.", onEvent));
      unsubs.push(deps.bus.subscribe("skill.completed", onEvent));
      unsubs.push(deps.bus.subscribe("skill.failed", onEvent));
      unsubs.push(deps.bus.subscribe("skill.aborted", onEvent));
      const recordSkillLifecycle = async (e: VoxEvent): Promise<void> => {
        if (e.type !== "skill.started" && e.type !== "skill.aborted") return;
        const interruption = e.type === "skill.aborted" ? classifySkillInterruption(e.payload) : null;
        deps.workingMemory.appendExecution(
          e.type === "skill.started"
            ? `技能开始：${eventPayloadText(e)}`
            : `技能中断：${eventPayloadText(e)}\n证据分类：${interruption?.evidenceNote ?? "原因未知"}`,
          e.ts,
          { critical: e.type === "skill.aborted" && interruption?.schedulingCancellation !== true },
        );
      };
      unsubs.push(deps.bus.subscribe("skill.started", recordSkillLifecycle));
      unsubs.push(deps.bus.subscribe("skill.aborted", recordSkillLifecycle));
      unsubs.push(deps.bus.subscribe("control.command", onEvent));
      unsubs.push(
        deps.bus.subscribe("system.timer.tick", async (e) => {
          await onEvent(e); // Tier1 → IGNORE（统一通路，保留计数）
          mainBrain.onTick(); // digest 防饿死检查 + 定时器
        }),
      );
      const wake = deferredWake;
      deferredWake = null;
      if (wake !== null) {
        mainBrain.wake(wake, {
          immediate: wake.kind === "player-command" || wake.kind === "recovery",
        });
      }
    },

    async stop() {
      for (const u of unsubs.splice(0)) u();
      started = false;
      reflexPolicy.stop();
      await mainBrain.stop(); // 等在途决策落定 + 清定时器
    },

    deciding: () => mainBrain.deciding(),
  };
}
