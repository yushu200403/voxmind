/**
 * 配置 schema（单一事实源）与配置存取契约。
 * @doc docs/12-persistence-config.md#1242-关键配置项节选
 * @doc docs/08-model-layer.md#83-路由imodelrouter按-agent-选型的核心
 */
import { z } from "zod";
import type { Result, Unsub } from "@voxmind/core";

// ── 模型端点与路由 ─────────────────────────────────────
export const ModelAdapterIdSchema = z.enum([
  "openai-chat-completions",
  "openai-responses",
  "anthropic-messages",
  "gemini-generate-content",
]);
export type ModelAdapterId = z.infer<typeof ModelAdapterIdSchema>;

export const EmbeddingAdapterIdSchema = z.enum(["openai-embeddings", "gemini-embed-content"]);
export type EmbeddingAdapterId = z.infer<typeof EmbeddingAdapterIdSchema>;

export const EndpointSchema = z.object({
  baseUrl: z.url(),
  /** 密钥所在环境变量名（12.5：密钥绝不入配置明文）。 */
  apiKeyEnv: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** 兼容端点的实测能力覆盖；未声明时采用适配器安全默认。 */
  capabilities: z
    .object({
      jsonMode: z.boolean().optional(),
      reasoningEffort: z.boolean().optional(),
      /** 是否支持 required / 指定名称形式的强制工具选择；默认按支持处理。 */
      forcedToolChoice: z.boolean().optional(),
    })
    .optional(),
});
export type EndpointConfig = z.infer<typeof EndpointSchema>;

export const FallbackRefSchema = z.object({
  adapter: ModelAdapterIdSchema,
  endpointId: z.string(),
  model: z.string(),
});
export type FallbackRef = z.infer<typeof FallbackRefSchema>;

export const RouteParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  thinkingLevel: z.enum(["minimal", "low", "medium", "high"]).optional(),
});

export const RouteEntrySchema = z.object({
  adapter: ModelAdapterIdSchema,
  endpointId: z.string(),
  model: z.string(),
  params: RouteParamsSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
  retries: z.number().int().min(0).optional(),
  fallbacks: z.array(FallbackRefSchema).optional(),
  budget: z
    .object({
      perCallTokens: z.number().int().positive().optional(),
      perHourTokens: z.number().int().positive().optional(),
      perHourUsd: z.number().positive().optional(),
    })
    .optional(),
});
export type RouteEntry = z.infer<typeof RouteEntrySchema>;

export const EmbeddingRouteSchema = z.object({
  adapter: EmbeddingAdapterIdSchema,
  endpointId: z.string(),
  model: z.string(),
});
export type EmbeddingRoute = z.infer<typeof EmbeddingRouteSchema>;

/** 单价表（部署者维护；无单价时只显示 Token、不猜金额，08.7）。 */
export const ModelPriceSchema = z.object({
  inPerMTok: z.number().min(0),
  outPerMTok: z.number().min(0),
  cachedInPerMTok: z.number().min(0).optional(),
});

// ── 全量配置 ──────────────────────────────────────────
export const AppConfigSchema = z.object({
  server: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().min(1).max(65535).default(25565),
      auth: z.enum(["offline", "microsoft"]).default("offline"),
      username: z.string().default("VoxMind"),
      version: z.literal("1.21.1").default("1.21.1"),
    })
    .prefault({}),
  player: z
    .object({
      mode: z.enum(["autonomous", "assistant"]).default("autonomous"),
      /** 可指挥该 AI 的玩家名单（3.12.1 owner 制）。 */
      owners: z.array(z.string()).default([]),
      persona: z
        .object({
          name: z.string().optional(),
          style: z.string().optional(),
        })
        .prefault({}),
      lang: z.string().default("zh-CN"),
      serverPolicy: z
        .object({
          attackHz: z.number().positive().nullable().default(null),
          chatIntervalMs: z.number().positive().nullable().default(null),
        })
        .prefault({}),
      aggressiveness: z.number().min(0).max(1).default(0.4),
      nightPolicy: z.enum(["return-home", "shelter", "continue"]).default("return-home"),
    })
    .prefault({}),
  model: z
    .object({
      endpoints: z.record(z.string(), EndpointSchema).default({}),
      routes: z.record(z.string(), RouteEntrySchema).default({}),
      embedding: EmbeddingRouteSchema.optional(),
      defaults: z
        .object({
          timeoutMs: z.number().int().positive().default(60000),
          retries: z.number().int().min(0).default(2),
        })
        .prefault({}),
      budgets: z
        .object({
          perPlayerPerHourUsd: z.number().positive().default(2.0),
          perPlayerPerHourTokens: z.number().int().positive().default(2_400_000),
        })
        .prefault({}),
      prices: z.record(z.string(), ModelPriceSchema).default({}),
    })
    .prefault({}),
  gatekeeper: z
    .object({
      bufferMaxEvents: z.number().int().positive().default(8),
      bufferMaxSec: z.number().positive().default(45),
      tier2Enabled: z.boolean().default(true),
      maxDigestEntries: z.number().int().positive().default(64),
      minDecisionIntervalMs: z.number().int().min(0).default(2000),
      /** 兼容旧配置；态势调度启用后不再作为主节流机制。 */
      sameTypeCooldownMs: z.number().int().min(0).default(1500),
      /** 敌对生物感知与危险分级。20 格默认进入危险态势。 */
      hostileObserveRadius: z.number().positive().max(128).default(32),
      hostileDangerRadius: z.number().positive().max(128).default(20),
      hostileUrgentRadius: z.number().positive().max(128).default(12),
      hostileLeaveRadius: z.number().positive().max(160).default(40),
      hostileDistanceHysteresis: z.number().min(0).max(16).default(3),
      hostileDangerCount: z.number().int().positive().default(3),
      hostileUrgentCount: z.number().int().positive().default(6),
      /** 氧气低于该 air ticks 时直接触发本地上浮反射。 */
      drowningAirThreshold: z.number().int().min(1).max(299).default(180),
      /** Runtime 本地调度时钟；不触发模型调用。 */
      schedulerTickMs: z.number().int().min(25).max(1000).default(100),
      p1DebounceMs: z.number().int().min(0).default(100),
      p1MaxWaitMs: z.number().int().positive().default(300),
      p2DebounceMs: z.number().int().min(0).default(500),
      p2MaxWaitMs: z.number().int().positive().default(1500),
      p3DebounceMs: z.number().int().min(0).default(3000),
      p3MaxWaitMs: z.number().int().positive().default(30000),
      maxSituations: z.number().int().positive().default(128),
      /** 仅限制普通态势唤醒；保命、危险升级和玩家指令不因额度延迟。 */
      situationCallsPerMinute: z.number().positive().default(12),
      situationBurst: z.number().positive().default(3),
    })
    .superRefine((cfg, ctx) => {
      if (cfg.hostileUrgentRadius >= cfg.hostileDangerRadius) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileUrgentRadius"],
          message: "hostileUrgentRadius 必须小于 hostileDangerRadius",
        });
      }
      if (cfg.hostileDangerRadius > cfg.hostileObserveRadius) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileDangerRadius"],
          message: "hostileDangerRadius 必须小于等于 hostileObserveRadius",
        });
      }
      if (cfg.hostileUrgentRadius + cfg.hostileDistanceHysteresis >= cfg.hostileDangerRadius) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileDistanceHysteresis"],
          message: "hostileUrgentRadius + hostileDistanceHysteresis 必须小于 hostileDangerRadius",
        });
      }
      if (cfg.hostileDangerRadius + cfg.hostileDistanceHysteresis >= cfg.hostileLeaveRadius) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileDistanceHysteresis"],
          message: "hostileDangerRadius + hostileDistanceHysteresis 必须小于 hostileLeaveRadius",
        });
      }
      if (cfg.hostileLeaveRadius <= cfg.hostileObserveRadius) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileLeaveRadius"],
          message: "hostileLeaveRadius 必须大于 hostileObserveRadius",
        });
      }
      if (cfg.hostileDangerCount >= cfg.hostileUrgentCount) {
        ctx.addIssue({
          code: "custom",
          path: ["hostileDangerCount"],
          message: "hostileDangerCount 必须小于 hostileUrgentCount",
        });
      }
      if (cfg.schedulerTickMs > cfg.p1MaxWaitMs) {
        ctx.addIssue({
          code: "custom",
          path: ["schedulerTickMs"],
          message: "schedulerTickMs 不能大于 p1MaxWaitMs",
        });
      }
      for (const [debounce, maxWait, path] of [
        [cfg.p1DebounceMs, cfg.p1MaxWaitMs, "p1DebounceMs"],
        [cfg.p2DebounceMs, cfg.p2MaxWaitMs, "p2DebounceMs"],
        [cfg.p3DebounceMs, cfg.p3MaxWaitMs, "p3DebounceMs"],
      ] as const) {
        if (debounce > maxWait) {
          ctx.addIssue({
            code: "custom",
            path: [path],
            message: `${path} 不能大于对应的 maxWaitMs`,
          });
        }
      }
    })
    .prefault({}),
  cognition: z
    .object({
      maxToolSteps: z.number().int().positive().default(3),
      maxModelRounds: z.number().int().min(2).default(4),
      decisionTimeoutSec: z.number().positive().default(40),
      maxDecisionTokens: z.number().int().positive().default(24000),
      decisionOutputReserveTokens: z.number().int().positive().default(1536),
      researchMaxToolSteps: z.number().int().positive().default(2),
      researchMaxModelRounds: z.number().int().min(2).default(3),
      /** 低频生成反射策略；紧急事件仍由本地规则同步执行。 */
      reflexPolicyEnabled: z.boolean().default(true),
      reflexPolicyDebounceMs: z.number().int().min(0).max(60_000).default(5000),
      reflexPolicyMinIntervalSec: z.number().positive().max(3600).default(60),
      reflexPolicyTtlSec: z.number().positive().max(3600).default(300),
      /** 水肺效果至少剩余这些 tick 才允许抑制普通上浮反射。 */
      reflexPolicyWaterBreathingSafetyTicks: z.number().int().min(20).max(6000).default(200),
      /** 即使有水肺效果，氧气低于或等于该值仍执行硬上浮。 */
      reflexPolicyEmergencyAir: z.number().int().min(1).max(179).default(60),
      /** 策略 Agent 无权降低的本地迎战安全线。 */
      reflexPolicyHardMinHealth: z.number().min(1).max(20).default(10),
      reflexPolicyHardMaxHostiles: z.number().int().min(1).max(6).default(2),
      reflexPolicyCombatMaxAttacks: z.number().int().min(1).max(20).default(6),
      reflexPolicyCombatTimeoutSec: z.number().positive().min(2).max(30).default(10),
      /** 连续无事件条件等待从第几次开始延长。 */
      unconditionalWaitBackoffStartCount: z.number().int().positive().default(2),
      unconditionalWaitBackoffMultiplier: z.number().min(1).max(4).default(2),
      /** 仅限制退避产生的增量，不会缩短模型原本请求的等待。 */
      unconditionalWaitBackoffMaxSec: z.number().positive().default(120),
      allowServerCommands: z.boolean().default(false),
    })
    .superRefine((cfg, ctx) => {
      if (cfg.maxToolSteps >= cfg.maxModelRounds) {
        ctx.addIssue({
          code: "custom",
          path: ["maxToolSteps"],
          message: "maxToolSteps 必须小于 maxModelRounds，以保留最终决策轮",
        });
      }
      if (cfg.researchMaxToolSteps >= cfg.researchMaxModelRounds) {
        ctx.addIssue({
          code: "custom",
          path: ["researchMaxToolSteps"],
          message: "researchMaxToolSteps 必须小于 researchMaxModelRounds，以保留研究收束轮",
        });
      }
      if (cfg.reflexPolicyTtlSec < cfg.reflexPolicyMinIntervalSec) {
        ctx.addIssue({
          code: "custom",
          path: ["reflexPolicyTtlSec"],
          message: "reflexPolicyTtlSec 不能小于 reflexPolicyMinIntervalSec",
        });
      }
      if (cfg.decisionOutputReserveTokens >= cfg.maxDecisionTokens) {
        ctx.addIssue({
          code: "custom",
          path: ["decisionOutputReserveTokens"],
          message: "decisionOutputReserveTokens 必须小于 maxDecisionTokens",
        });
      }
    })
    .prefault({}),
  memory: z
    .object({
      reflectEverySec: z.number().positive().default(600),
      maxLongTermMB: z.number().positive().default(512),
      persistPlayerChat: z.boolean().default(false),
      recentHistoryLimit: z.number().int().min(25).max(50).default(32),
    })
    .prefault({}),
  reliability: z
    .object({
      checkpointEverySec: z.number().positive().default(60),
      healthRestartHours: z.number().positive().nullable().default(null),
      maxRestartsPer10min: z.number().int().positive().default(5),
      heartbeatIntervalMs: z.number().int().positive().default(5000),
      heartbeatMissTimeoutMs: z.number().int().positive().default(15000),
    })
    .prefault({}),
  telemetry: z
    .object({
      logLevel: z.enum(["error", "warn", "info", "debug"]).default("info"),
      retentionDays: z.number().positive().default(7),
      /** 产品要求固定 200；schema 拒绝其他值（12.4.2）。 */
      decisionTraceLimitPerPlayer: z.literal(200).default(200),
    })
    .prefault({}),
  control: z
    .object({
      apiPort: z.number().int().min(1).max(65535).default(7860),
      bindHost: z.string().default("127.0.0.1"),
      dataDir: z.string().default("data"),
    })
    .prefault({}),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

// ── 存取契约 ──────────────────────────────────────────
export interface IConfigStore {
  current(): AppConfig;
  /** 校验通过才应用并通知订阅者；失败返回 err 且保留旧值。 */
  update(patch: unknown): Result<AppConfig>;
  subscribe(cb: (cfg: AppConfig) => void): Unsub;
}

export interface LoadConfigOptions {
  /** 全局配置 JSON 文件路径（不存在则跳过）。 */
  globalFile?: string;
  /** 环境变量（默认 process.env；VOXMIND_* 别名表见 loader）。 */
  env?: Record<string, string | undefined>;
  /** 依次深合并的覆盖层（如玩家级配置）。 */
  overrides?: unknown[];
}
