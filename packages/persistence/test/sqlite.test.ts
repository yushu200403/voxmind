/**
 * SQLite 引擎特有行为：WAL、关库重开持久化、迁移幂等、VACUUM INTO 备份可打开。
 * node:sqlite 直连仅用于验证（本包测试内允许）。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openControlStores, openPlayerStores } from "@voxmind/persistence";

describe("sqlite engine specifics", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "voxmind-sqlite-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("开库启用 WAL 且迁移记录 schema_version", async () => {
    const stores = await openPlayerStores(join(dir, "p"));
    await stores.kv.set("probe", 1);
    await stores.close();

    const db = new DatabaseSync(join(dir, "p", "player.db"));
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as unknown as { journal_mode: string };
      expect(mode.journal_mode).toBe("wal");
      const ver = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as unknown as { v: number };
      expect(ver.v).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it("关库重开：数据与 FTS 检索都持久化（迁移幂等）", async () => {
    const pdir = join(dir, "p");
    const s1 = await openPlayerStores(pdir);
    await s1.memories.insert({
      id: "m1",
      type: "episodic",
      content: "在河边发现了铁矿",
      entities: [],
      importance: 0.5,
      source: "observed",
      confidence: 1,
      createdAt: 1000,
      lastUsedAt: 1000,
      archived: false,
    });
    await s1.goals.upsert({
      id: "g1",
      parentId: null,
      kind: "goal",
      desc: "挖矿",
      status: "active",
      attempts: 0,
      ord: 0,
      ts: 1000,
    });
    await s1.close();

    const s2 = await openPlayerStores(pdir); // 二次打开触发迁移器，应幂等
    expect((await s2.memories.search({ text: "铁矿" })).map((r) => r.id)).toEqual(["m1"]);
    expect((await s2.goals.byId("g1"))?.desc).toBe("挖矿");
    await s2.close();
  });

  it("控制面关库重开：decision_traces 与 seq 状态持久化", async () => {
    const dbPath = join(dir, "control.db");
    const c1 = await openControlStores(dbPath);
    const base = { playerId: "p1", summaryJson: "{}", detailJson: "{}", createdAt: 1 };
    expect(await c1.decisionTraces.append({ id: "t1", ...base }, 200)).toBe(1);
    expect(await c1.decisionTraces.append({ id: "t2", ...base }, 200)).toBe(2);
    await c1.close();

    const c2 = await openControlStores(dbPath);
    expect(await c2.decisionTraces.count("p1")).toBe(2);
    expect(await c2.decisionTraces.append({ id: "t3", ...base }, 200)).toBe(3); // seq 接续
    await c2.close();
  });

  it("VACUUM INTO 备份文件是可打开的一致快照（含 FTS）", async () => {
    const s = await openPlayerStores(join(dir, "p"));
    await s.memories.insert({
      id: "m1",
      type: "semantic",
      content: "在河边发现了铁矿",
      entities: [],
      importance: 0.5,
      source: "observed",
      confidence: 1,
      createdAt: 1000,
      lastUsedAt: 1000,
      archived: false,
    });
    const target = join(dir, "bak", "player-backup.db");
    const res = await s.backupTo(target);
    expect(res.ok).toBe(true);
    // 覆盖式：再备份一次也成功
    expect((await s.backupTo(target)).ok).toBe(true);
    await s.close();

    expect(existsSync(target)).toBe(true);
    const bak = new DatabaseSync(target);
    try {
      const n = bak.prepare("SELECT COUNT(*) AS n FROM memories").get() as unknown as { n: number };
      expect(n.n).toBe(1);
      const hit = bak
        .prepare(
          "SELECT m.id FROM memories_fts JOIN memories m ON m.mem_rowid = memories_fts.rowid WHERE memories_fts MATCH ?",
        )
        .all('"铁" "矿"') as unknown as Array<{ id: string }>;
      expect(hit.map((r) => r.id)).toEqual(["m1"]);
    } finally {
      bak.close();
    }
  });
});
