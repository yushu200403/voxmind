/**
 * @voxmind/memory 测试：estimateTokens / LongTermMemory（recall/ingest/writeFact/maintain）
 * / WorkingMemory 装配裁剪。全部走 InMemory 仓储 + ManualClock + collectingLogger，
 * 模型路由用结构化 stub（不碰网络）；错误吞噬用 persistence 的 FaultInjector 实证。
 */
import { describe, expect, it } from "vitest";
import {
  ManualClock,
  collectingLogger,
  err,
  ok,
  type LogContext,
  type LogLevel,
} from "@voxmind/core";
import type { ChatOutcome, ChatRequest, IModelRouter, ModelError } from "@voxmind/model-gateway";
import { createInMemoryPlayerStores, type FaultInjector, type MemoryRepo } from "@voxmind/persistence";
import {
  createLongTermMemory,
  createWorkingMemory,
  estimateTokens,
  type AssembleInput,
  type ILongTermMemory,
} from "@voxmind/memory";

// ── 测试工具 ──────────────────────────────────────────

type Sink = Array<{ level: LogLevel; event: string; ctx?: LogContext }>;

class ScriptedFaults implements FaultInjector {
  readonly failOps = new Set<string>();
  beforeWrite(op: string): void {
    if (this.failOps.has(op)) throw new Error(`injected write failure: ${op}`);
  }
}

/** 第 n 次 memories.archive 调用时注入失败（验证 maintain 部分归档计数）。 */
class NthArchiveFault implements FaultInjector {
  private calls = 0;
  constructor(private readonly failOnNth: number) {}
  beforeWrite(op: string): void {
    if (op === "memories.archive" && ++this.calls === this.failOnNth) {
      throw new Error("injected archive failure");
    }
  }
}

type StubBehavior =
  | { mode: "ok"; payload: unknown }
  | { mode: "err"; error: ModelError }
  | { mode: "throw" };

/** IModelRouter 结构化 stub：chatStructured 用调用方 schema 校验固定载荷；其余方法占位。 */
function stubRouter(
  behavior: StubBehavior,
  calls: Array<{ key: string; req: ChatRequest }> = [],
): IModelRouter {
  const outcome: ChatOutcome = {
    response: { text: "", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } },
    used: { adapter: "openai-chat-completions", endpointId: "stub", model: "stub-model" },
  };
  return {
    resolve: () => null,
    chat: async () => err<ModelError>({ kind: "provider-unavailable" }),
    updateRoutes: () => {},
    async chatStructured(key, req, schema) {
      calls.push({ key, req });
      if (behavior.mode === "throw") throw new Error("stub router boom");
      if (behavior.mode === "err") return err(behavior.error);
      return ok({ value: schema.parse(behavior.payload), outcome });
    },
  };
}

function setupLtm(opts?: {
  router?: IModelRouter;
  maxRows?: number;
  faults?: FaultInjector;
  wrapRepo?: (repo: MemoryRepo) => MemoryRepo;
}): {
  ltm: ILongTermMemory;
  repo: MemoryRepo;
  clock: ManualClock;
  sink: Sink;
} {
  const stores = createInMemoryPlayerStores(opts?.faults !== undefined ? { faults: opts.faults } : {});
  const repo = opts?.wrapRepo !== undefined ? opts.wrapRepo(stores.memories) : stores.memories;
  const clock = new ManualClock(1_000_000);
  const sink: Sink = [];
  let n = 0;
  const ltm = createLongTermMemory({
    repo,
    clock,
    idGen: () => `id-${++n}`,
    logger: collectingLogger(sink),
    playerId: "p1",
    ...(opts?.router !== undefined ? { router: opts.router } : {}),
    ...(opts?.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
  });
  return { ltm, repo: stores.memories, clock, sink };
}

const hasLog = (sink: Sink, level: LogLevel, event: string): boolean =>
  sink.some((e) => e.level === level && e.event === event);

// ── 1. estimateTokens ────────────────────────────────

describe("estimateTokens", () => {
  it("纯英文 ≈ len/4（向上取整）", () => {
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("a".repeat(40))).toBe(10);
    expect(estimateTokens("abc")).toBe(1); // ceil(0.75)
  });

  it("纯中文 ≈ len/1.6", () => {
    expect(estimateTokens("一二三四五六七八")).toBe(5); // 8/1.6
    expect(estimateTokens("挖矿")).toBe(2); // ceil(1.25)
  });

  it("中英混合按字符类分别计", () => {
    // 4 ascii/4 + 2 cjk/1.6 = 1 + 1.25 → ceil = 3
    expect(estimateTokens("abcd一二")).toBe(3);
  });

  it("空串为 0", () => {
    expect(estimateTokens("")).toBe(0);
  });
});

// ── 2. writeFact → recall 往返 ───────────────────────

describe("LongTermMemory: writeFact → recall 往返", () => {
  it("内容/坐标/默认元数据往返，ManualClock 推进后 ageNote 正确", async () => {
    const { ltm, clock } = setupLtm();
    await ltm.writeFact({
      content: "主营地在 [124, 63, -88]",
      position: { x: 124, y: 63, z: -88 },
      source: "observed",
    });
    clock.advance(5 * 60_000);
    const hits = await ltm.recall({ text: "主营地" });
    expect(hits).toHaveLength(1);
    const h = hits[0];
    expect(h?.content).toBe("主营地在 [124, 63, -88]");
    expect(h?.position).toEqual({ x: 124, y: 63, z: -88 });
    expect(h?.type).toBe("semantic"); // 缺省 type
    expect(h?.importance).toBe(0.5); // 缺省 importance
    expect(h?.confidence).toBe(0.9); // 缺省 confidence
    expect(h?.source).toBe("observed");
    expect(h?.createdAt).toBe(1_000_000);
    expect(h?.ageNote).toBe("5分钟前");
  });

  it("ageNote 覆盖秒/小时/天档位", async () => {
    const { ltm, clock } = setupLtm();
    await ltm.writeFact({ content: "教训甲", source: "inferred" });
    clock.advance(30_000);
    expect((await ltm.recall({ text: "教训甲" }))[0]?.ageNote).toBe("30秒前");
    clock.set(1_000_000 + 2 * 3_600_000);
    expect((await ltm.recall({ text: "教训甲" }))[0]?.ageNote).toBe("2小时前");
    clock.set(1_000_000 + 3 * 86_400_000);
    expect((await ltm.recall({ text: "教训甲" }))[0]?.ageNote).toBe("3天前");
  });

  it("recall 后 touch 生效：lastUsedAt 更新为召回时刻", async () => {
    const { ltm, repo, clock } = setupLtm();
    await ltm.writeFact({ content: "村庄在东边", source: "observed" });
    clock.advance(60_000);
    const hits = await ltm.recall({ text: "村庄" });
    const id = hits[0]?.id;
    expect(id).toBeDefined();
    const row = await repo.byId(id ?? "");
    expect(row?.createdAt).toBe(1_000_000);
    expect(row?.lastUsedAt).toBe(1_060_000);
  });
});

// ── 3. ingest 规则成文路径（death 等确定性素材）───────

describe("LongTermMemory: ingest 规则路径", () => {
  const death = {
    text: "被苦力怕炸死，损失铁镐",
    kind: "death" as const,
    ts: 1_000_000,
    position: { x: 10, y: 64, z: -20 },
    dimension: "overworld",
  };

  it("death 素材规则成文：含死亡标签/坐标/维度，source=observed", async () => {
    const { ltm, repo } = setupLtm();
    await ltm.ingest(death);
    const rows = await repo.search({ k: 10 });
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r?.content).toContain("死亡");
    expect(r?.content).toContain("[10, 64, -20]");
    expect(r?.content).toContain("维度 overworld");
    expect(r?.type).toBe("episodic");
    expect(r?.source).toBe("observed");
    expect(r?.importance).toBe(0.9);
    expect(r?.x).toBe(10);
    expect(r?.y).toBe(64);
    expect(r?.z).toBe(-20);
    expect(r?.dimension).toBe("overworld");
  });

  it("重复 ingest 同素材被查重跳过（不需要 router）", async () => {
    const { ltm, repo } = setupLtm();
    await ltm.ingest(death);
    await ltm.ingest(death);
    expect(await repo.count()).toBe(1);
  });

  it("milestone 素材同走规则路径", async () => {
    const { ltm, repo } = setupLtm();
    await ltm.ingest({ text: "首次合成钻石镐", kind: "milestone", ts: 1 });
    const rows = await repo.search({ k: 10 });
    expect(rows[0]?.content).toContain("里程碑");
    expect(rows[0]?.importance).toBe(0.8);
  });
});

// ── 4. ingest 模型抽取路径（stub router）─────────────

const extractPayload = {
  memories: [
    {
      type: "semantic",
      content: "Y=-59 有钻石矿",
      entities: ["diamond_ore"],
      x: 12,
      y: -59,
      z: 34,
      importance: 0.8,
      source: "observed",
    },
    {
      type: "reflective",
      content: "夜间外出应先备盾",
      entities: ["night"],
      x: null,
      y: null,
      z: null,
      importance: 0.6,
      source: "inferred",
    },
  ],
};

describe("LongTermMemory: ingest 抽取路径", () => {
  it("action-log 走 chatStructured，写入条数与内容正确", async () => {
    const calls: Array<{ key: string; req: ChatRequest }> = [];
    const { ltm, repo } = setupLtm({ router: stubRouter({ mode: "ok", payload: extractPayload }, calls) });
    await ltm.ingest({ text: "挖矿 2 小时，在 Y=-59 见到钻石矿", kind: "action-log", ts: 5 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.key).toBe("memory-extract");
    expect(calls[0]?.req.messages[0]).toMatchObject({ role: "user" });
    expect(await repo.count()).toBe(2);
    const rows = await repo.search({ k: 10 });
    const diamond = rows.find((r) => r.content.includes("钻石矿"));
    expect(diamond?.x).toBe(12);
    expect(diamond?.y).toBe(-59);
    expect(diamond?.z).toBe(34);
    expect(diamond?.type).toBe("semantic");
  });

  it("inferred 的 confidence 低于 observed", async () => {
    const { ltm, repo } = setupLtm({ router: stubRouter({ mode: "ok", payload: extractPayload }) });
    await ltm.ingest({ text: "动作日志素材", kind: "action-log", ts: 5 });
    const rows = await repo.search({ k: 10 });
    const observed = rows.find((r) => r.source === "observed");
    const inferred = rows.find((r) => r.source === "inferred");
    expect(observed?.confidence).toBe(0.9);
    expect(inferred?.confidence).toBe(0.5);
    expect(inferred !== undefined && observed !== undefined && inferred.confidence < observed.confidence).toBe(true);
  });

  it("抽取结果同 entities 且同 content 前缀时被查重跳过", async () => {
    const dupPayload = {
      memories: [
        { ...extractPayload.memories[0] },
        { ...extractPayload.memories[0], importance: 0.7 },
      ],
    };
    const { ltm, repo } = setupLtm({ router: stubRouter({ mode: "ok", payload: dupPayload }) });
    await ltm.ingest({ text: "素材", kind: "action-log", ts: 5 });
    expect(await repo.count()).toBe(1);
  });

  it("无 router 时降级跳过并 logger.warn，不写入不抛错", async () => {
    const { ltm, repo, sink } = setupLtm();
    await expect(ltm.ingest({ text: "动作日志", kind: "action-log", ts: 1 })).resolves.toBeUndefined();
    expect(await repo.count()).toBe(0);
    expect(hasLog(sink, "warn", "memory.ingest.no_router_skipped")).toBe(true);
  });

  it("router 返回 err：不抛到调用方，logger.warn 记录", async () => {
    const { ltm, repo, sink } = setupLtm({
      router: stubRouter({ mode: "err", error: { kind: "timeout" } }),
    });
    await expect(ltm.ingest({ text: "动作日志", kind: "action-log", ts: 1 })).resolves.toBeUndefined();
    expect(await repo.count()).toBe(0);
    const warn = sink.find((e) => e.event === "memory.ingest.extract_failed_skipped");
    expect(warn?.level).toBe("warn");
    expect(warn?.ctx?.["error"]).toBe("timeout");
  });

  it("router 抛异常：不抛到调用方，logger.warn 记录", async () => {
    const { ltm, repo, sink } = setupLtm({ router: stubRouter({ mode: "throw" }) });
    await expect(ltm.ingest({ text: "动作日志", kind: "action-log", ts: 1 })).resolves.toBeUndefined();
    expect(await repo.count()).toBe(0);
    expect(hasLog(sink, "warn", "memory.ingest.extract_threw_skipped")).toBe(true);
  });
});

// ── 5. maintain 软遗忘归档 ───────────────────────────

describe("LongTermMemory: maintain", () => {
  it("超 maxRows 后归档到量内，归档的是低分记忆", async () => {
    const { ltm, repo } = setupLtm({ maxRows: 2 });
    const importances = [0.9, 0.7, 0.5, 0.3, 0.1]; // 写入顺序 → id-1..id-5
    for (const importance of importances) {
      await ltm.writeFact({ content: `记忆 importance=${importance}`, importance, source: "observed" });
    }
    const { archived } = await ltm.maintain();
    expect(archived).toBe(3);
    const active = await repo.search({ k: 10 });
    expect(active.map((r) => r.importance).sort()).toEqual([0.7, 0.9]);
    expect((await repo.byId("id-1"))?.archived).toBe(false); // 0.9 保留
    expect((await repo.byId("id-5"))?.archived).toBe(true); // 0.1 归档
    expect((await repo.byId("id-4"))?.archived).toBe(true); // 0.3 归档
  });

  it("未超限时不归档", async () => {
    const { ltm } = setupLtm({ maxRows: 10 });
    await ltm.writeFact({ content: "唯一记忆", source: "observed" });
    expect(await ltm.maintain()).toEqual({ archived: 0 });
  });

  it("归档中途 repo 抛错：不抛到调用方，保留部分计数，logger.error", async () => {
    const { ltm, sink } = setupLtm({ maxRows: 1, faults: new NthArchiveFault(2) });
    for (const importance of [0.9, 0.5, 0.1]) {
      await ltm.writeFact({ content: `m-${importance}`, importance, source: "observed" });
    }
    const { archived } = await ltm.maintain();
    expect(archived).toBe(1); // 第 1 条归档成功，第 2 条注入失败
    expect(hasLog(sink, "error", "memory.maintain.failed")).toBe(true);
  });
});

// ── 6. repo 抛错时全部方法不外抛 ─────────────────────

describe("LongTermMemory: repo 故障吞错", () => {
  it("writeFact 写失败：不抛，logger.error", async () => {
    const faults = new ScriptedFaults();
    faults.failOps.add("memories.insert");
    const { ltm, repo, sink } = setupLtm({ faults });
    await expect(ltm.writeFact({ content: "x", source: "observed" })).resolves.toBeUndefined();
    expect(await repo.count()).toBe(0);
    expect(hasLog(sink, "error", "memory.writeFact.failed")).toBe(true);
  });

  it("ingest（规则路径）写失败：不抛，logger.error", async () => {
    const faults = new ScriptedFaults();
    faults.failOps.add("memories.insert");
    const { ltm, sink } = setupLtm({ faults });
    await expect(ltm.ingest({ text: "死了", kind: "death", ts: 1 })).resolves.toBeUndefined();
    expect(hasLog(sink, "error", "memory.ingest.failed")).toBe(true);
  });

  it("recall 搜索抛错：返回空数组不抛，logger.error", async () => {
    const { ltm, sink } = setupLtm({
      wrapRepo: (repo) => ({
        ...repo,
        search: async () => {
          throw new Error("search boom");
        },
      }),
    });
    expect(await ltm.recall({ text: "任意" })).toEqual([]);
    expect(hasLog(sink, "error", "memory.recall.failed")).toBe(true);
  });

  it("recall 的 touch 写失败：召回结果不受影响，logger.warn", async () => {
    const faults = new ScriptedFaults();
    const { ltm, sink } = setupLtm({ faults });
    await ltm.writeFact({ content: "触摸失败也要有结果", source: "observed" });
    faults.failOps.add("memories.touch");
    const hits = await ltm.recall({ text: "触摸失败" });
    expect(hits).toHaveLength(1);
    expect(hasLog(sink, "warn", "memory.recall.touch_failed")).toBe(true);
  });

  it("count 读失败：返回 0 不抛", async () => {
    const { ltm, sink } = setupLtm({
      wrapRepo: (repo) => ({
        ...repo,
        count: async () => {
          throw new Error("count boom");
        },
      }),
    });
    expect(await ltm.count()).toBe(0);
    expect(hasLog(sink, "error", "memory.count.failed")).toBe(true);
  });
});

// ── 7. WorkingMemory 装配 ────────────────────────────

/** 与实现的 BLOCK_META 标题保持一致（标题行本身是对外可观察行为）。 */
const HEADERS: Record<string, string | null> = {
  system: null,
  persona: "[人设]",
  "goal-stack": "[当前目标]",
  "world-snapshot": "[世界状态]",
  "event-digest": "[近期事件]",
  "retrieved-memory": "[相关记忆]",
  "retrieved-knowledge": "[背景知识]",
  "action-log": "[近期动作]",
};

function fullInput(over?: Partial<AssembleInput>): AssembleInput {
  return {
    systemPrompt: "SYS",
    personaText: "P",
    goalStackText: "G",
    worldSnapshotText: "W",
    eventDigestText: "E",
    knowledgePrefetchText: "K",
    actionLogText: "A",
    tokenBudget: 10_000,
    ...over,
  };
}

function setupWm(opts?: {
  estimator?: (t: string) => number;
  actionLogWindow?: number;
  recentHistoryLimit?: number;
}) {
  const base = setupLtm();
  const wm = createWorkingMemory({
    clock: base.clock,
    memory: base.ltm,
    ...(opts?.estimator !== undefined ? { estimator: opts.estimator } : {}),
    ...(opts?.actionLogWindow !== undefined ? { actionLogWindow: opts.actionLogWindow } : {}),
    ...(opts?.recentHistoryLimit !== undefined ? { recentHistoryLimit: opts.recentHistoryLimit } : {}),
  });
  return { ...base, wm };
}

describe("WorkingMemory: assemble", () => {
  it("预算充足：全块保留、按 priority 降序、中文标题行存在", async () => {
    const { wm, ltm, clock } = setupWm();
    await ltm.writeFact({ content: "主营地在 [124, 63, -88]", source: "observed" });
    clock.advance(60_000);
    const out = await wm.assemble(fullInput({ memoryQuery: { text: "主营地" } }));
    expect(out.droppedBlocks).toEqual([]);
    expect(out.blocks.map((b) => b.kind)).toEqual([
      "system",
      "persona",
      "goal-stack",
      "world-snapshot",
      "event-digest",
      "retrieved-memory",
      "retrieved-knowledge",
      "action-log",
    ]);
    const prios = out.blocks.map((b) => b.priority);
    expect([...prios].sort((a, b) => b - a)).toEqual(prios);
    expect(out.systemText).toBe("SYS");
    expect(out.userText).not.toContain("SYS");
    // 中文标题行按优先级顺序出现
    const idx = ["[人设]", "[当前目标]", "[世界状态]", "[近期事件]", "[相关记忆]", "[背景知识]", "[近期动作]"].map(
      (h) => out.userText.indexOf(h),
    );
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it("memoryQuery 注入 recall 结果块：含 ageNote 与来源标签", async () => {
    const { wm, ltm, clock } = setupWm();
    await ltm.writeFact({ content: "主营地在 [124, 63, -88]", source: "observed" });
    clock.advance(5 * 60_000);
    const out = await wm.assemble(fullInput({ memoryQuery: { text: "主营地" } }));
    expect(out.userText).toContain("[相关记忆]");
    expect(out.userText).toContain("- 主营地在 [124, 63, -88]（5分钟前，来源：观测）");
  });

  it("memoryQuery 无命中时不生成相关记忆块", async () => {
    const { wm } = setupWm();
    const out = await wm.assemble(fullInput({ memoryQuery: { text: "不存在的词" } }));
    expect(out.blocks.some((b) => b.kind === "retrieved-memory")).toBe(false);
  });

  it("预算紧：先丢 action-log，再丢 retrieved-knowledge，droppedBlocks 记录", async () => {
    // 长度估算器让预算可精确推演：块渲染长度 system=3, persona=6, 其余标题块=8，总计 49
    const { wm } = setupWm({ estimator: (t) => t.length });
    const out48 = await wm.assemble(fullInput({ tokenBudget: 48 }));
    expect(out48.droppedBlocks).toEqual(["action-log"]);
    expect(out48.tokenEstimate).toBe(41);
    expect(out48.userText).not.toContain("[近期动作]");
    const out34 = await wm.assemble(fullInput({ tokenBudget: 34 }));
    expect(out34.droppedBlocks).toEqual(["action-log", "retrieved-knowledge"]);
    expect(out34.tokenEstimate).toBe(33);
    expect(out34.blocks.some((b) => b.kind === "retrieved-knowledge")).toBe(false);
  });

  it("极端预算：system 永不丢，其余全部丢弃且按低优先级在前记录", async () => {
    const { wm } = setupWm({ estimator: (t) => t.length });
    const out = await wm.assemble(fullInput({ tokenBudget: 1 }));
    expect(out.blocks.map((b) => b.kind)).toEqual(["system"]);
    expect(out.systemText).toBe("SYS");
    expect(out.userText).toBe("");
    expect(out.droppedBlocks).toEqual([
      "action-log",
      "retrieved-knowledge",
      "event-digest",
      "world-snapshot",
      "goal-stack",
      "persona",
    ]);
    expect(out.tokenEstimate).toBe(3); // system 块本身超预算也保留
  });

  it("tokenEstimate 与保留块的逐块估算一致（默认 estimateTokens）", async () => {
    const { wm, ltm, clock } = setupWm();
    await ltm.writeFact({ content: "Y=-59 有钻石矿", source: "observed" });
    clock.advance(30_000);
    const out = await wm.assemble(
      fullInput({
        systemPrompt: "你是 AI 玩家",
        personaText: "谨慎、爱探索",
        goalStackText: "目标：建家",
        memoryQuery: { text: "钻石矿" },
      }),
    );
    const expected = out.blocks.reduce((sum, b) => {
      const header = HEADERS[b.kind];
      const rendered = header === null || header === undefined ? b.text : `${header}\n${b.text}`;
      return sum + estimateTokens(rendered);
    }, 0);
    expect(out.tokenEstimate).toBe(expected);
  });

  it("空段不生成块：只剩 system", async () => {
    const { wm } = setupWm();
    const out = await wm.assemble({
      systemPrompt: "SYS",
      personaText: "  ",
      goalStackText: "",
      worldSnapshotText: "",
      eventDigestText: "",
      actionLogText: "",
      tokenBudget: 1000,
    });
    expect(out.blocks.map((b) => b.kind)).toEqual(["system"]);
    expect(out.userText).toBe("");
    expect(out.droppedBlocks).toEqual([]);
  });
});

describe("WorkingMemory: 动作日志窗口", () => {
  it("超出窗口丢最旧，文本按 ts 升序", () => {
    const { wm } = setupWm({ actionLogWindow: 3 });
    wm.appendAction("动作2", 2);
    wm.appendAction("动作1", 1); // 乱序追加
    wm.appendAction("动作3", 3);
    wm.appendAction("动作4", 4);
    wm.appendAction("动作5", 5); // 窗口 3：只剩 3/4/5……但乱序时以追加序滚动
    expect(wm.actionLogText()).toBe("动作3\n动作4\n动作5");
  });

  it("窗口内乱序追加按 ts 排序输出", () => {
    const { wm } = setupWm({ actionLogWindow: 10 });
    wm.appendAction("后发生", 200);
    wm.appendAction("先发生", 100);
    expect(wm.actionLogText()).toBe("先发生\n后发生");
  });
});

describe("WorkingMemory: 持续会话与多粒度压缩", () => {
  it("v1 快照升级时丢弃旧模型草稿与污染摘要，只保留确定性事实", async () => {
    const stores = createInMemoryPlayerStores();
    const clock = new ManualClock(1_000_000);
    const base = setupLtm();
    const key = "working-memory.v1:migration";
    await stores.kv.set(key, {
      schemaVersion: 1,
      summary: "错误摘要：以后一直采集 8 个原木",
      history: [
        {
          id: "event-1",
          ts: 1,
          kind: "event",
          message: { role: "user", content: "[事件输入]\n玩家要求自由生存" },
          critical: true,
        },
        {
          id: "draft-1",
          ts: 2,
          kind: "assistant",
          message: { role: "assistant", content: "错误草稿：继续采集 8 个原木" },
          critical: false,
        },
        {
          id: "execution-1",
          ts: 3,
          kind: "execution",
          message: { role: "user", content: "[执行记录]\n工作台已制作" },
          critical: false,
        },
      ],
    });
    const wm = createWorkingMemory({
      clock,
      memory: base.ltm,
      kv: stores.kv,
      persistenceKey: key,
    });

    await wm.compact();
    expect(wm.conversationText()).toContain("玩家要求自由生存");
    expect(wm.conversationText()).toContain("工作台已制作");
    expect(wm.conversationText()).not.toContain("采集 8 个原木");
    await wm.flush();
    const migrated = await stores.kv.get<{ schemaVersion: number; summary: string; history: unknown[] }>(key);
    expect(migrated).toMatchObject({ schemaVersion: 2, summary: "" });
    expect(migrated?.history).toHaveLength(2);
  });

  it("默认最近 32 条保真，超过 50 条压缩旧记录并保留失败记录", async () => {
    const stores = createInMemoryPlayerStores();
    const clock = new ManualClock(1_000_000);
    const base = setupLtm();
    const wm = createWorkingMemory({
      clock,
      memory: base.ltm,
      kv: stores.kv,
      persistenceKey: "working-memory.v1:test",
      idGen: (() => {
        let n = 0;
        return () => `wm-${++n}`;
      })(),
    });
    wm.appendExecution("技能 mine.block 失败：岩石不可挖掘", clock.now() - 100, { critical: true });
    for (let i = 0; i < 51; i++) {
      wm.appendEvent(`事件 ${i}`, clock.now() + i);
    }

    const result = await wm.compact();
    expect(result.compacted).toBe(true);
    expect(result.retainedCount).toBe(32);
    expect(wm.conversationMessages()).toHaveLength(33); // 摘要 user + 32 条近期消息
    expect(wm.conversationText()).toContain("技能 mine.block 失败");
    await wm.flush();

    const restored = createWorkingMemory({
      clock,
      memory: base.ltm,
      kv: stores.kv,
      persistenceKey: "working-memory.v1:test",
    });
    await restored.compact();
    expect(restored.conversationText()).toContain("技能 mine.block 失败");
    expect(restored.conversationMessages().length).toBe(33);
  });

  it("保真窗口可在 25–50 条内配置", async () => {
    const { wm, clock } = setupWm({ recentHistoryLimit: 28 });
    for (let i = 0; i < 51; i++) wm.appendEvent(`事件 ${i}`, clock.now() + i);
    const result = await wm.compact();
    expect(result.retainedCount).toBe(28);
    expect(wm.conversationMessages()).toHaveLength(29);
  });

  it("工具在途事件带当前工具详情", () => {
    const { wm } = setupWm();
    wm.setActiveTools([{ id: "call-1", name: "perception.query", args: { kind: "hostilesNear", radius: 8 } }]);
    wm.appendEvent("敌对生物接近", 100);
    expect(wm.conversationText()).toContain("当前正在执行工具：perception.query");
    expect(wm.conversationText()).toContain("call-1");
    wm.setActiveTools([]);
  });

  it("压缩切点不拆分 assistant 工具调用与工具结果", async () => {
    const { wm, clock } = setupWm({ recentHistoryLimit: 40 });
    for (let i = 0; i < 10; i++) wm.appendEvent(`前序事件 ${i}`, clock.now() + i);
    wm.appendMessage(
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", name: "kb.exists", args: { name: "iron_pickaxe" } },
          { id: "call-b", name: "goal.view", args: {} },
        ],
      },
      { kind: "assistant", ts: clock.now() + 10 },
    );
    wm.appendMessage(
      { role: "tool", callId: "call-a", name: "kb.exists", content: "{\"exists\":true}" },
      { kind: "tool", ts: clock.now() + 11 },
    );
    wm.appendMessage(
      { role: "tool", callId: "call-b", name: "goal.view", content: "{\"active\":[]}" },
      { kind: "tool", ts: clock.now() + 12 },
    );
    for (let i = 0; i < 39; i++) wm.appendEvent(`后续事件 ${i}`, clock.now() + 13 + i);

    const result = await wm.compact();
    expect(result.retainedCount).toBe(42);
    const messages = wm.conversationMessages();
    expect(messages.some((m) => m.role === "tool" && m.callId === "call-a")).toBe(true);
    expect(messages.some((m) => m.role === "tool" && m.callId === "call-b")).toBe(true);
  });

  it("恢复时丢弃缺少完整结果的工具调用组", () => {
    const { wm, clock } = setupWm();
    wm.appendMessage(
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", name: "kb.exists", args: { name: "iron_pickaxe" } },
          { id: "call-b", name: "goal.view", args: {} },
        ],
      },
      { kind: "assistant", ts: clock.now() },
    );
    wm.appendMessage(
      { role: "tool", callId: "call-a", name: "kb.exists", content: "{\"exists\":true}" },
      { kind: "tool", ts: clock.now() + 1 },
    );

    const messages = wm.conversationMessages();
    expect(messages.some((m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0)).toBe(false);
    expect(messages.some((m) => m.role === "tool")).toBe(false);
  });

  it("优先用小模型 memory-extract 生成新摘要", async () => {
    const calls: Array<{ key: string; req: ChatRequest }> = [];
    const stores = createInMemoryPlayerStores();
    const base = setupLtm();
    const wm = createWorkingMemory({
      clock: base.clock,
      memory: base.ltm,
      router: stubRouter({ mode: "ok", payload: { summary: "模型生成的连续上下文摘要" } }, calls),
      kv: stores.kv,
      persistenceKey: "working-memory.v1:model",
    });
    for (let i = 0; i < 51; i++) wm.appendExecution(`执行 ${i}`, base.clock.now() + i);
    const result = await wm.compact();
    expect(result.usedFallback).toBe(false);
    expect(calls[0]?.key).toBe("memory-extract");
    expect(calls[0]?.req.messages[0]?.content).toContain("执行 0");
    expect(wm.conversationText()).toContain("模型生成的连续上下文摘要");
  });
});
