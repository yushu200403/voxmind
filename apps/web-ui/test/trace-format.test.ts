import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { TraceItem } from "../src/api";
import { formatTraceAction, formatTraceTrigger } from "../src/trace-format";

const templates: Record<string, string> = {
  "detail.trace.triggerType.unknown": "未知触发",
  "detail.trace.trigger.event": "游戏事件：{{event}}",
  "detail.trace.trigger.skillFinished": "技能执行结束：{{skill}}（{{result}}）",
  "detail.trace.trigger.skillFinishedDetail": "技能执行结束：{{skill}}（{{result}}）· {{detail}}",
  "detail.trace.result.success": "成功",
  "detail.trace.result.failed": "失败",
  "detail.trace.action.skill": "执行技能：{{name}}",
  "detail.trace.action.skillArgs": "执行技能：{{name}} · {{args}}",
  "detail.trace.action.waitTimed": "等待：{{reason}}（最长 {{seconds}} 秒）",
  "detail.trace.action.none": "无后续动作",
  "detail.trace.argSeparator": "，",
  "detail.skillName.gatherWood": "采集木材",
  "detail.skillName.navGoto": "前往目标",
  "detail.skillName.surviveStabilize": "稳定危急状态",
  "detail.actionArg.target": "目标",
  "detail.actionArg.count": "数量",
  "detail.eventName.controlCommand": "控制指令",
};

const t = ((key: string, values?: Record<string, unknown>) => {
  let text = templates[key] ?? key;
  for (const [name, value] of Object.entries(values ?? {})) {
    text = text.replaceAll(`{{${name}}}`, String(value));
  }
  return text;
}) as TFunction;

function trace(summary: Record<string, unknown>): TraceItem {
  return { id: "trace-1", seq: 1, ts: 1, summary };
}

describe("决策追踪前端文案", () => {
  it("展示技能结束触发的技能名与执行结果", () => {
    const item = trace({
      trigger: "skill-finished",
      triggerDetail: {
        kind: "skill-finished",
        skill: "gather.wood",
        ok: true,
      },
    });

    expect(formatTraceTrigger(item, t)).toBe("技能执行结束：采集木材（成功）");
  });

  it("汉化常见事件、技能名和固定动作参数", () => {
    const item = trace({
      trigger: "event",
      triggerDetail: { kind: "event", eventType: "control.command" },
      nextAction: "skill",
      nextActionDetail: {
        kind: "skill",
        skill: {
          name: "nav.goto",
          args: { target: { x: 12, y: 64, z: -8 }, count: 2 },
        },
      },
    });

    expect(formatTraceTrigger(item, t)).toBe("游戏事件：控制指令");
    expect(formatTraceAction(item, t)).toBe(
      "执行技能：前往目标 · 目标=12, 64, -8，数量=2",
    );
  });

  it("将等待动作展示为原因和最长等待时间", () => {
    const item = trace({
      nextAction: "wait",
      nextActionDetail: {
        kind: "wait",
        wait: { reason: "等待掉落物生成", timeoutSec: 12 },
      },
    });

    expect(formatTraceAction(item, t)).toBe("等待：等待掉落物生成（最长 12 秒）");
  });

  it("危急生命反射显示为中文技能名", () => {
    const item = trace({
      nextAction: "skill",
      nextActionDetail: {
        kind: "skill",
        skill: { name: "survive.stabilize", args: {} },
      },
    });

    expect(formatTraceAction(item, t)).toBe("执行技能：稳定危急状态");
  });

  it("历史摘要缺少触发信息时显示明确状态而不是横杠", () => {
    const item = trace({ nextAction: "none" });

    expect(formatTraceTrigger(item, t)).toBe("未知触发");
    expect(formatTraceAction(item, t)).toBe("无后续动作");
  });

  it("异常参数值无法序列化时使用省略标记而不抛错", () => {
    const item = trace({
      nextAction: "skill",
      nextActionDetail: {
        kind: "skill",
        skill: { name: "nav.goto", args: { target: undefined } },
      },
    });

    expect(formatTraceAction(item, t)).toBe("执行技能：前往目标 · 目标=…");
  });
});
