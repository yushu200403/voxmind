/**
 * 按 kind 的 payload schema：握手 / 控制命令 / 遥测 / ack / error。
 * @doc docs/11-web-ui-api.md#115-通信协议protocol-包必须
 */
import { z } from "zod";
import type { Result } from "@voxmind/core";
import { domainError, err, ok } from "@voxmind/core";

// ── 握手（版本协商 [必须]）─────────────────────────────
export const HandshakeSchema = z.object({
  op: z.literal("handshake"),
  v: z.number().int().min(1),
  role: z.enum(["control-plane", "runtime-host", "player-runtime", "web-ui"]),
  appVersion: z.string(),
  playerId: z.string().optional(),
});
export type Handshake = z.infer<typeof HandshakeSchema>;

// ── 控制面 → Runtime ──────────────────────────────────
export const ControlCommandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("lifecycle"),
    action: z.enum(["stop", "pause", "resume"]),
  }),
  /** 世界连接控制：断开=下线 MC 但进程存活（AI 决策挂起）；连接=重新上线。 */
  z.object({ op: z.literal("world"), action: z.enum(["disconnect", "connect"]) }),
  z.object({ op: z.literal("command"), nl: z.string().min(1) }),
  z.object({ op: z.literal("chat"), text: z.string().min(1) }),
  z.object({ op: z.literal("config.update"), patch: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("route.update"), routes: z.record(z.string(), z.unknown()) }),
]);
export type ControlCommand = z.infer<typeof ControlCommandSchema>;

// ── Runtime → 控制面（遥测）───────────────────────────
export const HealthStatusSchema = z.object({
  liveness: z.boolean(),
  readiness: z.boolean(),
  state: z.string(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

const WorldViewVec3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

export const WorldViewSelfSchema = z.object({
  yaw: z.number(),
  pitch: z.number(),
  velocity: WorldViewVec3Schema,
  air: z.number(),
  onGround: z.boolean(),
  inWater: z.boolean(),
  inLava: z.boolean(),
  gameMode: z.enum(["survival", "creative", "adventure", "spectator"]),
});
export type WorldViewSelf = z.infer<typeof WorldViewSelfSchema>;

export const WorldViewEnvSchema = z.object({
  timeOfDay: z.number(),
  phase: z.enum(["day", "dusk", "night", "dawn"]),
  weather: z.enum(["clear", "rain", "thunder"]),
  dimension: z.enum(["overworld", "the_nether", "the_end"]),
  biome: z.string().optional(),
  lightLevel: z.number().int().min(0).max(15).optional(),
});
export type WorldViewEnv = z.infer<typeof WorldViewEnvSchema>;

export const NearbyEntitySchema = z.object({
  id: z.number().int().min(0),
  kind: z.string(),
  category: z.enum(["hostile", "player", "neutral", "passive", "other", "unknown"]),
  position: WorldViewVec3Schema,
  distance: z.number().min(0),
  health: z.number().optional(),
  username: z.string().optional(),
  aimingAtMe: z.union([z.boolean(), z.literal("unknown")]).optional(),
});
export type NearbyEntity = z.infer<typeof NearbyEntitySchema>;

/**
 * Runtime 最近一次真实世界观测的有界视图。
 * self/env/nearbyEntities 缺失表示该观测批次没有对应数据，不得由发送端补默认值。
 */
export const WorldViewSchema = z.object({
  observedAt: z.number().min(0).max(MAX_TIMESTAMP_MS),
  worldVersion: z.number().int().min(0),
  self: WorldViewSelfSchema.optional(),
  env: WorldViewEnvSchema.optional(),
  nearbyEntities: z.array(NearbyEntitySchema).max(32).optional(),
});
export type WorldView = z.infer<typeof WorldViewSchema>;

export const StateSummarySchema = z.object({
  playerId: z.string(),
  connection: z.enum(["connecting", "connected", "disconnected", "kicked"]),
  connectionRecovery: z
    .object({
      offlineSince: z.number().min(0).max(MAX_TIMESTAMP_MS),
      attempt: z.number().int().min(1),
      nextRetryAt: z.number().min(0).max(MAX_TIMESTAMP_MS),
      lastError: z.string().max(512).optional(),
    })
    .optional(),
  health: z.number().optional(),
  food: z.number().optional(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  dimension: z.string().optional(),
  currentGoal: z.string().optional(),
  currentSkill: z.string().optional(),
  worldView: WorldViewSchema.optional(),
});
export type StateSummary = z.infer<typeof StateSummarySchema>;

export const TraceItemSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  ts: z.number(),
  /** 摘要（UI 列表默认展示）。 */
  summary: z.record(z.string(), z.unknown()),
  /** 完整可观察详情（脱敏后）；UI 折叠展示。 */
  detail: z.record(z.string(), z.unknown()).optional(),
  correlationId: z.string().optional(),
});
export type TraceItem = z.infer<typeof TraceItemSchema>;

export const CostDeltaSchema = z.object({
  agent: z.string(),
  adapter: z.string(),
  endpointId: z.string(),
  model: z.string(),
  inTok: z.number(),
  cachedTok: z.number().optional(),
  outTok: z.number(),
  usd: z.number().optional(),
  ts: z.number(),
});
export type CostDelta = z.infer<typeof CostDeltaSchema>;

export const LogEntrySchema = z.object({
  ts: z.number(),
  level: z.enum(["error", "warn", "info", "debug"]),
  module: z.string(),
  event: z.string(),
  playerId: z.string().optional(),
  correlationId: z.string().optional(),
  ctx: z.record(z.string(), z.unknown()).optional(),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

export const MilestoneSchema = z.object({
  type: z.string(),
  ts: z.number(),
  detail: z.record(z.string(), z.unknown()).optional(),
});

/** 玩家累计统计（Runtime 持久化并周期上报；docs/11 观测面扩展）。 */
export const PlayerStatsSchema = z.object({
  /** 统计起算时间戳。 */
  since: z.number(),
  deaths: z.number().int().min(0),
  lastDeath: z
    .object({
      ts: z.number(),
      message: z.string().optional(),
      position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
    })
    .optional(),
  /** 游戏内成就/进度（从服务器广播解析；id=标题文本）。 */
  advancements: z.array(
    z.object({ id: z.string(), title: z.string(), achievedAt: z.number() }),
  ),
  decisions: z.number().int().min(0),
  skillsSucceeded: z.number().int().min(0),
  skillsFailed: z.number().int().min(0),
  /** 已连接世界累计毫秒。 */
  playTimeMs: z.number().min(0),
  /** 累计移动距离（格；忽略传送级跳变）。 */
  distanceTraveled: z.number().min(0),
  /** 累计获得物品（canonical id → 数量；上限 top 50 防膨胀）。 */
  itemsGained: z.record(z.string(), z.number()),
});
export type PlayerStats = z.infer<typeof PlayerStatsSchema>;

export const TelemetrySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("heartbeat"), health: HealthStatusSchema }),
  z.object({ op: z.literal("state"), snapshot: StateSummarySchema }),
  z.object({ op: z.literal("trace"), item: TraceItemSchema }),
  z.object({ op: z.literal("event"), milestone: MilestoneSchema }),
  z.object({ op: z.literal("cost"), usage: CostDeltaSchema }),
  z.object({ op: z.literal("log"), entry: LogEntrySchema }),
  z.object({ op: z.literal("stats"), stats: PlayerStatsSchema }),
]);
export type Telemetry = z.infer<typeof TelemetrySchema>;

// ── ack / error ───────────────────────────────────────
export const AckSchema = z.object({ forId: z.string() });
export const ErrorPayloadSchema = z.object({
  forId: z.string().optional(),
  code: z.string(),
  message: z.string(),
});

// ── 模型代理（Runtime→控制面集中 Gateway，docs/08 · 8.3.1）──────
// Runtime 不持有 API Key；chatStructured 的 zod 校验在 Runtime 侧完成
// （zod schema 不可序列化），IPC 只传 JSON Schema 与归一化请求。
export const ModelProxyRequestSchema = z.object({
  op: z.literal("model.chat"),
  routeKey: z.string(),
  playerId: z.string(),
  /** 归一化 ChatRequest（JSON 可序列化；含可选 responseSchema/toolChoice）。 */
  chatReq: z.record(z.string(), z.unknown()),
});
export type ModelProxyRequest = z.infer<typeof ModelProxyRequestSchema>;

export const ModelProxyCancelSchema = z.object({
  op: z.literal("model.chat.cancel"),
  /** 要取消的 model.chat 请求 envelope id。 */
  forId: z.string(),
});
export type ModelProxyCancel = z.infer<typeof ModelProxyCancelSchema>;

export const ModelProxyResponseSchema = z.object({
  op: z.literal("model.chat.result"),
  /** 对应请求 envelope 的 id。 */
  forId: z.string(),
  ok: z.boolean(),
  /** ok=true：ChatOutcome；ok=false：ModelError（均 JSON 序列化）。 */
  outcome: z.record(z.string(), z.unknown()).optional(),
  error: z.record(z.string(), z.unknown()).optional(),
});
export type ModelProxyResponse = z.infer<typeof ModelProxyResponseSchema>;

// ── runtime-host 管理命令（控制面→host）与状态事件（host→控制面）──
export const HostCommandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("host.spawn"),
    playerId: z.string(),
    /** 该玩家数据目录（host 传给子进程 VOXMIND_PLAYER_DIR）。 */
    playerDir: z.string(),
    /** 合并后的玩家配置（AppConfig 形状的覆盖层）。 */
    config: z.record(z.string(), z.unknown()),
  }),
  z.object({ op: z.literal("host.stop"), playerId: z.string() }),
  z.object({ op: z.literal("host.restart"), playerId: z.string() }),
]);
export type HostCommand = z.infer<typeof HostCommandSchema>;

export const HostEventSchema = z.object({
  op: z.literal("host.player-status"),
  playerId: z.string(),
  status: z.enum(["starting", "running", "stopped", "crashed", "restarting", "quarantined"]),
  detail: z.string().optional(),
});
export type HostEvent = z.infer<typeof HostEventSchema>;

// ── 路由包装（控制面 ↔ host ↔ player 子进程的寻址）────────────
/** 控制面→host：把 inner envelope 转投给某玩家子进程。 */
export const RelayToPlayerSchema = z.object({
  op: z.literal("relay"),
  playerId: z.string(),
  inner: z.record(z.string(), z.unknown()),
});
export type RelayToPlayer = z.infer<typeof RelayToPlayerSchema>;

/** host→控制面：来自某玩家子进程的 inner envelope。 */
export const FromPlayerSchema = z.object({
  op: z.literal("from-player"),
  playerId: z.string(),
  inner: z.record(z.string(), z.unknown()),
});
export type FromPlayer = z.infer<typeof FromPlayerSchema>;

// ── 解析辅助 ──────────────────────────────────────────
function parseWith<S extends z.ZodType>(schema: S, payload: unknown, what: string): Result<z.infer<S>> {
  const r = schema.safeParse(payload);
  if (!r.success) {
    return err(
      domainError(`protocol.bad-${what}`, r.error.message, { meta: { issues: r.error.issues } }),
    );
  }
  return ok(r.data);
}

export const parseControlCommand = (p: unknown): Result<ControlCommand> =>
  parseWith(ControlCommandSchema, p, "command");
export const parseTelemetry = (p: unknown): Result<Telemetry> =>
  parseWith(TelemetrySchema, p, "telemetry");
export const parseHandshake = (p: unknown): Result<Handshake> =>
  parseWith(HandshakeSchema, p, "handshake");
export const parseModelProxyRequest = (p: unknown): Result<ModelProxyRequest> =>
  parseWith(ModelProxyRequestSchema, p, "model-proxy-request");
export const parseModelProxyCancel = (p: unknown): Result<ModelProxyCancel> =>
  parseWith(ModelProxyCancelSchema, p, "model-proxy-cancel");
export const parseModelProxyResponse = (p: unknown): Result<ModelProxyResponse> =>
  parseWith(ModelProxyResponseSchema, p, "model-proxy-response");
export const parseHostCommand = (p: unknown): Result<HostCommand> =>
  parseWith(HostCommandSchema, p, "host-command");
export const parseHostEvent = (p: unknown): Result<HostEvent> =>
  parseWith(HostEventSchema, p, "host-event");
export const parseRelayToPlayer = (p: unknown): Result<RelayToPlayer> =>
  parseWith(RelayToPlayerSchema, p, "relay");
export const parseFromPlayer = (p: unknown): Result<FromPlayer> =>
  parseWith(FromPlayerSchema, p, "from-player");
