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

export const StateSummarySchema = z.object({
  playerId: z.string(),
  connection: z.enum(["connecting", "connected", "disconnected", "kicked"]),
  health: z.number().optional(),
  food: z.number().optional(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  dimension: z.string().optional(),
  currentGoal: z.string().optional(),
  currentSkill: z.string().optional(),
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

export const TelemetrySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("heartbeat"), health: HealthStatusSchema }),
  z.object({ op: z.literal("state"), snapshot: StateSummarySchema }),
  z.object({ op: z.literal("trace"), item: TraceItemSchema }),
  z.object({ op: z.literal("event"), milestone: MilestoneSchema }),
  z.object({ op: z.literal("cost"), usage: CostDeltaSchema }),
  z.object({ op: z.literal("log"), entry: LogEntrySchema }),
]);
export type Telemetry = z.infer<typeof TelemetrySchema>;

// ── ack / error ───────────────────────────────────────
export const AckSchema = z.object({ forId: z.string() });
export const ErrorPayloadSchema = z.object({
  forId: z.string().optional(),
  code: z.string(),
  message: z.string(),
});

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
