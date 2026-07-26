/**
 * 占位实现文件：Wave A 在此实现（node:sqlite + WAL + 迁移 + InMemory 假实现）。
 * 契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - SQLite 同步驱动包装为异步接口，内部写队列串行化（docs/12.2）；
 *  - 迁移器：schema_version 表 + 顺序执行 migrations/*.ts 导出的 SQL；
 *  - memories 表配 FTS5 外部内容表，写入用 ftsTokenize 预分词列；
 *  - fault-injection：所有写操作先过 FaultInjector.beforeWrite。
 */
import type {
  ControlStores,
  OpenStoresOptions,
  PlayerStores,
} from "./contracts";

export function openPlayerStores(_dir: string, _opts?: OpenStoresOptions): Promise<PlayerStores> {
  throw new Error("not implemented: Wave A persistence");
}

export function openControlStores(_dbPath: string, _opts?: OpenStoresOptions): Promise<ControlStores> {
  throw new Error("not implemented: Wave A persistence");
}

export function createInMemoryPlayerStores(): PlayerStores {
  throw new Error("not implemented: Wave A persistence");
}

export function createInMemoryControlStores(): ControlStores {
  throw new Error("not implemented: Wave A persistence");
}

/** 中文/混合文本 FTS 预分词（Intl.Segmenter('zh')，词间空格）。 */
export function ftsTokenize(_text: string): string {
  throw new Error("not implemented: Wave A persistence");
}
