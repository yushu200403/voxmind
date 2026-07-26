/**
 * F-03 聊天与命令：say 一条带 nonce 的探针消息并等待回显（10s 超时）；
 * TEST_MC_OP=1 时发 /time set day 并采集服务器反馈（serverMessage 事件原文）。
 *
 * 诚实记录：mc-adapter 契约把「自己发出的聊天」在 onMessage 中过滤（wireBot 里
 * username === bot.username 即丢弃），因此单客户端自听回显在契约层不可达；
 * 证据里如实记 echo=timeout + 该设计说明，回显完整核验需第二客户端或 OP 反馈。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import { randomInt } from "node:crypto";
import type { NormalizedMcEvent } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { sleep, withConnectedAdapter } from "../mc-helpers";

const ECHO_TIMEOUT_MS = 10_000;
const OP_FEEDBACK_WINDOW_MS = 5_000;

export const probeF03: ProbeDef = {
  id: "F-03",
  title: "聊天收发与服务器命令",
  requiresServer: true,
  run(ctx) {
    return withConnectedAdapter(ctx.env, async (adapter) => {
      const nonce = `vx${randomInt(1_000_000)}`;
      const probeText = `[voxmind-probe] chat ${nonce}`;

      // 先挂监听再发言：onMessage（他人聊天）+ onEvent（chat/serverMessage 全量）
      const heard: Array<{ via: string; username?: string; text: string }> = [];
      const unsubMsg = adapter.chat.onMessage((m) => {
        heard.push({ via: "onMessage", username: m.username, text: m.text });
      });
      const unsubEvt = adapter.world.onEvent((e: NormalizedMcEvent) => {
        if (e.kind === "chat") heard.push({ via: "event:chat", username: e.username, text: e.text });
        if (e.kind === "serverMessage") heard.push({ via: "event:serverMessage", text: e.text });
      });

      try {
        const sayResult = await adapter.chat.say(probeText);
        if (!sayResult.ok) {
          return {
            status: "FAIL" as const,
            evidence: { say: `FAIL: ${sayResult.error.reason.kind}`, nonce },
          };
        }
        // 等待回显（最长 10s；每 250ms 轮询监听缓冲）
        let echo: { via: string; text: string } | undefined;
        const deadline = performance.now() + ECHO_TIMEOUT_MS;
        while (performance.now() < deadline && echo === undefined) {
          echo = heard.find((h) => h.text.includes(nonce));
          if (echo === undefined) await sleep(250);
        }

        // OP 命令子项
        let opTest: Record<string, unknown> = { status: "SKIP", reason: "TEST_MC_OP≠1" };
        if (ctx.env.op) {
          const feedbackStart = heard.length;
          const cmdResult = await adapter.chat.command("/time set day");
          await sleep(OP_FEEDBACK_WINDOW_MS);
          const rawFeedback = heard
            .slice(feedbackStart)
            .filter((h) => h.via === "event:serverMessage")
            .map((h) => h.text);
          opTest = {
            status: cmdResult.ok && rawFeedback.length > 0 ? "PASS" : "FAIL",
            command: "/time set day",
            sendOk: cmdResult.ok,
            rawFeedback,
          };
        }

        const connectionStable = adapter.lifecycle.status() === "connected";
        const opFailed = opTest["status"] === "FAIL";
        return {
          status: connectionStable && !opFailed ? ("PASS" as const) : ("FAIL" as const),
          evidence: {
            say: "ok",
            nonce,
            echo:
              echo !== undefined
                ? { received: true, via: echo.via, raw: echo.text }
                : {
                    received: false,
                    note:
                      "自听回显超时：mc-adapter 契约按设计过滤自己的聊天（wireBot username 过滤），" +
                      "单客户端无法自证回显；完整核验需第二客户端或 OP 命令反馈",
                  },
            opCommand: opTest,
            connectionStable,
            heardCount: heard.length,
          },
        };
      } finally {
        unsubMsg();
        unsubEvt();
      }
    });
  },
};
