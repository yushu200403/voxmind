/**
 * SQLite 公共设施：打开库（WAL + 迁移）、写队列封装、fault-injection、VACUUM INTO 备份、共用 KV 仓储。
 * node:sqlite 只允许出现在本包（docs/15.4 依赖铁律）。
 * @doc docs/12-persistence-config.md#122-存储抽象仓储接口
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { err, ok, toDomainError } from "@voxmind/core";
import type { Result } from "@voxmind/core";
import type { FaultInjector, IKvStore } from "./contracts";
import type { Migration } from "./migrations";
import { migrate } from "./migrations";
import { WriteQueue } from "./write-queue";

/** 绑定参数联合类型（node:sqlite 实测不接受 boolean/undefined，上游需转换为 0/1 与 null）。 */
export type DbVal = string | number | bigint | null;

export interface SqliteHandle {
  db: DatabaseSync;
  /** 写操作统一入口：faults.beforeWrite(op) → 写队列串行执行。 */
  write<T>(op: string, fn: () => T): Promise<T>;
  /** 在线备份：VACUUM INTO 一致快照（覆盖式；本机 Node 24.18.0 实测支持绑定参数）。 */
  backupTo(filePath: string): Promise<Result<void>>;
  close(): Promise<void>;
}

export function openDatabase(
  dbFile: string,
  migrations: Migration[],
  faults: FaultInjector | undefined,
): SqliteHandle {
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db, migrations);

  const queue = new WriteQueue();
  const write = <T>(op: string, fn: () => T): Promise<T> =>
    queue.run(() => {
      faults?.beforeWrite?.(op);
      return fn();
    });

  const backupTo = (filePath: string): Promise<Result<void>> =>
    queue.run(() => {
      try {
        faults?.beforeWrite?.("backupTo");
        mkdirSync(dirname(filePath), { recursive: true });
        // VACUUM INTO 要求目标文件不存在——覆盖式备份语义
        rmSync(filePath, { force: true });
        db.prepare("VACUUM INTO ?").run(filePath);
        return ok(undefined);
      } catch (e) {
        return err(toDomainError(e, "persistence.backup_failed"));
      }
    });

  const close = (): Promise<void> =>
    queue.run(() => {
      db.close();
    });

  return { db, write, backupTo, close };
}

/** 事务回滚；若错误已触发 SQLite 自动回滚（事务不再活跃）则忽略。 */
export function safeRollback(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // 事务不再活跃——无需处理
  }
}

/** kv 表仓储（player 库与控制面库同构）。 */
export function makeSqliteKv(h: SqliteHandle): IKvStore {
  const { db } = h;
  return {
    async get<T>(key: string): Promise<T | null> {
      const row = db.prepare("SELECT value_json FROM kv WHERE key = ?").get(key) as
        | { value_json: string }
        | undefined;
      return row === undefined ? null : (JSON.parse(row.value_json) as T);
    },
    set: <T>(key: string, value: T) =>
      h.write("kv.set", () => {
        db.prepare(
          "INSERT INTO kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        ).run(key, JSON.stringify(value));
      }),
    del: (key: string) =>
      h.write("kv.del", () => {
        db.prepare("DELETE FROM kv WHERE key = ?").run(key);
      }),
  };
}
