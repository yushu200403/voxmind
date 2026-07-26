/**
 * 占位实现文件：Wave D 在此实现。契约见 ./contracts.ts；不得改动契约签名。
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
import type { Clock, IEventBus, ILogger, Rng } from "@voxmind/core";
import type { AppConfig } from "@voxmind/config";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { ILongTermMemory, IWorkingMemory } from "@voxmind/memory";
import type { IModelRouter } from "@voxmind/model-gateway";
import type { IPerceptionQuery, ISnapshotProjector } from "@voxmind/perception";
import type { GoalRepo } from "@voxmind/persistence";
import type { ISkillEngine, ISkillRegistry } from "@voxmind/skills";
import type { IGatekeeper, IGoalStack, TraceSink, WakeTrigger } from "./contracts";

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
}

export interface CognitionHandle {
  gatekeeper: IGatekeeper;
  goalStack: IGoalStack;
  /** 显式唤醒（恢复决策/玩家指令）。 */
  wake(trigger: WakeTrigger): void;
  start(): void;
  stop(): Promise<void>;
  /** 当前是否有决策在途（测试/观测）。 */
  deciding(): boolean;
}

export function createCognition(_deps: CognitionDeps): CognitionHandle {
  throw new Error("not implemented: Wave D cognition");
}
