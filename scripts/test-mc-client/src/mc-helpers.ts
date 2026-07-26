/**
 * 连服探针公共辅助：从 TestEnv 构造 McServerConfig、带超时的连接/断开包装。
 * 探针内自动重连一律关闭（循环与断连语义由探针自己掌控）。
 */
import { createMineflayerAdapter, type McAdapter, type McServerConfig } from "@voxmind/mc-adapter";
import { realSleeper, withTimeout } from "@voxmind/core";
import type { TestEnv } from "./probe";

export const CONNECT_TIMEOUT_MS = 30_000;

export function buildServerConfig(env: TestEnv, auth: "offline" | "microsoft" = "offline"): McServerConfig {
  if (env.host === undefined) {
    // requiresServer 守卫后不应到达；到达即编程错误，如实抛出成 FAIL。
    throw new Error("buildServerConfig called without TEST_MC_HOST");
  }
  return {
    host: env.host,
    port: env.port,
    username: env.username,
    auth,
    version: "1.21.1",
  };
}

export function createProbeAdapter(): McAdapter {
  return createMineflayerAdapter({ reconnect: { enabled: false } });
}

/** 连接（带超时）；失败抛 Error（由探针运行器归一化成 FAIL）。 */
export async function connectOrThrow(
  adapter: McAdapter,
  cfg: McServerConfig,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<void> {
  const r = await withTimeout(adapter.lifecycle.connect(cfg), timeoutMs, "mc-connect");
  if (!r.ok) {
    throw new Error(`连接失败：${r.error.code}: ${r.error.message}`);
  }
}

/** 连接 → 执行 → 无论成败都断开。 */
export async function withConnectedAdapter<T>(
  env: TestEnv,
  fn: (adapter: McAdapter) => Promise<T>,
): Promise<T> {
  const adapter = createProbeAdapter();
  await connectOrThrow(adapter, buildServerConfig(env));
  try {
    return await fn(adapter);
  } finally {
    await adapter.lifecycle.disconnect();
    // 给底层 socket 一点关闭时间，避免下一个探针复用用户名时被服务器拒绝
    await realSleeper(500);
  }
}

export const sleep = realSleeper;
