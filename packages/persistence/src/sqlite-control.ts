/**
 * 控制面 SQLite 存储：players / audit / costs / decision_traces / kv。
 * decisionTraces.append：BEGIN IMMEDIATE → seq=max+1 → INSERT → 同事务淘汰 seq <= seq-limit → COMMIT（docs/12.3 [必须]）。
 * @doc docs/12-persistence-config.md#123-数据-schema核心表示意
 */
import type {
  AuditRepo,
  AuditRow,
  ControlStores,
  CostRepo,
  CostRow,
  DecisionTraceRepo,
  DecisionTraceRow,
  OpenStoresOptions,
  PlayerRepo,
  PlayerRow,
} from "./contracts";
import { CONTROL_MIGRATIONS } from "./migrations";
import type { SqliteHandle } from "./sqlite-util";
import { makeSqliteKv, openDatabase, safeRollback } from "./sqlite-util";

// ── 行映射 ────────────────────────────────────────────

interface DbPlayer {
  id: string;
  name: string;
  mode: string;
  server_ref: string;
  persona_json: string;
  lang: string;
  config_overrides_json: string;
  status: string;
  created_at: number;
}

function mapPlayer(r: DbPlayer): PlayerRow {
  return {
    id: r.id,
    name: r.name,
    mode: r.mode as PlayerRow["mode"],
    serverRef: r.server_ref,
    personaJson: r.persona_json,
    lang: r.lang,
    configOverridesJson: r.config_overrides_json,
    status: r.status as PlayerRow["status"],
    createdAt: r.created_at,
  };
}

interface DbAudit {
  id: string;
  player_id: string | null;
  actor: string;
  action: string;
  detail_json: string;
  ts: number;
}

function mapAudit(r: DbAudit): AuditRow {
  return {
    id: r.id,
    actor: r.actor,
    action: r.action,
    detailJson: r.detail_json,
    ts: r.ts,
    ...(r.player_id !== null ? { playerId: r.player_id } : {}),
  };
}

interface DbCost {
  id: string;
  player_id: string;
  agent: string;
  adapter: string;
  endpoint_id: string;
  model: string;
  in_tok: number;
  cached_tok: number;
  out_tok: number;
  usd: number | null;
  ts: number;
}

function mapCost(r: DbCost): CostRow {
  return {
    id: r.id,
    playerId: r.player_id,
    agent: r.agent,
    adapter: r.adapter,
    endpointId: r.endpoint_id,
    model: r.model,
    inTok: r.in_tok,
    cachedTok: r.cached_tok,
    outTok: r.out_tok,
    ts: r.ts,
    ...(r.usd !== null ? { usd: r.usd } : {}),
  };
}

interface DbTrace {
  id: string;
  player_id: string;
  seq: number;
  summary_json: string;
  detail_json: string;
  corr_id: string | null;
  created_at: number;
}

function mapTrace(r: DbTrace): DecisionTraceRow {
  return {
    id: r.id,
    playerId: r.player_id,
    seq: r.seq,
    summaryJson: r.summary_json,
    detailJson: r.detail_json,
    createdAt: r.created_at,
    ...(r.corr_id !== null ? { corrId: r.corr_id } : {}),
  };
}

// ── 仓储实现 ──────────────────────────────────────────

function makePlayerRepo(h: SqliteHandle): PlayerRepo {
  const { db } = h;
  return {
    create: (row) =>
      h.write("players.create", () => {
        db.prepare(
          `INSERT INTO players (id, name, mode, server_ref, persona_json, lang, config_overrides_json, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.name,
          row.mode,
          row.serverRef,
          row.personaJson,
          row.lang,
          row.configOverridesJson,
          row.status,
          row.createdAt,
        );
      }),
    async byId(id) {
      const r = db.prepare("SELECT * FROM players WHERE id = ?").get(id) as unknown | undefined;
      return r === undefined ? null : mapPlayer(r as DbPlayer);
    },
    async list() {
      const rows = db
        .prepare("SELECT * FROM players ORDER BY created_at ASC, id ASC")
        .all() as unknown as DbPlayer[];
      return rows.map(mapPlayer);
    },
    updateStatus: (id, status) =>
      h.write("players.updateStatus", () => {
        db.prepare("UPDATE players SET status = ? WHERE id = ?").run(status, id);
      }),
    updateSettings: (id, update) =>
      h.write("players.updateSettings", () => {
        db.prepare(
          `UPDATE players
           SET server_ref = ?, persona_json = ?, lang = ?, config_overrides_json = ?
           WHERE id = ?`,
        ).run(
          update.serverRef,
          update.personaJson,
          update.lang,
          update.configOverridesJson,
          id,
        );
      }),
    updateConfig: (id, configOverridesJson) =>
      h.write("players.updateConfig", () => {
        db.prepare("UPDATE players SET config_overrides_json = ? WHERE id = ?").run(
          configOverridesJson,
          id,
        );
      }),
    updatePersona: (id, personaJson, lang) =>
      h.write("players.updatePersona", () => {
        db.prepare("UPDATE players SET persona_json = ?, lang = ? WHERE id = ?").run(personaJson, lang, id);
      }),
    delete: (id) =>
      h.write("players.delete", () => {
        db.prepare("DELETE FROM players WHERE id = ?").run(id);
      }),
  };
}

function makeAuditRepo(h: SqliteHandle): AuditRepo {
  const { db } = h;
  return {
    append: (row) =>
      h.write("audit.append", () => {
        db.prepare("INSERT INTO audit (id, player_id, actor, action, detail_json, ts) VALUES (?, ?, ?, ?, ?, ?)").run(
          row.id,
          row.playerId ?? null,
          row.actor,
          row.action,
          row.detailJson,
          row.ts,
        );
      }),
    async list(q) {
      const rows = (
        q.playerId !== undefined
          ? db
              .prepare("SELECT * FROM audit WHERE player_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?")
              .all(q.playerId, q.limit)
          : db.prepare("SELECT * FROM audit ORDER BY ts DESC, rowid DESC LIMIT ?").all(q.limit)
      ) as unknown as DbAudit[];
      return rows.map(mapAudit);
    },
  };
}

function makeCostRepo(h: SqliteHandle): CostRepo {
  const { db } = h;
  return {
    append: (row) =>
      h.write("costs.append", () => {
        db.prepare(
          `INSERT INTO costs (id, player_id, agent, adapter, endpoint_id, model, in_tok, cached_tok, out_tok, usd, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.playerId,
          row.agent,
          row.adapter,
          row.endpointId,
          row.model,
          row.inTok,
          row.cachedTok,
          row.outTok,
          row.usd ?? null,
          row.ts,
        );
      }),
    async sumSince(playerId, sinceTs) {
      const r = db
        .prepare(
          `SELECT COALESCE(SUM(in_tok), 0) AS itok,
                  COALESCE(SUM(cached_tok), 0) AS ctok,
                  COALESCE(SUM(out_tok), 0) AS otok,
                  COALESCE(SUM(usd), 0.0) AS usd, COUNT(*) AS n, COUNT(usd) AS nusd
           FROM costs WHERE player_id = ? AND ts >= ?`,
        )
        .get(playerId, sinceTs) as unknown as {
        itok: number;
        ctok: number;
        otok: number;
        usd: number;
        n: number;
        nusd: number;
      };
      return {
        inTok: r.itok,
        cachedTok: r.ctok,
        outTok: r.otok,
        usd: r.usd,
        usdKnown: r.n === r.nusd,
      };
    },
    async list(q) {
      const conds: string[] = [];
      const vals: (string | number)[] = [];
      if (q.playerId !== undefined) {
        conds.push("player_id = ?");
        vals.push(q.playerId);
      }
      if (q.sinceTs !== undefined) {
        conds.push("ts >= ?");
        vals.push(q.sinceTs);
      }
      const where = conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "";
      vals.push(q.limit);
      const rows = db
        .prepare(`SELECT * FROM costs${where} ORDER BY ts DESC, rowid DESC LIMIT ?`)
        .all(...vals) as unknown as DbCost[];
      return rows.map(mapCost);
    },
  };
}

const TRACE_SUMMARY_COLS = "id, player_id, seq, summary_json, corr_id, created_at";

function makeDecisionTraceRepo(h: SqliteHandle): DecisionTraceRepo {
  const { db } = h;
  return {
    append: (row, limit) =>
      h.write("decisionTraces.append", () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const r = db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM decision_traces WHERE player_id = ?")
            .get(row.playerId) as unknown as { s: number };
          const seq = r.s + 1;
          db.prepare(
            `INSERT INTO decision_traces (id, player_id, seq, summary_json, detail_json, corr_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(row.id, row.playerId, seq, row.summaryJson, row.detailJson, row.corrId ?? null, row.createdAt);
          db.prepare("DELETE FROM decision_traces WHERE player_id = ? AND seq <= ?").run(
            row.playerId,
            seq - limit,
          );
          db.exec("COMMIT");
          return seq;
        } catch (e) {
          safeRollback(db);
          throw e;
        }
      }),
    async listSummaries(playerId, opts) {
      const rows = (
        opts.beforeSeq !== undefined
          ? db
              .prepare(
                `SELECT ${TRACE_SUMMARY_COLS} FROM decision_traces WHERE player_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
              )
              .all(playerId, opts.beforeSeq, opts.limit)
          : db
              .prepare(
                `SELECT ${TRACE_SUMMARY_COLS} FROM decision_traces WHERE player_id = ? ORDER BY seq DESC LIMIT ?`,
              )
              .all(playerId, opts.limit)
      ) as unknown as Array<Omit<DbTrace, "detail_json">>;
      return rows.map((r) => ({
        id: r.id,
        playerId: r.player_id,
        seq: r.seq,
        summaryJson: r.summary_json,
        createdAt: r.created_at,
        ...(r.corr_id !== null ? { corrId: r.corr_id } : {}),
      }));
    },
    async detail(playerId, id) {
      const r = db
        .prepare("SELECT * FROM decision_traces WHERE player_id = ? AND id = ?")
        .get(playerId, id) as unknown | undefined;
      return r === undefined ? null : mapTrace(r as DbTrace);
    },
    async count(playerId) {
      const r = db
        .prepare("SELECT COUNT(*) AS n FROM decision_traces WHERE player_id = ?")
        .get(playerId) as unknown as { n: number };
      return r.n;
    },
  };
}

// ── 打开入口 ──────────────────────────────────────────

export async function openControlStores(dbPath: string, opts?: OpenStoresOptions): Promise<ControlStores> {
  const h = openDatabase(dbPath, CONTROL_MIGRATIONS, opts?.faults);
  return {
    players: makePlayerRepo(h),
    audit: makeAuditRepo(h),
    costs: makeCostRepo(h),
    decisionTraces: makeDecisionTraceRepo(h),
    kv: makeSqliteKv(h),
    backupTo: h.backupTo,
    close: h.close,
  };
}
