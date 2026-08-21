/**
 * 契约测试：SQLite 与 InMemory 双实现跑同一套断言（参数化）。
 * 全部时间戳显式传入，不依赖真实时间。
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  AuditRow,
  CheckpointRow,
  ControlStores,
  CostRow,
  DecisionTraceRow,
  EventLogRow,
  FaultInjector,
  GoalNodeRow,
  MemoryRow,
  PlayerRow,
  PlayerStores,
  SkillJournalRow,
} from "@voxmind/persistence";
import {
  createInMemoryControlStores,
  createInMemoryPlayerStores,
  openControlStores,
  openPlayerStores,
} from "@voxmind/persistence";

// ── 测试工具 ──────────────────────────────────────────

class ScriptedFaults implements FaultInjector {
  readonly failOps = new Set<string>();
  beforeWrite(op: string): void {
    if (this.failOps.has(op)) throw new Error(`injected write failure: ${op}`);
  }
}

interface Ctx {
  player: PlayerStores;
  control: ControlStores;
  faults: ScriptedFaults;
  backupDir: string;
  cleanup(): Promise<void>;
}

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "voxmind-persist-"));
}

const engines: Array<{ name: string; make: () => Promise<Ctx> }> = [
  {
    name: "sqlite",
    async make() {
      const dir = tmpDir();
      const faults = new ScriptedFaults();
      const player = await openPlayerStores(join(dir, "player"), { faults });
      const control = await openControlStores(join(dir, "control", "control.db"), { faults });
      return {
        player,
        control,
        faults,
        backupDir: join(dir, "backup"),
        cleanup: async () => {
          await player.close();
          await control.close();
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        },
      };
    },
  },
  {
    name: "inmemory",
    async make() {
      const dir = tmpDir();
      const faults = new ScriptedFaults();
      return {
        player: createInMemoryPlayerStores({ faults }),
        control: createInMemoryControlStores({ faults }),
        faults,
        backupDir: join(dir, "backup"),
        cleanup: async () => {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        },
      };
    },
  },
];

// ── 行构造 helper（显式时间戳）─────────────────────────

function goal(p: Partial<GoalNodeRow> & { id: string }): GoalNodeRow {
  return {
    parentId: null,
    kind: "task",
    desc: `desc of ${p.id}`,
    status: "pending",
    attempts: 0,
    ord: 0,
    ts: 1000,
    ...p,
  };
}

function mem(p: Partial<MemoryRow> & { id: string; content: string }): MemoryRow {
  return {
    type: "episodic",
    entities: [],
    importance: 0.5,
    source: "observed",
    confidence: 1,
    createdAt: 1000,
    lastUsedAt: 1000,
    archived: false,
    ...p,
  };
}

function cp(p: Partial<CheckpointRow> & { id: string }): CheckpointRow {
  return { schemaVersion: 1, blobJson: `{"cp":"${p.id}"}`, ts: 1000, ...p };
}

function ev(p: Partial<EventLogRow> & { id: string }): EventLogRow {
  return { type: "test.event", payloadJson: "{}", ts: 1000, ...p };
}

function sj(p: Partial<SkillJournalRow> & { id: string }): SkillJournalRow {
  return { skill: "mine", argsJson: "{}", status: "started", ts: 1000, ...p };
}

function playerRow(p: Partial<PlayerRow> & { id: string }): PlayerRow {
  return {
    name: `player-${p.id}`,
    mode: "autonomous",
    serverRef: "local:25565",
    personaJson: "{}",
    lang: "zh-CN",
    configOverridesJson: "{}",
    status: "created",
    createdAt: 1000,
    ...p,
  };
}

function auditRow(p: Partial<AuditRow> & { id: string }): AuditRow {
  return { actor: "operator", action: "test", detailJson: "{}", ts: 1000, ...p };
}

function costRow(p: Partial<CostRow> & { id: string }): CostRow {
  return {
    playerId: "p1",
    agent: "main",
    adapter: "anthropic",
    endpointId: "ep1",
    model: "m",
    inTok: 10,
    cachedTok: 0,
    outTok: 5,
    ts: 1000,
    ...p,
  };
}

function trace(p: Partial<Omit<DecisionTraceRow, "seq">> & { id: string }): Omit<DecisionTraceRow, "seq"> {
  return {
    playerId: "p1",
    summaryJson: "{}",
    detailJson: "{}",
    createdAt: 1000,
    ...p,
  };
}

// ── 参数化契约套件 ────────────────────────────────────

for (const engine of engines) {
  describe(`stores contract [${engine.name}]`, () => {
    let ctx: Ctx;

    beforeEach(async () => {
      ctx = await engine.make();
    });

    afterEach(async () => {
      await ctx.cleanup();
    });

    // ── kv ──
    describe("kv", () => {
      it("set/get/del 往返，未命中返回 null", async () => {
        const kv = ctx.player.kv;
        expect(await kv.get("missing")).toBeNull();
        await kv.set("a", { nested: { n: 1 }, arr: [1, "二"] });
        expect(await kv.get("a")).toEqual({ nested: { n: 1 }, arr: [1, "二"] });
        await kv.set("a", "overwritten");
        expect(await kv.get("a")).toBe("overwritten");
        await kv.del("a");
        expect(await kv.get("a")).toBeNull();
      });

      it("控制面 kv 同语义", async () => {
        await ctx.control.kv.set("k", 42);
        expect(await ctx.control.kv.get("k")).toBe(42);
        await ctx.control.kv.del("k");
        expect(await ctx.control.kv.get("k")).toBeNull();
      });
    });

    // ── goals ──
    describe("goals", () => {
      it("upsert/byId 往返（含可选字段缺省与更新）", async () => {
        const g = ctx.player.goals;
        await g.upsert(goal({ id: "root", kind: "goal", desc: "建一座房子" }));
        expect(await g.byId("root")).toEqual(goal({ id: "root", kind: "goal", desc: "建一座房子" }));
        // upsert 更新
        await g.upsert(
          goal({
            id: "root",
            kind: "goal",
            desc: "建一座石头房子",
            successCriteria: "有门有床",
            successPredicate: {
              allOf: [{ kind: "inventory_at_least", item: "oak_door", count: 1 }],
              anyOf: [{ kind: "nearby_block", block: "red_bed", radius: 8 }],
            },
          }),
        );
        const updated = await g.byId("root");
        expect(updated?.desc).toBe("建一座石头房子");
        expect(updated?.successCriteria).toBe("有门有床");
        expect(updated?.successPredicate).toEqual({
          allOf: [{ kind: "inventory_at_least", item: "oak_door", count: 1 }],
          anyOf: [{ kind: "nearby_block", block: "red_bed", radius: 8 }],
        });
        expect(await g.byId("nope")).toBeNull();
      });

      it("tree 按 ord/ts 排序返回全树", async () => {
        const g = ctx.player.goals;
        await g.upsert(goal({ id: "b", ord: 2, ts: 1001 }));
        await g.upsert(goal({ id: "a", ord: 1, ts: 1002, parentId: "b" }));
        await g.upsert(goal({ id: "c", ord: 2, ts: 1000 }));
        expect((await g.tree()).map((n) => n.id)).toEqual(["a", "c", "b"]);
      });

      it("updateStatus 可带 lastError；bumpAttempts 自增并返回", async () => {
        const g = ctx.player.goals;
        await g.upsert(goal({ id: "t1" }));
        await g.updateStatus("t1", "active");
        expect((await g.byId("t1"))?.status).toBe("active");
        await g.updateStatus("t1", "failed", "被苦力怕炸了");
        const failed = await g.byId("t1");
        expect(failed?.status).toBe("failed");
        expect(failed?.lastError).toBe("被苦力怕炸了");
        expect(await g.bumpAttempts("t1")).toBe(1);
        expect(await g.bumpAttempts("t1")).toBe(2);
        expect((await g.byId("t1"))?.attempts).toBe(2);
        await expect(g.bumpAttempts("nope")).rejects.toThrow();
      });

      it("replaceAll 整树替换", async () => {
        const g = ctx.player.goals;
        await g.upsert(goal({ id: "old1" }));
        await g.upsert(goal({ id: "old2" }));
        await g.replaceAll([goal({ id: "new1", ord: 1 }), goal({ id: "new2", ord: 2, parentId: "new1" })]);
        expect((await g.tree()).map((n) => n.id)).toEqual(["new1", "new2"]);
      });

      it("replaceAll 事务性：重复 id 触发失败时旧树保持不变", async () => {
        const g = ctx.player.goals;
        await g.upsert(goal({ id: "keep1" }));
        await g.upsert(goal({ id: "keep2" }));
        await expect(
          g.replaceAll([goal({ id: "n1" }), goal({ id: "n2" }), goal({ id: "n1" })]),
        ).rejects.toThrow();
        expect(
          (await g.tree())
            .map((n) => n.id)
            .sort(),
        ).toEqual(["keep1", "keep2"]);
      });
    });

    // ── memories ──
    describe("memories", () => {
      it("insert/byId 往返（可选坐标字段缺省时不出现在结果里）", async () => {
        const m = ctx.player.memories;
        const noCoord = mem({ id: "m1", content: "学会了合成木镐", type: "procedural", entities: ["wooden_pickaxe"] });
        await m.insert(noCoord);
        expect(await m.byId("m1")).toEqual(noCoord);
        const withCoord = mem({ id: "m2", content: "村庄", x: 100, y: 64, z: -200, dimension: "overworld" });
        await m.insert(withCoord);
        expect(await m.byId("m2")).toEqual(withCoord);
        expect(await m.byId("nope")).toBeNull();
        // 重复 id 拒绝
        await expect(m.insert(noCoord)).rejects.toThrow();
      });

      it("中文 FTS：存'在河边发现了铁矿'，搜'铁矿'命中", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "在河边发现了铁矿" }));
        await m.insert(mem({ id: "m2", content: "晚上有僵尸出没" }));
        const hits = await m.search({ text: "铁矿" });
        expect(hits.map((r) => r.id)).toEqual(["m1"]);
        expect(await m.search({ text: "钻石" })).toEqual([]);
      });

      it("混合中英文：英文标识符 token 可检索", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "东边矿洞里有 iron_ore" }));
        const hits = await m.search({ text: "iron_ore" });
        expect(hits.map((r) => r.id)).toEqual(["m1"]);
      });

      it("text 为空时走结构化过滤：type/minImportance/includeArchived", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "a", content: "A", type: "episodic", importance: 0.9 }));
        await m.insert(mem({ id: "b", content: "B", type: "semantic", importance: 0.4 }));
        await m.insert(mem({ id: "c", content: "C", type: "semantic", importance: 0.8, archived: true }));
        expect((await m.search({})).map((r) => r.id)).toEqual(["a", "b"]);
        expect((await m.search({ type: ["semantic"] })).map((r) => r.id)).toEqual(["b"]);
        expect((await m.search({ minImportance: 0.5 })).map((r) => r.id)).toEqual(["a"]);
        expect((await m.search({ includeArchived: true })).map((r) => r.id)).toEqual(["a", "c", "b"]);
        expect((await m.search({ type: ["semantic"], includeArchived: true })).map((r) => r.id)).toEqual(["c", "b"]);
      });

      it("空间半径过滤（x,z 平面距离；无坐标的记录不命中）", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "near", content: "家门口的箱子", x: 10, y: 64, z: 10 }));
        await m.insert(mem({ id: "far", content: "远方的要塞", x: 500, y: 30, z: 500 }));
        await m.insert(mem({ id: "nocoord", content: "一条经验" }));
        const hits = await m.search({ near: { x: 0, y: 0, z: 0 }, radius: 50 });
        expect(hits.map((r) => r.id)).toEqual(["near"]);
        // y 不参与距离：y 差异极大也命中
        const hits2 = await m.search({ near: { x: 10, y: -9999, z: 10 }, radius: 1 });
        expect(hits2.map((r) => r.id)).toEqual(["near"]);
      });

      it("FTS + 结构化过滤组合，k 截断且按 importance 排序", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "铁矿在北边", importance: 0.3 }));
        await m.insert(mem({ id: "m2", content: "铁矿在南边", importance: 0.9 }));
        await m.insert(mem({ id: "m3", content: "铁矿在西边", importance: 0.6, archived: true }));
        const hits = await m.search({ text: "铁矿" });
        expect(hits.map((r) => r.id)).toEqual(["m2", "m1"]); // archived 排除、importance 降序
        expect((await m.search({ text: "铁矿", k: 1 })).map((r) => r.id)).toEqual(["m2"]);
        expect((await m.search({ text: "铁矿", minImportance: 0.5 })).map((r) => r.id)).toEqual(["m2"]);
      });

      it("keywords 过滤（content 或 entities 子串，AND 语义）", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "和 Steve 一起挖矿", entities: ["Steve"] }));
        await m.insert(mem({ id: "m2", content: "独自钓鱼", entities: ["fishing_rod"] }));
        expect((await m.search({ keywords: ["Steve"] })).map((r) => r.id)).toEqual(["m1"]);
        expect((await m.search({ keywords: ["fishing_rod"] })).map((r) => r.id)).toEqual(["m2"]);
        expect(await m.search({ keywords: ["Steve", "fishing_rod"] })).toEqual([]);
      });

      it("update：改 content 后 FTS 跟随更新；patch 其他字段生效", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "在河边发现了铁矿" }));
        await m.update("m1", { content: "铁矿挖空了，改去找钻石", importance: 0.95, entities: ["diamond"] });
        expect((await m.search({ text: "钻石" })).map((r) => r.id)).toEqual(["m1"]);
        expect(await m.search({ text: "河边" })).toEqual([]);
        const row = await m.byId("m1");
        expect(row?.importance).toBe(0.95);
        expect(row?.entities).toEqual(["diamond"]);
        await expect(m.update("nope", { importance: 1 })).rejects.toThrow();
      });

      it("touch/archive/delete/count", async () => {
        const m = ctx.player.memories;
        await m.insert(mem({ id: "m1", content: "内容一" }));
        await m.insert(mem({ id: "m2", content: "内容二" }));
        expect(await m.count()).toBe(2);
        await m.touch("m1", 9999);
        expect((await m.byId("m1"))?.lastUsedAt).toBe(9999);
        await m.archive("m1");
        expect((await m.byId("m1"))?.archived).toBe(true);
        expect((await m.search({})).map((r) => r.id)).toEqual(["m2"]);
        await m.delete("m2");
        expect(await m.byId("m2")).toBeNull();
        expect(await m.count()).toBe(1); // archived 仍计数
      });
    });

    // ── checkpoints ──
    describe("checkpoints", () => {
      it("save/latest/list + keepN 裁剪只留最新 N 份", async () => {
        const c = ctx.player.checkpoints;
        expect(await c.latest()).toBeNull();
        for (let i = 1; i <= 5; i++) {
          await c.save(cp({ id: `c${i}`, ts: 1000 + i }), 3);
        }
        expect((await c.latest())?.id).toBe("c5");
        expect((await c.list(10)).map((r) => r.id)).toEqual(["c5", "c4", "c3"]);
        expect((await c.list(2)).map((r) => r.id)).toEqual(["c5", "c4"]);
      });

      it("不传 keepN 时不裁剪", async () => {
        const c = ctx.player.checkpoints;
        for (let i = 1; i <= 4; i++) await c.save(cp({ id: `c${i}`, ts: 1000 + i }));
        expect(await c.list(10)).toHaveLength(4);
      });
    });

    // ── event log ──
    describe("eventLog", () => {
      it("append/listSince（含边界 ts 与 limit）", async () => {
        const e = ctx.player.eventLog;
        await e.append(ev({ id: "e1", ts: 1000 }));
        await e.append(ev({ id: "e2", ts: 2000 }));
        await e.append(ev({ id: "e3", ts: 3000, corrId: "corr-x" }));
        expect((await e.listSince(2000, 10)).map((r) => r.id)).toEqual(["e2", "e3"]);
        expect((await e.listSince(0, 2)).map((r) => r.id)).toEqual(["e1", "e2"]);
        const withCorr = (await e.listSince(3000, 10))[0];
        expect(withCorr?.corrId).toBe("corr-x");
      });

      it("rotate 保留最新 maxRows 条并返回删除数", async () => {
        const e = ctx.player.eventLog;
        for (let i = 1; i <= 6; i++) await e.append(ev({ id: `e${i}`, ts: 1000 + i }));
        expect(await e.rotate(4)).toBe(2);
        expect((await e.listSince(0, 10)).map((r) => r.id)).toEqual(["e3", "e4", "e5", "e6"]);
        expect(await e.rotate(10)).toBe(0);
      });
    });

    // ── skill journal ──
    describe("skillJournal", () => {
      it("append/latest 按时间倒序", async () => {
        const s = ctx.player.skillJournal;
        await s.append(sj({ id: "s1", ts: 1000, status: "started" }));
        await s.append(sj({ id: "s2", ts: 2000, status: "success", reasonJson: '{"why":"done"}' }));
        await s.append(sj({ id: "s3", ts: 3000, status: "failed", corrId: "c1" }));
        const latest2 = await s.latest(2);
        expect(latest2.map((r) => r.id)).toEqual(["s3", "s2"]);
        expect(latest2[0]?.corrId).toBe("c1");
        expect(latest2[1]?.reasonJson).toBe('{"why":"done"}');
      });
    });

    // ── inventory snaps ──
    describe("inventorySnaps", () => {
      it("save/latest", async () => {
        const inv = ctx.player.inventorySnaps;
        expect(await inv.latest()).toBeNull();
        await inv.save(1000, [{ name: "iron_pickaxe", count: 1, durabilityLeft: 0.8 }]);
        await inv.save(2000, [{ name: "cobblestone", count: 64 }]);
        const latest = await inv.latest();
        expect(latest?.ts).toBe(2000);
        expect(latest?.items).toEqual([{ name: "cobblestone", count: 64 }]);
      });
    });

    // ── backup ──
    describe("backupTo", () => {
      it("生成非空备份文件并返回 ok", async () => {
        await ctx.player.memories.insert(mem({ id: "m1", content: "在河边发现了铁矿" }));
        const target = join(ctx.backupDir, "player-backup.db");
        const res = await ctx.player.backupTo(target);
        expect(res.ok).toBe(true);
        expect(existsSync(target)).toBe(true);
        expect(statSync(target).size).toBeGreaterThan(0);
      });

      it("控制面 backupTo 同语义；注入失败时返回 err 而不抛", async () => {
        const target = join(ctx.backupDir, "control-backup.db");
        expect((await ctx.control.backupTo(target)).ok).toBe(true);
        ctx.faults.failOps.add("backupTo");
        const res = await ctx.control.backupTo(join(ctx.backupDir, "control-backup2.db"));
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.message).toContain("injected");
      });
    });

    // ── fault injection ──
    describe("fault injection", () => {
      it("注入写失败：异常抛出且后续写恢复（player 侧）", async () => {
        const m = ctx.player.memories;
        ctx.faults.failOps.add("memories.insert");
        await expect(m.insert(mem({ id: "m1", content: "会失败" }))).rejects.toThrow("injected");
        expect(await m.count()).toBe(0);
        ctx.faults.failOps.delete("memories.insert");
        await m.insert(mem({ id: "m1", content: "现在成功" }));
        expect(await m.count()).toBe(1);
        // kv 同样受控
        ctx.faults.failOps.add("kv.set");
        await expect(ctx.player.kv.set("k", 1)).rejects.toThrow("injected");
        ctx.faults.failOps.delete("kv.set");
        await ctx.player.kv.set("k", 1);
        expect(await ctx.player.kv.get("k")).toBe(1);
      });

      it("注入写失败：decisionTraces.append 失败后不留痕、恢复后 seq 正确", async () => {
        const t = ctx.control.decisionTraces;
        expect(await t.append(trace({ id: "t1" }), 200)).toBe(1);
        ctx.faults.failOps.add("decisionTraces.append");
        await expect(t.append(trace({ id: "t2" }), 200)).rejects.toThrow("injected");
        expect(await t.count("p1")).toBe(1);
        ctx.faults.failOps.delete("decisionTraces.append");
        expect(await t.append(trace({ id: "t2" }), 200)).toBe(2);
        expect(await t.count("p1")).toBe(2);
      });
    });

    // ── control: players ──
    describe("players", () => {
      it("create/byId/list/updateStatus/updateSettings/updateConfig/updatePersona/delete", async () => {
        const p = ctx.control.players;
        const row = playerRow({ id: "p1", createdAt: 1000 });
        await p.create(row);
        await p.create(playerRow({ id: "p2", createdAt: 2000 }));
        expect(await p.byId("p1")).toEqual(row);
        expect((await p.list()).map((r) => r.id)).toEqual(["p1", "p2"]);
        await expect(p.create(playerRow({ id: "p1" }))).rejects.toThrow();

        await p.updateStatus("p1", "running");
        expect((await p.byId("p1"))?.status).toBe("running");
        await p.updateSettings("p1", {
          serverRef: "new.example:25570",
          personaJson: '{"name":"新身份"}',
          lang: "zh-CN",
          configOverridesJson: '{"server":{"host":"new.example","port":25570}}',
        });
        expect(await p.byId("p1")).toMatchObject({
          serverRef: "new.example:25570",
          personaJson: '{"name":"新身份"}',
          lang: "zh-CN",
          configOverridesJson: '{"server":{"host":"new.example","port":25570}}',
        });
        await p.updateConfig("p1", '{"model":{"timeoutMs":30000}}');
        expect((await p.byId("p1"))?.configOverridesJson).toBe('{"model":{"timeoutMs":30000}}');
        await p.updatePersona("p1", '{"tone":"沉稳"}', "en-US");
        const after = await p.byId("p1");
        expect(after?.personaJson).toBe('{"tone":"沉稳"}');
        expect(after?.lang).toBe("en-US");

        await p.delete("p2");
        expect(await p.byId("p2")).toBeNull();
        expect((await p.list()).map((r) => r.id)).toEqual(["p1"]);
      });
    });

    // ── control: audit ──
    describe("audit", () => {
      it("append/list（playerId 过滤 + limit + 倒序）", async () => {
        const a = ctx.control.audit;
        await a.append(auditRow({ id: "a1", playerId: "p1", ts: 1000 }));
        await a.append(auditRow({ id: "a2", playerId: "p2", ts: 2000 }));
        await a.append(auditRow({ id: "a3", ts: 3000 })); // 无 playerId（系统级操作）
        expect((await a.list({ limit: 10 })).map((r) => r.id)).toEqual(["a3", "a2", "a1"]);
        expect((await a.list({ playerId: "p1", limit: 10 })).map((r) => r.id)).toEqual(["a1"]);
        expect((await a.list({ limit: 2 })).map((r) => r.id)).toEqual(["a3", "a2"]);
        const noPid = (await a.list({ limit: 1 }))[0];
        expect(noPid !== undefined && "playerId" in noPid && noPid.playerId !== undefined).toBe(false);
      });
    });

    // ── control: costs ──
    describe("costs", () => {
      it("append/sumSince/list；usd 部分未知时 usdKnown=false", async () => {
        const c = ctx.control.costs;
        await c.append(
          costRow({ id: "c1", ts: 1000, inTok: 100, cachedTok: 30, outTok: 50, usd: 0.01 }),
        );
        await c.append(
          costRow({ id: "c2", ts: 2000, inTok: 200, cachedTok: 60, outTok: 80, usd: 0.02 }),
        );
        await c.append(costRow({ id: "c3", ts: 3000, inTok: 10, cachedTok: 4, outTok: 5 })); // usd 未知
        await c.append(costRow({ id: "other", playerId: "p9", ts: 2500, inTok: 999, outTok: 999, usd: 9 }));

        const all = await c.sumSince("p1", 0);
        expect(all.inTok).toBe(310);
        expect(all.cachedTok).toBe(94);
        expect(all.outTok).toBe(135);
        expect(all.usd).toBeCloseTo(0.03);
        expect(all.usdKnown).toBe(false);

        const since2000 = await c.sumSince("p1", 2000);
        expect(since2000.inTok).toBe(210);
        expect(since2000.cachedTok).toBe(64);

        const known = await c.sumSince("p1", 1500);
        expect(known.usdKnown).toBe(false);
        const onlyKnown = await c.sumSince("p1", 0);
        expect(onlyKnown.usd).toBeCloseTo(0.03);

        const empty = await c.sumSince("p1", 99999);
        expect(empty).toEqual({ inTok: 0, cachedTok: 0, outTok: 0, usd: 0, usdKnown: true });

        expect((await c.list({ playerId: "p1", limit: 10 })).map((r) => r.id)).toEqual(["c3", "c2", "c1"]);
        expect((await c.list({ playerId: "p1", sinceTs: 2000, limit: 10 })).map((r) => r.id)).toEqual(["c3", "c2"]);
        expect((await c.list({ limit: 2 })).map((r) => r.id)).toEqual(["c3", "other"]);
      });
    });

    // ── control: decision traces ──
    describe("decisionTraces", () => {
      it("插入 205 条（limit=200）后只剩 200 条且 seq 连续为最新区间", async () => {
        const t = ctx.control.decisionTraces;
        for (let i = 1; i <= 205; i++) {
          const seq = await t.append(
            trace({ id: `t${i}`, summaryJson: `{"n":${i}}`, detailJson: `{"d":${i}}`, createdAt: 1000 + i }),
            200,
          );
          expect(seq).toBe(i);
        }
        expect(await t.count("p1")).toBe(200);
        const sums = await t.listSummaries("p1", { limit: 300 });
        expect(sums).toHaveLength(200);
        for (let i = 0; i < sums.length; i++) {
          expect(sums[i]?.seq).toBe(205 - i); // 倒序连续：205..6
        }
        expect(sums.at(-1)?.seq).toBe(6);
        // 被淘汰的详情不可再取
        expect(await t.detail("p1", "t1")).toBeNull();
        expect((await t.detail("p1", "t205"))?.detailJson).toBe('{"d":205}');
      });

      it("listSummaries 不含 detailJson，支持 beforeSeq 分页；玩家间隔离", async () => {
        const t = ctx.control.decisionTraces;
        for (let i = 1; i <= 10; i++) {
          await t.append(trace({ id: `a${i}`, playerId: "p1", corrId: `corr${i}` }), 200);
        }
        await t.append(trace({ id: "b1", playerId: "p2" }), 200);

        const page = await t.listSummaries("p1", { limit: 3 });
        expect(page.map((r) => r.seq)).toEqual([10, 9, 8]);
        expect(page[0]).not.toHaveProperty("detailJson");
        expect(page[0]?.corrId).toBe("corr10");

        const page2 = await t.listSummaries("p1", { limit: 3, beforeSeq: 8 });
        expect(page2.map((r) => r.seq)).toEqual([7, 6, 5]);

        expect(await t.count("p2")).toBe(1);
        expect((await t.listSummaries("p2", { limit: 10 })).map((r) => r.seq)).toEqual([1]);
        expect(await t.detail("p2", "a1")).toBeNull(); // 跨玩家取不到
      });
    });
  });
}
