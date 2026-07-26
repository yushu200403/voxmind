/**
 * 真实 fork 探针：验证 src/spawn.ts 的生产 fork 路径
 * （execPath=当前 Node + execArgv ['--import','tsx'] 直跑 TS + IPC 双向通信 + 优雅退出）。
 * 子进程用 test/fixtures/probe-child.ts（最小 player-runtime 仿真：握手 → 收 lifecycle stop → exit 0）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createIdGenerator, systemClock, systemRng } from "@voxmind/core";
import type { Envelope } from "@voxmind/protocol";
import { makeEnvelope, parseEnvelope, parseHandshake } from "@voxmind/protocol";
import { createRealSpawnPlayer } from "../src/spawn";

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "probe-child.ts",
);

describe("real fork probe (tsx child + IPC)", () => {
  it(
    "fork TS 子进程 → 收 handshake → 发 lifecycle stop → 子进程 exit 0",
    { timeout: 60_000 },
    async () => {
      const spawnPlayer = createRealSpawnPlayer({ entryPath: FIXTURE });
      const handle = spawnPlayer("probe-1", "data/players/probe-1", "{}");
      expect(handle.pid).toBeTypeOf("number");

      const exit = new Promise<number | null>((resolve) => {
        handle.onExit(resolve);
      });
      const firstMessage = new Promise<Envelope>((resolve, reject) => {
        handle.onMessage((raw) => {
          const parsed = parseEnvelope(raw);
          if (parsed.ok) resolve(parsed.value);
          else reject(new Error(`invalid envelope from probe child: ${parsed.error.message}`));
        });
      });

      try {
        const env = await firstMessage;
        expect(env.kind).toBe("handshake");
        const hs = parseHandshake(env.payload);
        expect(hs.ok).toBe(true);
        if (hs.ok) {
          expect(hs.value.role).toBe("player-runtime");
          expect(hs.value.playerId).toBe("probe-1"); // VOXMIND_PLAYER_ID 环境变量透传成功
        }

        handle.send(
          makeEnvelope(
            "command",
            { op: "lifecycle" as const, action: "stop" as const },
            { clock: systemClock, idGen: createIdGenerator(systemClock, systemRng(), "probe-") },
          ),
        );
        expect(await exit).toBe(0);
      } finally {
        handle.kill(); // 兜底：失败路径不留孤儿进程
      }
    },
  );
});
