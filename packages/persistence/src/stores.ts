/**
 * 实现出口：SQLite（node:sqlite + WAL + 迁移 + FTS5）与 InMemory 双实现，同一契约（./contracts.ts）。
 *  - openPlayerStores / openControlStores：每玩家库与控制面库（写队列串行化 + fault-injection 钩子）；
 *  - createInMemoryPlayerStores / createInMemoryControlStores：纯 JS 假实现（测试/混沌用）；
 *  - ftsTokenize：Intl.Segmenter('zh') 中文预分词（knowledge/memory 检索共用）。
 * @doc docs/12-persistence-config.md
 */
export { openPlayerStores } from "./sqlite-player";
export { openControlStores } from "./sqlite-control";
export { createInMemoryPlayerStores, createInMemoryControlStores } from "./inmemory";
export { ftsTokenize } from "./fts";
