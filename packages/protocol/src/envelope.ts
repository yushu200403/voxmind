/**
 * 统一消息信封 + 构造/解析。
 * @doc docs/11-web-ui-api.md#115-通信协议protocol-包必须
 */
import { z } from "zod";
import type { Clock, IdGenerator, Result } from "@voxmind/core";
import { domainError, err, ok } from "@voxmind/core";

export const PROTOCOL_VERSION = 1;

export const EnvelopeKindSchema = z.enum([
  "handshake",
  "command",
  "telemetry",
  "event",
  "ack",
  "error",
  /** 需要应答的请求（如 Runtime→控制面的模型代理调用）。 */
  "request",
  /** 对 request 的应答（payload 内 forId 关联请求 envelope id）。 */
  "response",
]);
export type EnvelopeKind = z.infer<typeof EnvelopeKindSchema>;

export const EnvelopeSchema = z.object({
  v: z.number().int().min(1),
  id: z.string().min(1),
  ts: z.number(),
  kind: EnvelopeKindSchema,
  correlationId: z.string().optional(),
  payload: z.unknown(),
});
export type Envelope<T = unknown> = Omit<z.infer<typeof EnvelopeSchema>, "payload"> & {
  payload: T;
};

export function makeEnvelope<T>(
  kind: EnvelopeKind,
  payload: T,
  deps: { clock: Clock; idGen: IdGenerator; correlationId?: string; v?: number },
): Envelope<T> {
  return {
    v: deps.v ?? PROTOCOL_VERSION,
    id: deps.idGen(),
    ts: deps.clock.now(),
    kind,
    ...(deps.correlationId !== undefined ? { correlationId: deps.correlationId } : {}),
    payload,
  };
}

/** 解析并校验信封（不校验 payload 细节——按 kind 再用对应 schema 解析）。 */
export function parseEnvelope(raw: unknown): Result<Envelope> {
  const input = typeof raw === "string" ? safeJsonParse(raw) : raw;
  if (input === undefined) {
    return err(domainError("protocol.bad-json", "message is not valid JSON"));
  }
  const r = EnvelopeSchema.safeParse(input);
  if (!r.success) {
    return err(
      domainError("protocol.bad-envelope", r.error.message, { meta: { issues: r.error.issues } }),
    );
  }
  return ok(r.data as Envelope);
}

/** 版本兼容判定：主版本必须一致（首版规则：v 完全相等）。 */
export function isCompatibleVersion(v: number): boolean {
  return v === PROTOCOL_VERSION;
}

function safeJsonParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
