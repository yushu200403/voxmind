/**
 * 迁移器：schema_version 表 + 顺序 SQL 迁移（docs/12.2）。
 * 每个版本的 SQL 在单独事务中执行；失败回滚并抛出（启动失败优于半迁移状态）。
 * @doc docs/12-persistence-config.md#123-数据-schema核心表示意
 */
import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  sql: string;
}

/** 每玩家库 v1：goal_nodes / memories(+FTS5 外部内容表) / checkpoints / event_log / skill_journal / inventory_snaps / kv。 */
export const PLAYER_MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE TABLE goal_nodes (
  id               TEXT PRIMARY KEY,
  parent_id        TEXT,
  kind             TEXT NOT NULL,
  "desc"           TEXT NOT NULL,
  success_criteria TEXT,
  status           TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  ord              INTEGER NOT NULL,
  ts               INTEGER NOT NULL
);
CREATE INDEX idx_goal_nodes_parent_status ON goal_nodes (parent_id, status);

-- mem_rowid 显式 INTEGER PRIMARY KEY：保证 rowid 稳定（VACUUM 不重排），FTS 外部内容表以其为 content_rowid。
CREATE TABLE memories (
  mem_rowid    INTEGER PRIMARY KEY,
  id           TEXT NOT NULL UNIQUE,
  type         TEXT NOT NULL,
  content      TEXT NOT NULL,
  content_tok  TEXT NOT NULL,
  entities_json TEXT NOT NULL,
  x            REAL,
  y            REAL,
  z            REAL,
  dimension    TEXT,
  importance   REAL NOT NULL,
  source       TEXT NOT NULL,
  confidence   REAL NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  archived     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memories_type_importance ON memories (type, importance);
CREATE INDEX idx_memories_xz ON memories (x, z, dimension);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  content_tok,
  content='memories',
  content_rowid='mem_rowid'
);

CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (rowid, content_tok) VALUES (new.mem_rowid, new.content_tok);
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content_tok) VALUES ('delete', old.mem_rowid, old.content_tok);
END;
CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content_tok) VALUES ('delete', old.mem_rowid, old.content_tok);
  INSERT INTO memories_fts (rowid, content_tok) VALUES (new.mem_rowid, new.content_tok);
END;

CREATE TABLE checkpoints (
  id             TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  blob_json      TEXT NOT NULL,
  ts             INTEGER NOT NULL
);
CREATE INDEX idx_checkpoints_ts ON checkpoints (ts);

CREATE TABLE event_log (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  corr_id      TEXT,
  ts           INTEGER NOT NULL
);
CREATE INDEX idx_event_log_ts ON event_log (ts);

CREATE TABLE skill_journal (
  id          TEXT PRIMARY KEY,
  skill       TEXT NOT NULL,
  args_json   TEXT NOT NULL,
  status      TEXT NOT NULL,
  reason_json TEXT,
  corr_id     TEXT,
  ts          INTEGER NOT NULL
);
CREATE INDEX idx_skill_journal_ts ON skill_journal (ts);

CREATE TABLE inventory_snaps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  items_json TEXT NOT NULL
);
CREATE INDEX idx_inventory_snaps_ts ON inventory_snaps (ts);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE goal_nodes ADD COLUMN success_predicate_json TEXT;
`,
  },
];

/** 控制面库 v1：players / audit / costs / decision_traces / kv。 */
export const CONTROL_MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE TABLE players (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  mode                  TEXT NOT NULL,
  server_ref            TEXT NOT NULL,
  persona_json          TEXT NOT NULL,
  lang                  TEXT NOT NULL,
  config_overrides_json TEXT NOT NULL,
  status                TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE audit (
  id          TEXT PRIMARY KEY,
  player_id   TEXT,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  ts          INTEGER NOT NULL
);
CREATE INDEX idx_audit_player_ts ON audit (player_id, ts);
CREATE INDEX idx_audit_ts ON audit (ts);

CREATE TABLE costs (
  id          TEXT PRIMARY KEY,
  player_id   TEXT NOT NULL,
  agent       TEXT NOT NULL,
  adapter     TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  model       TEXT NOT NULL,
  in_tok      INTEGER NOT NULL,
  cached_tok  INTEGER NOT NULL,
  out_tok     INTEGER NOT NULL,
  usd         REAL,
  ts          INTEGER NOT NULL
);
CREATE INDEX idx_costs_player_ts ON costs (player_id, ts);

CREATE TABLE decision_traces (
  id           TEXT PRIMARY KEY,
  player_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  detail_json  TEXT NOT NULL,
  corr_id      TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE (player_id, seq)
);
`,
  },
];

/** 应用未执行的迁移（按 version 升序，每个版本独立事务）。 */
export function migrate(db: DatabaseSync, migrations: Migration[]): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as
    | { v: number | null }
    | undefined;
  const current = row?.v ?? 0;
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (const m of ordered) {
    if (m.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(m.version);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 错误已触发 SQLite 自动回滚（事务不再活跃）——忽略
      }
      throw e;
    }
  }
}
