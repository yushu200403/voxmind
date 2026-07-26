/**
 * 执行引擎测试（docs/05 · 5.3）：注册表 / 生命周期事件顺序 / args 校验 / preconditions /
 * 超时→onAbort→aborted(timeout) / abortCurrent / main 互斥 / reflex 抢占 / idempotencyKey 去重 /
 * journal 钩子 / correlationId 透传。全部 FakeAdapter + ManualClock，无真实网络。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ok } from "@voxmind/core";
import {
  createSkillRegistry,
  toRegistrable,
  type ISkill,
  type Precheck,
  type SkillContext,
  type SkillResult,
  type SkillTag,
} from "@voxmind/skills";
import { createRig, eventTypes } from "./helpers";

// ── 测试技能构造 ───────────────────────────────────────
interface TestSkillDef {
  name: string;
  tags?: SkillTag[];
  schema?: z.ZodType;
  pre?: (ctx: SkillContext) => Precheck;
  run: (args: Record<string, unknown>, ctx: SkillContext) => Promise<SkillResult<unknown>>;
  onAbort?: (ctx: SkillContext) => Promise<void>;
}

function testSkill(def: TestSkillDef): ISkill<never, unknown> {
  return toRegistrable<Record<string, unknown>, unknown>({
    name: def.name,
    description: `测试技能 ${def.name}`,
    argsSchema: (def.schema ?? z.object({})) as unknown as z.ZodType<Record<string, unknown>>,
    tags: def.tags ?? [],
    preconditions: (_a, ctx) => (def.pre !== undefined ? def.pre(ctx) : ok(undefined)),
    run: (a, ctx) => def.run(a, ctx),
    ...(def.onAbort !== undefined ? { onAbort: def.onAbort } : {}),
  });
}

/** 可外部落定的技能：run 挂起直到 resolve() 或 signal abort。 */
function deferredSkill(name: string, tags: SkillTag[] = []): {
  skill: ISkill<never, unknown>;
  resolve: (r: SkillResult<unknown>) => void;
  abortCalls: () => number;
} {
  let resolveRun: ((r: SkillResult<unknown>) => void) | null = null;
  let onAbortCalls = 0;
  const skill = testSkill({
    name,
    tags,
    run: (_a, ctx) =>
      new Promise<SkillResult<unknown>>((res) => {
        resolveRun = res;
        ctx.signal.addEventListener("abort", () => res({ status: "aborted", abortReason: "cancelled" }), {
          once: true,
        });
      }),
    onAbort: () => {
      onAbortCalls += 1;
      return Promise.resolve();
    },
  });
  return {
    skill,
    resolve: (r) => resolveRun?.(r),
    abortCalls: () => onAbortCalls,
  };
}

const quickSkill = (name: string): ISkill<never, unknown> =>
  testSkill({ name, run: () => Promise.resolve({ status: "success", value: name }) });

describe("createSkillRegistry", () => {
  it("注册/取用/list；重名注册抛错", () => {
    const registry = createSkillRegistry();
    registry.register(quickSkill("t.a"));
    expect(registry.get("t.a")?.name).toBe("t.a");
    expect(registry.get("t.none")).toBeNull();
    expect(() => registry.register(quickSkill("t.a"))).toThrow(/already registered/);
  });

  it("list() 用 z.toJSONSchema 输出参数 schema（实测 zod4 形状）", () => {
    const registry = createSkillRegistry();
    registry.register(
      testSkill({
        name: "t.schema",
        schema: z.object({ n: z.number().describe("数字参数") }),
        run: () => Promise.resolve({ status: "success", value: null }),
      }),
    );
    const [d] = registry.list();
    expect(d?.name).toBe("t.schema");
    expect(d?.description).toContain("测试技能");
    // zod 4.4.3 z.toJSONSchema 实测输出形状
    expect(d?.argsJsonSchema["type"]).toBe("object");
    const props = d?.argsJsonSchema["properties"] as Record<string, Record<string, unknown>>;
    expect(props["n"]?.["type"]).toBe("number");
    expect(props["n"]?.["description"]).toBe("数字参数");
    expect(d?.argsJsonSchema["required"]).toEqual(["n"]);
  });
});

describe("引擎生命周期", () => {
  it("成功流：started→completed 事件顺序 + journal + 完成后 current() 为 null", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(
      testSkill({
        name: "t.ok",
        run: () => Promise.resolve({ status: "success", value: 42, observations: "done" }),
      }),
    );
    const r = await rig.engine.invoke("t.ok", {});
    expect(r).toEqual({ status: "success", value: 42, observations: "done" });
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.completed"]);
    const completed = rig.skillEvents[1]?.payload as { observations?: string };
    expect(completed.observations).toBe("done");
    expect(rig.journal.map((j) => j.status)).toEqual(["started", "success"]);
    expect(rig.engine.current()).toBeNull();
  });

  it("current() 反映在途技能，含 invocationId 与 priority", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.long");
    rig.registry.register(d.skill);
    const p = rig.engine.invoke("t.long", {});
    const cur = rig.engine.current();
    expect(cur?.name).toBe("t.long");
    expect(cur?.priority).toBe("main");
    expect(cur?.invocationId).toMatch(/^id-/);
    d.resolve({ status: "success", value: null });
    await p;
    expect(rig.engine.current()).toBeNull();
  });

  it("未注册技能 → failed precondition，且不发任何事件", async () => {
    const rig = createRig({ builtin: false });
    const r = await rig.engine.invoke("t.ghost", {});
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason).toEqual({ kind: "precondition", missing: "skill:t.ghost" });
    }
    expect(rig.skillEvents).toHaveLength(0);
    expect(rig.journal).toHaveLength(0);
  });

  it("args 校验失败 → failed precondition invalid-args，不产生事件/journal", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(
      testSkill({
        name: "t.args",
        schema: z.object({ n: z.number() }),
        run: () => Promise.resolve({ status: "success", value: null }),
      }),
    );
    const r = await rig.engine.invoke("t.args", { n: "not-a-number" });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason.kind).toBe("precondition");
      if (r.reason.kind === "precondition") expect(r.reason.missing).toMatch(/^invalid-args:/);
    }
    expect(rig.skillEvents).toHaveLength(0);
    expect(rig.journal).toHaveLength(0);
  });

  it("preconditions 失败 → failed 且 run 不执行（无任何动作）", async () => {
    const rig = createRig({ builtin: false });
    let ran = false;
    rig.registry.register(
      testSkill({
        name: "t.pre",
        pre: () => ({ ok: false, error: { kind: "precondition", missing: "test-missing" } }),
        run: () => {
          ran = true;
          return Promise.resolve({ status: "success", value: null });
        },
      }),
    );
    const r = await rig.engine.invoke("t.pre", {});
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason).toEqual({ kind: "precondition", missing: "test-missing" });
      expect(r.recoverable).toBe(true);
    }
    expect(ran).toBe(false);
    expect(rig.handle.ctl.actionLog()).toHaveLength(0);
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.failed"]);
    expect(rig.journal.map((j) => j.status)).toEqual(["started", "failed"]);
    expect(JSON.parse(rig.journal[1]?.reasonJson ?? "{}")).toEqual({ kind: "precondition", missing: "test-missing" });
  });

  it("run 抛异常 → failed adapter-error（不吞错、结构化上报）", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(
      testSkill({
        name: "t.throw",
        run: () => Promise.reject(new Error("boom")),
      }),
    );
    const r = await rig.engine.invoke("t.throw", {});
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason).toEqual({ kind: "adapter-error", detail: "boom" });
      expect(r.recoverable).toBe(false);
    }
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.failed"]);
  });

  it("reportProgress → skill.progress 事件（note/percent 透传）", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(
      testSkill({
        name: "t.progress",
        run: (_a, ctx) => {
          ctx.reportProgress({ note: "halfway", percent: 50 });
          return Promise.resolve({ status: "success", value: null });
        },
      }),
    );
    await rig.engine.invoke("t.progress", {});
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.progress", "skill.completed"]);
    expect(rig.skillEvents[1]?.payload).toMatchObject({ skill: "t.progress", note: "halfway", percent: 50 });
  });

  it("correlationId 透传所有事件与 journal", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(quickSkill("t.corr"));
    await rig.engine.invoke("t.corr", {}, { correlationId: "corr-1" });
    expect(rig.skillEvents.length).toBeGreaterThan(0);
    for (const e of rig.skillEvents) expect(e.correlationId).toBe("corr-1");
    for (const j of rig.journal) expect(j.corrId).toBe("corr-1");
  });

  it("registerLandmark 经 ctxBase 透传", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(
      testSkill({
        name: "t.landmark",
        run: (_a, ctx) => {
          ctx.registerLandmark({ kind: "home", position: { x: 1, y: 64, z: 1 }, dimension: "overworld", observedAt: 0 });
          return Promise.resolve({ status: "success", value: null });
        },
      }),
    );
    await rig.engine.invoke("t.landmark", {});
    expect(rig.registeredLandmarks).toHaveLength(1);
    expect(rig.registeredLandmarks[0]?.kind).toBe("home");
    expect(rig.perception.landmarks.get("home")?.position).toEqual({ x: 1, y: 64, z: 1 });
  });
});

describe("超时与中断", () => {
  it("超时 → abort signal → onAbort → aborted(timeout)", async () => {
    const rig = createRig({ builtin: false });
    let sawAbortSignal = false;
    let onAbortCalls = 0;
    rig.registry.register(
      testSkill({
        name: "t.hang",
        run: (_a, ctx) =>
          new Promise<SkillResult<unknown>>(() => {
            ctx.signal.addEventListener("abort", () => {
              sawAbortSignal = true;
            });
          }),
        onAbort: () => {
          onAbortCalls += 1;
          return Promise.resolve();
        },
      }),
    );
    const r = await rig.engine.invoke("t.hang", {}, { timeoutMs: 20 });
    expect(r).toEqual({ status: "aborted", abortReason: "timeout" });
    expect(sawAbortSignal).toBe(true);
    expect(onAbortCalls).toBe(1);
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.aborted"]);
    expect(rig.skillEvents[1]?.payload).toMatchObject({ skill: "t.hang", abortReason: "timeout" });
    expect(rig.journal.map((j) => j.status)).toEqual(["started", "aborted"]);
    expect(rig.engine.current()).toBeNull();
  });

  it("abortCurrent('preempted')：等 run 落定 + onAbort 清理，结果强制 aborted(preempted)", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.abortable");
    rig.registry.register(d.skill);
    const p = rig.engine.invoke("t.abortable", {});
    expect(rig.engine.current()?.name).toBe("t.abortable");
    await rig.engine.abortCurrent("preempted");
    expect(rig.engine.current()).toBeNull(); // abortCurrent 返回时清理已完成
    expect(d.abortCalls()).toBe(1);
    const r = await p;
    expect(r).toEqual({ status: "aborted", abortReason: "preempted" });
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.aborted"]);
  });

  it("abortCurrent('cancelled')：技能自报 cancelled 与强制原因一致", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.cancel");
    rig.registry.register(d.skill);
    const p = rig.engine.invoke("t.cancel", {});
    await rig.engine.abortCurrent("cancelled");
    const r = await p;
    expect(r).toEqual({ status: "aborted", abortReason: "cancelled" });
  });

  it("无在途时 abortCurrent 是 no-op", async () => {
    const rig = createRig({ builtin: false });
    await expect(rig.engine.abortCurrent("cancelled")).resolves.toBeUndefined();
    expect(rig.skillEvents).toHaveLength(0);
  });
});

describe("并发规则", () => {
  it("main 在跑时新 main invoke 直接拒绝 engine-busy（recoverable）", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.main1");
    rig.registry.register(d.skill);
    rig.registry.register(quickSkill("t.main2"));
    const p1 = rig.engine.invoke("t.main1", {});
    const r2 = await rig.engine.invoke("t.main2", {});
    expect(r2.status).toBe("failed");
    if (r2.status === "failed") {
      expect(r2.reason).toEqual({ kind: "precondition", missing: "engine-busy" });
      expect(r2.recoverable).toBe(true);
    }
    // 被拒的调用不影响在途技能
    d.resolve({ status: "success", value: "first" });
    const r1 = await p1;
    expect(r1.status).toBe("success");
  });

  it("reflex 抢占：先 abort 当前（等清理），再跑反射技能", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.mainwork");
    rig.registry.register(d.skill);
    rig.registry.register(
      testSkill({
        name: "t.reflex",
        tags: ["reflex"],
        run: () => Promise.resolve({ status: "success", value: "fled" }),
      }),
    );
    const p1 = rig.engine.invoke("t.mainwork", {});
    const r2 = await rig.engine.invoke("t.reflex", {}, { priority: "reflex" });
    expect(r2.status).toBe("success");
    const r1 = await p1;
    expect(r1).toEqual({ status: "aborted", abortReason: "preempted" });
    expect(d.abortCalls()).toBe(1);
    // 顺序：main started → main aborted →（清理完成后）reflex started → reflex completed
    expect(eventTypes(rig)).toEqual(["skill.started", "skill.aborted", "skill.started", "skill.completed"]);
    expect(rig.skillEvents[0]?.payload).toMatchObject({ skill: "t.mainwork" });
    expect(rig.skillEvents[1]?.payload).toMatchObject({ skill: "t.mainwork", abortReason: "preempted" });
    expect(rig.skillEvents[2]?.payload).toMatchObject({ skill: "t.reflex" });
  });
});

describe("idempotencyKey 去重", () => {
  it("在途同 key 重复提交 → failed precondition duplicate", async () => {
    const rig = createRig({ builtin: false });
    const d = deferredSkill("t.dedup");
    rig.registry.register(d.skill);
    const p1 = rig.engine.invoke("t.dedup", {}, { idempotencyKey: "k1" });
    const r2 = await rig.engine.invoke("t.dedup", {}, { idempotencyKey: "k1" });
    expect(r2.status).toBe("failed");
    if (r2.status === "failed" && r2.reason.kind === "precondition") {
      expect(r2.reason.missing).toBe("duplicate:k1");
    }
    d.resolve({ status: "success", value: null });
    await p1;
  });

  it("已完成 key 仍在最近 32 个窗口内 → 拒绝；不同 key 放行", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(quickSkill("t.dedup2"));
    const r1 = await rig.engine.invoke("t.dedup2", {}, { idempotencyKey: "done-1" });
    expect(r1.status).toBe("success");
    const r2 = await rig.engine.invoke("t.dedup2", {}, { idempotencyKey: "done-1" });
    expect(r2.status).toBe("failed");
    const r3 = await rig.engine.invoke("t.dedup2", {}, { idempotencyKey: "done-2" });
    expect(r3.status).toBe("success");
  });

  it("最近完成 key 窗口按 FIFO 淘汰，超过 32 个后最早的 key 可复用", async () => {
    const rig = createRig({ builtin: false });
    rig.registry.register(quickSkill("t.evict"));
    for (let i = 0; i < 33; i++) {
      const r = await rig.engine.invoke("t.evict", {}, { idempotencyKey: `e${i}` });
      expect(r.status).toBe("success");
    }
    // e0 已被挤出 32 窗口
    const again = await rig.engine.invoke("t.evict", {}, { idempotencyKey: "e0" });
    expect(again.status).toBe("success");
    // e32 仍在窗口内
    const dup = await rig.engine.invoke("t.evict", {}, { idempotencyKey: "e32" });
    expect(dup.status).toBe("failed");
  });
});
