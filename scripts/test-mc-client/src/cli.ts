/**
 * CLI 参数解析：--probe F-01|...|F-10|all（默认 all）；--full 开启完整轮次。
 * 纯函数便于测试；错误经 Result 返回（脚本入口打印后退出码 2）。
 */
import type { Result } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import { PROBE_IDS, type ProbeId } from "./probe";

export interface CliOptions {
  probe: ProbeId | "all";
  full: boolean;
}

export function parseCliArgs(argv: string[]): Result<CliOptions, string> {
  let probe: ProbeId | "all" = "all";
  let full = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--full") {
      full = true;
      continue;
    }
    if (arg === "--probe" || arg.startsWith("--probe=")) {
      const value = arg === "--probe" ? argv[++i] : arg.slice("--probe=".length);
      if (value === undefined || value === "") {
        return err("--probe 需要一个值：F-01..F-10 或 all");
      }
      if (value === "all") {
        probe = "all";
        continue;
      }
      const normalized = value.toUpperCase();
      const match = (PROBE_IDS as readonly string[]).find((id) => id === normalized);
      if (match === undefined) {
        return err(`未知探针 id：${value}（可选：${PROBE_IDS.join("|")}|all）`);
      }
      probe = match as ProbeId;
      continue;
    }
    return err(`未知参数：${arg}（用法：--probe F-01|...|F-10|all [--full]）`);
  }
  return ok({ probe, full });
}
