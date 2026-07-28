/**
 * 认知层装配（Wave D）。契约见 ./contracts.ts；不得改动契约签名。
 * 装配要点：
 *  - Gatekeeper：Tier0 反射规则（criticalDrop/lava/drowning → REFLEX + reflexSkill）→
 *    Tier1 确定性规则（owner @/control.command/skill.completed → WAKE_NOW；威胁类模糊保守 WAKE_NOW；
 *    夜幕/背包满/闲聊 → BUFFER；远怪白天 → IGNORE）→ Tier2 小模型（gatekeeper 路由，timeout 1.5s
 *    不重试，超时威胁类视同 WAKE_NOW 其余 BUFFER；同签名短时缓存）；
 *  - digest：maxDigestEntries 硬上限，超限低分淘汰并按签名合并计数摘要；
 *  - 决策循环：唤醒合并窗口 minDecisionIntervalMs；单决策在途；上下文经 memory.assemble；
 *    只读工具（perception.query 系 / kb.* 全家 / memory.recall / goal.view / skills.describe/precheck）
 *    经 ToolRegistry 最小权限；最终 DecisionOutput 结构化校验；goalOps 原子应用；
 *    nextAction=skill → 接地闸 guard.check → skillEngine.invoke（引擎外提交制）；
 *    nextAction=server_command → chat.command + 审计；wait → 定时器/事件双出口；
 *  - 反射：REFLEX 直接 skillEngine.invoke(priority:'reflex')，结束后必触发一轮新决策；
 *  - 决策失败（模型层）：维持现状 + 退避重试，连环失败发 health.stuck(model-layer)；
 *  - 追踪：每决策一条 DecisionTrace → traceSink（player-runtime 经遥测上报控制面持久化）。
 */
import type { Clock, IEventBus, ILogger, Rng, Unsub, VoxEvent } from "@voxmind/core";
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
  /** 新增可选（契约扩展提案）：提示词目录；默认 cwd 相对 'prompts'。 */
  promptsDir?: string;
  /** 新增可选（契约扩展提案）：skills.precheck 用只读 SkillContext 基座；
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

  const mainBrain = createMainBrain({
    bus: deps.bus,
    digest,
    goalStack,
    toolRegistry,
    skillEngine: deps.skillEngine,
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
  });

  let ignoredCount = 0;
  const highFrequencyWakeTypes = new Set([
    "perception.mob.hostileNear",
    "perception.mob.leftArea",
    "perception.inventory.itemGained",
    "perception.summary",
  ]);
  const lastWakeAt = new Map<string, number>();

  const eventPayloadText = (e: VoxEvent): string => {
    let payload = "";
    try {
      payload = JSON.stringify(e.payload) ?? "";
    } catch {
      payload = String(e.payload);
    }
    return preview(payload, 900);
  };

  const recordAcceptedEvent = (verdict: GatekeeperVerdict, e: VoxEvent, activityText?: string): void => {
    // 遵守玩家聊天持久化开关：关闭时仍由本轮 digest 提供决策输入，但不写入跨重启会话。
    if (e.type === "perception.chat.message" && !deps.config().memory.persistPlayerChat) return;
    deps.workingMemory.appendEvent(
      `[${verdict.disposition}/${verdict.priority}] ${summarizeEvent(e)}\n事件详情：${eventPayloadText(e)}`,
      e.ts,
      {
        critical:
          verdict.disposition === "REFLEX" ||
          e.type === "skill.failed" ||
          e.type === "perception.player.died" ||
          e.type === "control.command",
        ...(activityText !== undefined ? { activityText } : {}),
      },
    );
  };

  const dispatchVerdict = (verdict: GatekeeperVerdict, e: VoxEvent, activityText?: string): void => {
    switch (verdict.disposition) {
      case "IGNORE":
        ignoredCount += 1;
        logger.debug("gatekeeper.ignored", { type: e.type, reason: verdict.reason, total: ignoredCount });
        break;

      case "BUFFER": {
        recordAcceptedEvent(verdict, e, activityText);
        digest.add({
          eventType: e.type,
          summary: summarizeEvent(e),
          importance: verdict.importance,
          ts: e.ts,
          count: 1,
        });
        if (digest.size() >= deps.config().gatekeeper.bufferMaxEvents) {
          mainBrain.wake({ kind: "buffer-threshold" });
        }
        break;
      }

      case "WAKE_NOW": {
        recordAcceptedEvent(verdict, e, activityText);
        if (e.type === "control.command") {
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
          mainBrain.wake({ kind: "player-command", text }, { immediate: true }); // 不受合并窗口约束
        } else {
          digest.add({
            eventType: e.type,
            summary: summarizeEvent(e),
            importance: verdict.importance,
            ts: e.ts,
            count: 1,
          });
          if (e.type === "skill.completed" || e.type === "skill.failed") {
            const skillName =
              typeof (e.payload as { skill?: unknown } | null)?.skill === "string"
                ? (e.payload as { skill: string }).skill
                : "";
            mainBrain.wake({
              kind: "skill-finished",
              skill: skillName,
              ok: e.type === "skill.completed",
              detail: eventPayloadText(e),
            });
          } else {
            const cooldownMs = deps.config().gatekeeper.sameTypeCooldownMs;
            const last = lastWakeAt.get(e.type) ?? Number.NEGATIVE_INFINITY;
            const suppress = highFrequencyWakeTypes.has(e.type) && e.ts - last < cooldownMs;
            if (suppress) {
              logger.debug("gatekeeper.wake-coalesced", { type: e.type, cooldownMs });
            } else {
              lastWakeAt.set(e.type, e.ts);
              mainBrain.wake({ kind: "event", event: e });
            }
          }
        }
        break;
      }

      case "REFLEX": {
        recordAcceptedEvent(verdict, e, activityText);
        const skillName = verdict.reflexSkill ?? "survive.fleeDanger";
        digest.add({
          eventType: e.type,
          summary: `反射触发 ${skillName}：${verdict.reason}`,
          importance: 0.9,
          ts: e.ts,
          count: 1,
        });
        mainBrain.notePreempt(); // 在途决策 goalOps 整体作废（3.10）
        deps.skillEngine
          .invoke(skillName, {}, {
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
    const verdict = await gatekeeper.judge(e);
    dispatchVerdict(verdict, e, activityText);
    mainBrain.checkTimers(); // 判定后驱动 clock 定时器（合并窗口/wait 超时）
  };

  const unsubs: Unsub[] = [];
  let started = false;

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
      }
      // 玩家指令与恢复决策不受合并窗口约束
      mainBrain.wake(trigger, {
        immediate: trigger.kind === "player-command" || trigger.kind === "recovery",
      });
    },

    start() {
      if (started) return;
      started = true;
      lastWakeAt.clear();
      mainBrain.start(); // stop() 后可重入（最小修复：仅清除 mainBrain 停止标记）
      unsubs.push(deps.bus.subscribePrefix("perception.", onEvent));
      unsubs.push(deps.bus.subscribe("skill.completed", onEvent));
      unsubs.push(deps.bus.subscribe("skill.failed", onEvent));
      const recordSkillLifecycle = async (e: VoxEvent): Promise<void> => {
        if (e.type !== "skill.started" && e.type !== "skill.aborted") return;
        deps.workingMemory.appendExecution(
          `${e.type === "skill.started" ? "技能开始" : "技能中断"}：${eventPayloadText(e)}`,
          e.ts,
          { critical: e.type === "skill.aborted" },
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
    },

    async stop() {
      for (const u of unsubs.splice(0)) u();
      started = false;
      await mainBrain.stop(); // 等在途决策落定 + 清定时器
    },

    deciding: () => mainBrain.deciding(),
  };
}
