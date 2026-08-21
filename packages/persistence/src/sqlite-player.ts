/**
 * 每玩家 SQLite 存储：node:sqlite + WAL + 迁移 + FTS5 外部内容表（预分词列）。
 * 所有写操作经写队列串行化并先过 FaultInjector.beforeWrite。
 * @doc docs/12-persistence-config.md#123-数据-schema核心表示意
 */
import { join } from "node:path";
import type { ItemStack } from "@voxmind/core";
import type {
  CheckpointRepo,
  CheckpointRow,
  EventLogRepo,
  EventLogRow,
  GoalKind,
  GoalNodeRow,
  GoalRepo,
  GoalStatus,
  InventorySnapRepo,
  MemoryRepo,
  MemoryRow,
  MemorySearchQuery,
  MemorySource,
  MemoryType,
  OpenStoresOptions,
  PlayerStores,
  SkillJournalRepo,
  SkillJournalRow,
} from "./contracts";
import { isGoalSuccessPredicate } from "./contracts";
import { buildFtsMatch, ftsTokenize } from "./fts";
import { PLAYER_MIGRATIONS } from "./migrations";
import type { DbVal, SqliteHandle } from "./sqlite-util";
import { makeSqliteKv, openDatabase, safeRollback } from "./sqlite-util";

// ── 行映射 ────────────────────────────────────────────

interface DbGoal {
  id: string;
  parent_id: string | null;
  kind: string;
  desc: string;
  success_criteria: string | null;
  success_predicate_json: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
  ord: number;
  ts: number;
}

function parseGoalSuccessPredicate(id: string, json: string | null): GoalNodeRow["successPredicate"] {
  if (json === null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(`goal ${id} has invalid success_predicate_json`);
  }
  if (!isGoalSuccessPredicate(value)) {
    throw new Error(`goal ${id} has invalid success predicate`);
  }
  return value;
}

function mapGoal(r: DbGoal): GoalNodeRow {
  const successPredicate = parseGoalSuccessPredicate(r.id, r.success_predicate_json);
  return {
    id: r.id,
    parentId: r.parent_id,
    kind: r.kind as GoalKind,
    desc: r.desc,
    status: r.status as GoalStatus,
    attempts: r.attempts,
    ord: r.ord,
    ts: r.ts,
    ...(r.success_criteria !== null ? { successCriteria: r.success_criteria } : {}),
    ...(successPredicate !== undefined ? { successPredicate } : {}),
    ...(r.last_error !== null ? { lastError: r.last_error } : {}),
  };
}

interface DbMemory {
  mem_rowid: number;
  id: string;
  type: string;
  content: string;
  content_tok: string;
  entities_json: string;
  x: number | null;
  y: number | null;
  z: number | null;
  dimension: string | null;
  importance: number;
  source: string;
  confidence: number;
  created_at: number;
  last_used_at: number;
  archived: number;
}

function mapMemory(r: DbMemory): MemoryRow {
  return {
    id: r.id,
    type: r.type as MemoryType,
    content: r.content,
    entities: JSON.parse(r.entities_json) as string[],
    importance: r.importance,
    source: r.source as MemorySource,
    confidence: r.confidence,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    archived: r.archived !== 0,
    ...(r.x !== null ? { x: r.x } : {}),
    ...(r.y !== null ? { y: r.y } : {}),
    ...(r.z !== null ? { z: r.z } : {}),
    ...(r.dimension !== null ? { dimension: r.dimension } : {}),
  };
}

// ── 仓储实现 ──────────────────────────────────────────

const GOAL_COLS = `id, parent_id, kind, "desc", success_criteria, success_predicate_json, status, attempts, last_error, ord, ts`;

function makeGoalRepo(h: SqliteHandle): GoalRepo {
  const { db } = h;
  const insertOne = (n: GoalNodeRow, upsert: boolean): void => {
    const conflict = upsert
      ? ` ON CONFLICT(id) DO UPDATE SET
          parent_id = excluded.parent_id, kind = excluded.kind, "desc" = excluded."desc",
          success_criteria = excluded.success_criteria,
          success_predicate_json = excluded.success_predicate_json, status = excluded.status,
          attempts = excluded.attempts, last_error = excluded.last_error,
          ord = excluded.ord, ts = excluded.ts`
      : "";
    db.prepare(`INSERT INTO goal_nodes (${GOAL_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${conflict}`).run(
      n.id,
      n.parentId,
      n.kind,
      n.desc,
      n.successCriteria ?? null,
      n.successPredicate !== undefined ? JSON.stringify(n.successPredicate) : null,
      n.status,
      n.attempts,
      n.lastError ?? null,
      n.ord,
      n.ts,
    );
  };
  return {
    upsert: (node) =>
      h.write("goals.upsert", () => {
        insertOne(node, true);
      }),
    async byId(id) {
      const r = db.prepare(`SELECT ${GOAL_COLS} FROM goal_nodes WHERE id = ?`).get(id) as
        | unknown
        | undefined;
      return r === undefined ? null : mapGoal(r as DbGoal);
    },
    async tree() {
      const rows = db
        .prepare(`SELECT ${GOAL_COLS} FROM goal_nodes ORDER BY ord ASC, ts ASC, id ASC`)
        .all() as unknown as DbGoal[];
      return rows.map(mapGoal);
    },
    updateStatus: (id, status, lastError) =>
      h.write("goals.updateStatus", () => {
        if (lastError === undefined) {
          db.prepare("UPDATE goal_nodes SET status = ? WHERE id = ?").run(status, id);
        } else {
          db.prepare("UPDATE goal_nodes SET status = ?, last_error = ? WHERE id = ?").run(
            status,
            lastError,
            id,
          );
        }
      }),
    bumpAttempts: (id) =>
      h.write("goals.bumpAttempts", () => {
        const r = db
          .prepare("UPDATE goal_nodes SET attempts = attempts + 1 WHERE id = ? RETURNING attempts")
          .get(id) as unknown as { attempts: number } | undefined;
        if (r === undefined) throw new Error(`goal not found: ${id}`);
        return r.attempts;
      }),
    replaceAll: (nodes) =>
      h.write("goals.replaceAll", () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec("DELETE FROM goal_nodes");
          for (const n of nodes) insertOne(n, false); // 无 upsert：重复 id 触发主键冲突 → 整体回滚
          db.exec("COMMIT");
        } catch (e) {
          safeRollback(db);
          throw e;
        }
      }),
  };
}

const MEM_COLS = `mem_rowid, id, type, content, content_tok, entities_json, x, y, z, dimension,
  importance, source, confidence, created_at, last_used_at, archived`;

function makeMemoryRepo(h: SqliteHandle): MemoryRepo {
  const { db } = h;
  return {
    insert: (row) =>
      h.write("memories.insert", () => {
        db.prepare(
          `INSERT INTO memories (id, type, content, content_tok, entities_json, x, y, z, dimension,
             importance, source, confidence, created_at, last_used_at, archived)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.type,
          row.content,
          ftsTokenize(row.content),
          JSON.stringify(row.entities),
          row.x ?? null,
          row.y ?? null,
          row.z ?? null,
          row.dimension ?? null,
          row.importance,
          row.source,
          row.confidence,
          row.createdAt,
          row.lastUsedAt,
          row.archived ? 1 : 0,
        );
      }),
    update: (id, patch) =>
      h.write("memories.update", () => {
        const sets: string[] = [];
        const vals: DbVal[] = [];
        const add = (col: string, v: DbVal): void => {
          sets.push(`${col} = ?`);
          vals.push(v);
        };
        if (patch.type !== undefined) add("type", patch.type);
        if (patch.content !== undefined) {
          add("content", patch.content);
          add("content_tok", ftsTokenize(patch.content)); // 触发器同步 FTS
        }
        if (patch.entities !== undefined) add("entities_json", JSON.stringify(patch.entities));
        if (patch.x !== undefined) add("x", patch.x);
        if (patch.y !== undefined) add("y", patch.y);
        if (patch.z !== undefined) add("z", patch.z);
        if (patch.dimension !== undefined) add("dimension", patch.dimension);
        if (patch.importance !== undefined) add("importance", patch.importance);
        if (patch.source !== undefined) add("source", patch.source);
        if (patch.confidence !== undefined) add("confidence", patch.confidence);
        if (patch.createdAt !== undefined) add("created_at", patch.createdAt);
        if (patch.lastUsedAt !== undefined) add("last_used_at", patch.lastUsedAt);
        if (patch.archived !== undefined) add("archived", patch.archived ? 1 : 0);
        if (sets.length === 0) return;
        const res = db.prepare(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
        if (Number(res.changes) === 0) throw new Error(`memory not found: ${id}`);
      }),
    async byId(id) {
      const r = db.prepare(`SELECT ${MEM_COLS} FROM memories WHERE id = ?`).get(id) as
        | unknown
        | undefined;
      return r === undefined ? null : mapMemory(r as DbMemory);
    },
    async search(q: MemorySearchQuery) {
      const k = q.k ?? 20;
      const conds: string[] = [];
      const vals: DbVal[] = [];
      const match = q.text !== undefined ? buildFtsMatch(q.text) : null;
      let sql: string;
      if (match !== null) {
        sql = `SELECT m.* FROM memories_fts JOIN memories m ON m.mem_rowid = memories_fts.rowid
               WHERE memories_fts MATCH ?`;
        vals.push(match);
      } else {
        // text 为空/无有效 token：走结构化过滤
        sql = "SELECT m.* FROM memories m WHERE 1 = 1";
      }
      if (!(q.includeArchived ?? false)) conds.push("m.archived = 0");
      if (q.type !== undefined && q.type.length > 0) {
        conds.push(`m.type IN (${q.type.map(() => "?").join(", ")})`);
        vals.push(...q.type);
      }
      if (q.minImportance !== undefined) {
        conds.push("m.importance >= ?");
        vals.push(q.minImportance);
      }
      if (q.near !== undefined && q.radius !== undefined) {
        conds.push(
          "m.x IS NOT NULL AND m.z IS NOT NULL AND ((m.x - ?) * (m.x - ?) + (m.z - ?) * (m.z - ?)) <= ?",
        );
        vals.push(q.near.x, q.near.x, q.near.z, q.near.z, q.radius * q.radius);
      }
      for (const kw of q.keywords ?? []) {
        conds.push("(instr(m.content, ?) > 0 OR instr(m.entities_json, ?) > 0)");
        vals.push(kw, kw);
      }
      if (conds.length > 0) sql += " AND " + conds.join(" AND ");
      sql += " ORDER BY m.importance DESC, m.last_used_at DESC, m.created_at DESC, m.id ASC LIMIT ?";
      vals.push(k);
      const rows = db.prepare(sql).all(...vals) as unknown as DbMemory[];
      return rows.map(mapMemory);
    },
    touch: (id, ts) =>
      h.write("memories.touch", () => {
        db.prepare("UPDATE memories SET last_used_at = ? WHERE id = ?").run(ts, id);
      }),
    archive: (id) =>
      h.write("memories.archive", () => {
        db.prepare("UPDATE memories SET archived = 1 WHERE id = ?").run(id);
      }),
    delete: (id) =>
      h.write("memories.delete", () => {
        db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      }),
    async count() {
      const r = db.prepare("SELECT COUNT(*) AS n FROM memories").get() as unknown as { n: number };
      return r.n;
    },
  };
}

interface DbCheckpoint {
  id: string;
  schema_version: number;
  blob_json: string;
  ts: number;
}

function mapCheckpoint(r: DbCheckpoint): CheckpointRow {
  return { id: r.id, schemaVersion: r.schema_version, blobJson: r.blob_json, ts: r.ts };
}

function makeCheckpointRepo(h: SqliteHandle): CheckpointRepo {
  const { db } = h;
  return {
    save: (row, keepN) =>
      h.write("checkpoints.save", () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("INSERT INTO checkpoints (id, schema_version, blob_json, ts) VALUES (?, ?, ?, ?)").run(
            row.id,
            row.schemaVersion,
            row.blobJson,
            row.ts,
          );
          if (keepN !== undefined) {
            db.prepare(
              "DELETE FROM checkpoints WHERE id NOT IN (SELECT id FROM checkpoints ORDER BY ts DESC, rowid DESC LIMIT ?)",
            ).run(keepN);
          }
          db.exec("COMMIT");
        } catch (e) {
          safeRollback(db);
          throw e;
        }
      }),
    async latest() {
      const r = db
        .prepare("SELECT id, schema_version, blob_json, ts FROM checkpoints ORDER BY ts DESC, rowid DESC LIMIT 1")
        .get() as unknown | undefined;
      return r === undefined ? null : mapCheckpoint(r as DbCheckpoint);
    },
    async list(n) {
      const rows = db
        .prepare("SELECT id, schema_version, blob_json, ts FROM checkpoints ORDER BY ts DESC, rowid DESC LIMIT ?")
        .all(n) as unknown as DbCheckpoint[];
      return rows.map(mapCheckpoint);
    },
  };
}

interface DbEventLog {
  id: string;
  type: string;
  payload_json: string;
  corr_id: string | null;
  ts: number;
}

function mapEventLog(r: DbEventLog): EventLogRow {
  return {
    id: r.id,
    type: r.type,
    payloadJson: r.payload_json,
    ts: r.ts,
    ...(r.corr_id !== null ? { corrId: r.corr_id } : {}),
  };
}

function makeEventLogRepo(h: SqliteHandle): EventLogRepo {
  const { db } = h;
  return {
    append: (row) =>
      h.write("eventLog.append", () => {
        db.prepare("INSERT INTO event_log (id, type, payload_json, corr_id, ts) VALUES (?, ?, ?, ?, ?)").run(
          row.id,
          row.type,
          row.payloadJson,
          row.corrId ?? null,
          row.ts,
        );
      }),
    async listSince(ts, limit) {
      const rows = db
        .prepare("SELECT id, type, payload_json, corr_id, ts FROM event_log WHERE ts >= ? ORDER BY ts ASC, rowid ASC LIMIT ?")
        .all(ts, limit) as unknown as DbEventLog[];
      return rows.map(mapEventLog);
    },
    rotate: (maxRows) =>
      h.write("eventLog.rotate", () => {
        const res = db
          .prepare(
            "DELETE FROM event_log WHERE rowid NOT IN (SELECT rowid FROM event_log ORDER BY ts DESC, rowid DESC LIMIT ?)",
          )
          .run(maxRows);
        return Number(res.changes);
      }),
  };
}

interface DbSkillJournal {
  id: string;
  skill: string;
  args_json: string;
  status: string;
  reason_json: string | null;
  corr_id: string | null;
  ts: number;
}

function mapSkillJournal(r: DbSkillJournal): SkillJournalRow {
  return {
    id: r.id,
    skill: r.skill,
    argsJson: r.args_json,
    status: r.status as SkillJournalRow["status"],
    ts: r.ts,
    ...(r.reason_json !== null ? { reasonJson: r.reason_json } : {}),
    ...(r.corr_id !== null ? { corrId: r.corr_id } : {}),
  };
}

function makeSkillJournalRepo(h: SqliteHandle): SkillJournalRepo {
  const { db } = h;
  return {
    append: (row) =>
      h.write("skillJournal.append", () => {
        db.prepare(
          "INSERT INTO skill_journal (id, skill, args_json, status, reason_json, corr_id, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(row.id, row.skill, row.argsJson, row.status, row.reasonJson ?? null, row.corrId ?? null, row.ts);
      }),
    async latest(n) {
      const rows = db
        .prepare(
          "SELECT id, skill, args_json, status, reason_json, corr_id, ts FROM skill_journal ORDER BY ts DESC, rowid DESC LIMIT ?",
        )
        .all(n) as unknown as DbSkillJournal[];
      return rows.map(mapSkillJournal);
    },
  };
}

function makeInventorySnapRepo(h: SqliteHandle): InventorySnapRepo {
  const { db } = h;
  return {
    save: (ts, items) =>
      h.write("inventorySnaps.save", () => {
        db.prepare("INSERT INTO inventory_snaps (ts, items_json) VALUES (?, ?)").run(
          ts,
          JSON.stringify(items),
        );
      }),
    async latest() {
      const r = db
        .prepare("SELECT ts, items_json FROM inventory_snaps ORDER BY ts DESC, id DESC LIMIT 1")
        .get() as unknown as { ts: number; items_json: string } | undefined;
      return r === undefined ? null : { ts: r.ts, items: JSON.parse(r.items_json) as ItemStack[] };
    },
  };
}

// ── 打开入口 ──────────────────────────────────────────

export async function openPlayerStores(dir: string, opts?: OpenStoresOptions): Promise<PlayerStores> {
  const h = openDatabase(join(dir, "player.db"), PLAYER_MIGRATIONS, opts?.faults);
  return {
    kv: makeSqliteKv(h),
    goals: makeGoalRepo(h),
    memories: makeMemoryRepo(h),
    checkpoints: makeCheckpointRepo(h),
    eventLog: makeEventLogRepo(h),
    skillJournal: makeSkillJournalRepo(h),
    inventorySnaps: makeInventorySnapRepo(h),
    backupTo: h.backupTo,
    close: h.close,
  };
}
