/**
 * 占位实现文件：Wave A 在此实现 createTelemetry / createRedactor。
 * 契约见 ./contracts.ts；不得改动契约签名。
 */
import type { ILogger } from "@voxmind/core";
import type { CreateTelemetryOptions, ITelemetry, Redactor } from "./contracts";

export function createTelemetry(_opts: CreateTelemetryOptions): ITelemetry {
  throw new Error("not implemented: Wave A telemetry");
}

export function createRedactor(_extraKeys?: string[]): Redactor {
  throw new Error("not implemented: Wave A telemetry");
}

export type { ILogger };
