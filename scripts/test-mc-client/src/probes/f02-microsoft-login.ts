/**
 * F-02 Microsoft 登录：默认 SKIP，仅 TEST_MS_AUTH=1 显式开启（设备码流程需要人工
 * 在浏览器完成验证，mineflayer 会在控制台打印验证链接）。凭据只经令牌缓存目录，
 * 证据不含任何令牌/账户信息。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withTimeout } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { buildServerConfig, createProbeAdapter } from "../mc-helpers";

const MS_AUTH_TIMEOUT_MS = 180_000; // 设备码人工验证窗口

export const probeF02: ProbeDef = {
  id: "F-02",
  title: "Microsoft 正版登录",
  requiresServer: true,
  async run(ctx) {
    if (!ctx.env.msAuth) {
      return {
        status: "SKIP",
        evidence: {
          reason:
            "需 TEST_MS_AUTH=1 显式开启（设备码流程需人工浏览器验证，且要求服务器 online-mode）",
        },
      };
    }
    const profilesFolder = mkdtempSync(path.join(tmpdir(), "voxmind-msauth-"));
    const cfg = { ...buildServerConfig(ctx.env, "microsoft"), profilesFolder };
    const adapter = createProbeAdapter();
    ctx.log("  F-02: 等待设备码验证（控制台会打印 microsoft.com/link 验证码，限时 180s）…");
    try {
      const r = await withTimeout(adapter.lifecycle.connect(cfg), MS_AUTH_TIMEOUT_MS, "ms-auth");
      if (!r.ok) {
        return {
          status: "FAIL",
          evidence: { error: `${r.error.code}: ${r.error.message}`, profilesFolderUsed: true },
        };
      }
      const spawned = adapter.world.view().self() !== null;
      return {
        status: spawned ? "PASS" : "FAIL",
        evidence: {
          spawned,
          tokenCacheDir: "临时目录（探针结束即弃；生产按玩家隔离 12.5）",
          credentialsLogged: false,
        },
      };
    } finally {
      await adapter.lifecycle.disconnect();
    }
  },
};
