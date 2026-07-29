/**
 * InMemory 假实现：纯 JS Map/数组实现同一仓储契约（测试/混沌注入用，docs/12.2）。
 * 过滤/排序语义与 SQLite 实现对齐；全文检索退化为子串 includes 匹配（分词后无有效 token 时
 * 与 SQLite 一致走结构化过滤）。backupTo 落 JSON 快照文件。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { err, ok, toDomainError } from "@voxmind/core";
import type { ItemStack, Result } from "@voxmind/core";
import type {
  AuditRepo,
  AuditRow,
  CheckpointRepo,
  CheckpointRow,
  ControlStores,
  CostRepo,
  CostRow,
  DecisionTraceRepo,
  DecisionTraceRow,
  EventLogRepo,
  EventLogRow,
  FaultInjector,
  GoalNodeRow,
  GoalRepo,
  IKvStore,
  InventorySnapRepo,
  MemoryRepo,
  MemoryRow,
  OpenStoresOptions,
  PlayerRepo,
  PlayerRow,
  PlayerStores,
  SkillJournalRepo,
  SkillJournalRow,
} from "./contracts";
import { ftsTokenize } from "./fts";

type WriteFn = <T>(op: string, fn: () => T) => Promise<T>;

const clone = <T>(v: T): T => structuredClone(v);

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function makeWrite(faults: FaultInjector | undefined): WriteFn {
  return async (op, fn) => {
    faults?.beforeWrite?.(op);
    return fn();
  };
}

/** 与 SQLite kv 表同语义：值经 JSON 序列化往返（防止对象别名泄漏）。 */
function makeMemKv(write: WriteFn): { store: IKvStore; dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  const store: IKvStore = {
    async get<T>(key: string): Promise<T | null> {
      const v = map.get(key);
      return v === undefined ? null : (JSON.parse(v) as T);
    },
    set: <T>(key: string, value: T) =>
      write("kv.set", () => {
        map.set(key, JSON.stringify(value));
      }),
    del: (key: string) =>
      write("kv.del", () => {
        map.delete(key);
      }),
  };
  return { store, dump: () => Object.fromEntries(map) };
}

interface Entry<T> {
  row: T;
  rowid: number;
}

// ── PlayerStores ─────────────────────────────────────

export function createInMemoryPlayerStores(opts?: OpenStoresOptions): PlayerStores {
  const faults = opts?.faults;
  const write = makeWrite(faults);
  const kv = makeMemKv(write);

  // goals
  let goals = new Map<string, GoalNodeRow>();
  const goalRepo: GoalRepo = {
    upsert: (node) =>
      write("goals.upsert", () => {
        goals.set(node.id, clone(node));
      }),
    async byId(id) {
      const r = goals.get(id);
      return r === undefined ? null : clone(r);
    },
    async tree() {
      return [...goals.values()]
        .sort((a, b) => a.ord - b.ord || a.ts - b.ts || cmpStr(a.id, b.id))
        .map((n) => clone(n));
    },
    updateStatus: (id, status, lastError) =>
      write("goals.updateStatus", () => {
        const r = goals.get(id);
        if (r === undefined) return;
        r.status = status;
        if (lastError !== undefined) r.lastError = lastError;
      }),
    bumpAttempts: (id) =>
      write("goals.bumpAttempts", () => {
        const r = goals.get(id);
        if (r === undefined) throw new Error(`goal not found: ${id}`);
        r.attempts += 1;
        return r.attempts;
      }),
    replaceAll: (nodes) =>
      write("goals.replaceAll", () => {
        // 先整树构建校验，成功后原子替换（与 SQLite 事务语义对齐；重复 id 对齐主键冲突）
        const next = new Map<string, GoalNodeRow>();
        for (const n of nodes) {
          if (next.has(n.id)) throw new Error(`UNIQUE constraint failed: goal_nodes.id (${n.id})`);
          next.set(n.id, clone(n));
        }
        goals = next;
      }),
  };

  // memories
  const mems = new Map<string, MemoryRow>();
  const memoryRepo: MemoryRepo = {
    insert: (row) =>
      write("memories.insert", () => {
        if (mems.has(row.id)) throw new Error(`UNIQUE constraint failed: memories.id (${row.id})`);
        mems.set(row.id, clone(row));
      }),
    update: (id, patch) =>
      write("memories.update", () => {
        const row = mems.get(id);
        if (row === undefined) throw new Error(`memory not found: ${id}`);
        const next = { ...row };
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined) (next as Record<string, unknown>)[k] = v;
        }
        mems.set(id, clone(next));
      }),
    async byId(id) {
      const r = mems.get(id);
      return r === undefined ? null : clone(r);
    },
    async search(q) {
      const k = q.k ?? 20;
      let rows = [...mems.values()];
      if (!(q.includeArchived ?? false)) rows = rows.filter((r) => !r.archived);
      const text = q.text;
      if (text !== undefined && ftsTokenize(text) !== "") {
        rows = rows.filter((r) => r.content.includes(text));
      }
      for (const kw of q.keywords ?? []) {
        rows = rows.filter((r) => r.content.includes(kw) || JSON.stringify(r.entities).includes(kw));
      }
      if (q.type !== undefined && q.type.length > 0) {
        const set = new Set<string>(q.type);
        rows = rows.filter((r) => set.has(r.type));
      }
      const minImp = q.minImportance;
      if (minImp !== undefined) rows = rows.filter((r) => r.importance >= minImp);
      const near = q.near;
      const radius = q.radius;
      if (near !== undefined && radius !== undefined) {
        rows = rows.filter(
          (r) =>
            r.x !== undefined &&
            r.z !== undefined &&
            (r.x - near.x) * (r.x - near.x) + (r.z - near.z) * (r.z - near.z) <= radius * radius,
        );
      }
      return rows
        .sort(
          (a, b) =>
            b.importance - a.importance ||
            b.lastUsedAt - a.lastUsedAt ||
            b.createdAt - a.createdAt ||
            cmpStr(a.id, b.id),
        )
        .slice(0, k)
        .map((r) => clone(r));
    },
    touch: (id, ts) =>
      write("memories.touch", () => {
        const r = mems.get(id);
        if (r !== undefined) r.lastUsedAt = ts;
      }),
    archive: (id) =>
      write("memories.archive", () => {
        const r = mems.get(id);
        if (r !== undefined) r.archived = true;
      }),
    delete: (id) =>
      write("memories.delete", () => {
        mems.delete(id);
      }),
    async count() {
      return mems.size;
    },
  };

  // checkpoints
  let cpSeq = 0;
  let cps: Entry<CheckpointRow>[] = [];
  const cpSorted = (): Entry<CheckpointRow>[] =>
    [...cps].sort((a, b) => b.row.ts - a.row.ts || b.rowid - a.rowid);
  const checkpointRepo: CheckpointRepo = {
    save: (row, keepN) =>
      write("checkpoints.save", () => {
        if (cps.some((e) => e.row.id === row.id)) {
          throw new Error(`UNIQUE constraint failed: checkpoints.id (${row.id})`);
        }
        cps.push({ row: clone(row), rowid: ++cpSeq });
        if (keepN !== undefined) {
          const keep = new Set(cpSorted().slice(0, keepN).map((e) => e.rowid));
          cps = cps.filter((e) => keep.has(e.rowid));
        }
      }),
    async latest() {
      const e = cpSorted()[0];
      return e === undefined ? null : clone(e.row);
    },
    async list(n) {
      return cpSorted().slice(0, n).map((e) => clone(e.row));
    },
  };

  // event log
  let evSeq = 0;
  let events: Entry<EventLogRow>[] = [];
  const evIds = new Set<string>();
  const eventLogRepo: EventLogRepo = {
    append: (row) =>
      write("eventLog.append", () => {
        if (evIds.has(row.id)) throw new Error(`UNIQUE constraint failed: event_log.id (${row.id})`);
        evIds.add(row.id);
        events.push({ row: clone(row), rowid: ++evSeq });
      }),
    async listSince(ts, limit) {
      return [...events]
        .filter((e) => e.row.ts >= ts)
        .sort((a, b) => a.row.ts - b.row.ts || a.rowid - b.rowid)
        .slice(0, limit)
        .map((e) => clone(e.row));
    },
    rotate: (maxRows) =>
      write("eventLog.rotate", () => {
        if (events.length <= maxRows) return 0;
        const keep = new Set(
          [...events]
            .sort((a, b) => b.row.ts - a.row.ts || b.rowid - a.rowid)
            .slice(0, maxRows)
            .map((e) => e.rowid),
        );
        const removed = events.length - keep.size;
        events = events.filter((e) => {
          if (keep.has(e.rowid)) return true;
          evIds.delete(e.row.id);
          return false;
        });
        return removed;
      }),
  };

  // skill journal
  let sjSeq = 0;
  const journal: Entry<SkillJournalRow>[] = [];
  const sjIds = new Set<string>();
  const skillJournalRepo: SkillJournalRepo = {
    append: (row) =>
      write("skillJournal.append", () => {
        if (sjIds.has(row.id)) throw new Error(`UNIQUE constraint failed: skill_journal.id (${row.id})`);
        sjIds.add(row.id);
        journal.push({ row: clone(row), rowid: ++sjSeq });
      }),
    async latest(n) {
      return [...journal]
        .sort((a, b) => b.row.ts - a.row.ts || b.rowid - a.rowid)
        .slice(0, n)
        .map((e) => clone(e.row));
    },
  };

  // inventory snaps
  let snapSeq = 0;
  const snaps: Array<{ ts: number; items: ItemStack[]; rowid: number }> = [];
  const inventorySnapRepo: InventorySnapRepo = {
    save: (ts, items) =>
      write("inventorySnaps.save", () => {
        snaps.push({ ts, items: clone(items), rowid: ++snapSeq });
      }),
    async latest() {
      const e = [...snaps].sort((a, b) => b.ts - a.ts || b.rowid - a.rowid)[0];
      return e === undefined ? null : { ts: e.ts, items: clone(e.items) };
    },
  };

  const backupTo = async (filePath: string): Promise<Result<void>> => {
    try {
      faults?.beforeWrite?.("backupTo");
      mkdirSync(dirname(filePath), { recursive: true });
      const snapshot = {
        kind: "voxmind-inmemory-player-backup",
        goals: [...goals.values()],
        memories: [...mems.values()],
        checkpoints: cps.map((e) => e.row),
        eventLog: events.map((e) => e.row),
        skillJournal: journal.map((e) => e.row),
        inventorySnaps: snaps.map((e) => ({ ts: e.ts, items: e.items })),
        kv: kv.dump(),
      };
      writeFileSync(filePath, JSON.stringify(snapshot), "utf8");
      return ok(undefined);
    } catch (e) {
      return err(toDomainError(e, "persistence.backup_failed"));
    }
  };

  return {
    kv: kv.store,
    goals: goalRepo,
    memories: memoryRepo,
    checkpoints: checkpointRepo,
    eventLog: eventLogRepo,
    skillJournal: skillJournalRepo,
    inventorySnaps: inventorySnapRepo,
    backupTo,
    async close() {
      // InMemory 无资源需要释放
    },
  };
}

// ── ControlStores ────────────────────────────────────

export function createInMemoryControlStores(opts?: OpenStoresOptions): ControlStores {
  const faults = opts?.faults;
  const write = makeWrite(faults);
  const kv = makeMemKv(write);

  // players
  const players = new Map<string, PlayerRow>();
  const playerRepo: PlayerRepo = {
    create: (row) =>
      write("players.create", () => {
        if (players.has(row.id)) throw new Error(`UNIQUE constraint failed: players.id (${row.id})`);
        players.set(row.id, clone(row));
      }),
    async byId(id) {
      const r = players.get(id);
      return r === undefined ? null : clone(r);
    },
    async list() {
      return [...players.values()]
        .sort((a, b) => a.createdAt - b.createdAt || cmpStr(a.id, b.id))
        .map((r) => clone(r));
    },
    updateStatus: (id, status) =>
      write("players.updateStatus", () => {
        const r = players.get(id);
        if (r !== undefined) r.status = status;
      }),
    updateSettings: (id, update) =>
      write("players.updateSettings", () => {
        const r = players.get(id);
        if (r !== undefined) {
          r.serverRef = update.serverRef;
          r.personaJson = update.personaJson;
          r.lang = update.lang;
          r.configOverridesJson = update.configOverridesJson;
        }
      }),
    updateConfig: (id, configOverridesJson) =>
      write("players.updateConfig", () => {
        const r = players.get(id);
        if (r !== undefined) r.configOverridesJson = configOverridesJson;
      }),
    updatePersona: (id, personaJson, lang) =>
      write("players.updatePersona", () => {
        const r = players.get(id);
        if (r !== undefined) {
          r.personaJson = personaJson;
          r.lang = lang;
        }
      }),
    delete: (id) =>
      write("players.delete", () => {
        players.delete(id);
      }),
  };

  // audit
  let auditSeq = 0;
  const audits: Entry<AuditRow>[] = [];
  const auditIds = new Set<string>();
  const auditRepo: AuditRepo = {
    append: (row) =>
      write("audit.append", () => {
        if (auditIds.has(row.id)) throw new Error(`UNIQUE constraint failed: audit.id (${row.id})`);
        auditIds.add(row.id);
        audits.push({ row: clone(row), rowid: ++auditSeq });
      }),
    async list(q) {
      let rows = [...audits];
      const pid = q.playerId;
      if (pid !== undefined) rows = rows.filter((e) => e.row.playerId === pid);
      return rows
        .sort((a, b) => b.row.ts - a.row.ts || b.rowid - a.rowid)
        .slice(0, q.limit)
        .map((e) => clone(e.row));
    },
  };

  // costs
  let costSeq = 0;
  const costs: Entry<CostRow>[] = [];
  const costIds = new Set<string>();
  const costRepo: CostRepo = {
    append: (row) =>
      write("costs.append", () => {
        if (costIds.has(row.id)) throw new Error(`UNIQUE constraint failed: costs.id (${row.id})`);
        costIds.add(row.id);
        costs.push({ row: clone(row), rowid: ++costSeq });
      }),
    async sumSince(playerId, sinceTs) {
      let inTok = 0;
      let cachedTok = 0;
      let outTok = 0;
      let usd = 0;
      let usdKnown = true;
      for (const { row } of costs) {
        if (row.playerId !== playerId || row.ts < sinceTs) continue;
        inTok += row.inTok;
        cachedTok += row.cachedTok;
        outTok += row.outTok;
        if (row.usd === undefined) usdKnown = false;
        else usd += row.usd;
      }
      return { inTok, cachedTok, outTok, usd, usdKnown };
    },
    async list(q) {
      let rows = [...costs];
      const pid = q.playerId;
      if (pid !== undefined) rows = rows.filter((e) => e.row.playerId === pid);
      const since = q.sinceTs;
      if (since !== undefined) rows = rows.filter((e) => e.row.ts >= since);
      return rows
        .sort((a, b) => b.row.ts - a.row.ts || b.rowid - a.rowid)
        .slice(0, q.limit)
        .map((e) => clone(e.row));
    },
  };

  // decision traces（按 playerId 分桶，桶内按 seq 升序）
  const traces = new Map<string, DecisionTraceRow[]>();
  const traceIds = new Set<string>();
  const traceRepo: DecisionTraceRepo = {
    append: (row, limit) =>
      write("decisionTraces.append", () => {
        if (traceIds.has(row.id)) {
          throw new Error(`UNIQUE constraint failed: decision_traces.id (${row.id})`);
        }
        const arr = traces.get(row.playerId) ?? [];
        const seq = (arr.at(-1)?.seq ?? 0) + 1;
        const full: DecisionTraceRow = { ...clone(row), seq };
        const kept: DecisionTraceRow[] = [];
        for (const r of [...arr, full]) {
          if (r.seq > seq - limit) kept.push(r);
          else traceIds.delete(r.id);
        }
        traceIds.add(row.id);
        traces.set(row.playerId, kept);
        return seq;
      }),
    async listSummaries(playerId, o) {
      let arr = traces.get(playerId) ?? [];
      const before = o.beforeSeq;
      if (before !== undefined) arr = arr.filter((r) => r.seq < before);
      return [...arr]
        .sort((a, b) => b.seq - a.seq)
        .slice(0, o.limit)
        .map((r) => {
          const { detailJson: _detail, ...rest } = r;
          return clone(rest);
        });
    },
    async detail(playerId, id) {
      const r = (traces.get(playerId) ?? []).find((t) => t.id === id);
      return r === undefined ? null : clone(r);
    },
    async count(playerId) {
      return (traces.get(playerId) ?? []).length;
    },
  };

  const backupTo = async (filePath: string): Promise<Result<void>> => {
    try {
      faults?.beforeWrite?.("backupTo");
      mkdirSync(dirname(filePath), { recursive: true });
      const snapshot = {
        kind: "voxmind-inmemory-control-backup",
        players: [...players.values()],
        audit: audits.map((e) => e.row),
        costs: costs.map((e) => e.row),
        decisionTraces: [...traces.values()].flat(),
        kv: kv.dump(),
      };
      writeFileSync(filePath, JSON.stringify(snapshot), "utf8");
      return ok(undefined);
    } catch (e) {
      return err(toDomainError(e, "persistence.backup_failed"));
    }
  };

  return {
    players: playerRepo,
    audit: auditRepo,
    costs: costRepo,
    decisionTraces: traceRepo,
    kv: kv.store,
    backupTo,
    async close() {
      // InMemory 无资源需要释放
    },
  };
}
