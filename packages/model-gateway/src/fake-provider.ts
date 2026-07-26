/**
 * 占位实现文件：Wave B 在此实现可编排假 Provider（8.11 契约测试核心）。
 * 能编排：文本回复、工具调用、结构化输出、429（带 retryAfter）、5xx、超时（挂起 n ms）、
 * 非法 JSON、部分失败后成功等序列。
 */
import type { IModelProvider } from "./contracts";

export interface FakeProviderScript {
  /** 依次消费的响应脚本；耗尽后循环最后一项。 */
  steps: Array<
    | { kind: "text"; text: string; inTok?: number; outTok?: number }
    | { kind: "toolCall"; name: string; args: unknown }
    | { kind: "structured"; value: unknown }
    | { kind: "invalid-json"; raw: string }
    | { kind: "rate-limited"; retryAfterMs?: number }
    | { kind: "server-error"; status: number }
    | { kind: "hang"; ms: number }
    | { kind: "network-error" }
  >;
}

export function createFakeProvider(_id: string, _script: FakeProviderScript): IModelProvider {
  throw new Error("not implemented: Wave B model-gateway");
}
