# @voxmind/persistence

存储层：每玩家 SQLite（Node 内置 `node:sqlite`，含 FTS5）+ 控制面 SQLite；仓储接口全异步；迁移器；InMemory 假实现；fault-injection 钩子（混沌测试用）。

- `node:sqlite` 只允许出现在本包（第三方隔离，docs/15.4）。已在本机 Node 24.18.0 实测 FTS5 可用。
- 决策追踪：插入第 201 条时同一事务删除最旧记录（docs/12.3 [必须]）。
- 中文 FTS：`ftsTokenize` 用 `Intl.Segmenter('zh')` 预分词（docs/07.4.1 [必须]），knowledge/memory 检索共用。
- PostgreSQL（Docker 控制面）按 docs/12 属后续里程碑，本期仅 SQLite 实现 + 仓储契约预留。
- `@doc docs/12-persistence-config.md`

## 实现说明（Wave A 定稿）

- **打开方式**：`openPlayerStores(dir)` 在 `dir/player.db` 建库（目录递归创建）；`openControlStores(dbPath)` 直接用完整库文件路径。均为 WAL + `synchronous=NORMAL`，启动时自动跑 `src/migrations.ts` 的顺序迁移（`schema_version` 表，逐版本独立事务）。
- **异步契约**：同步驱动包在异步接口之后；所有写操作经内部 Promise 写队列串行化，并先过 `opts.faults.beforeWrite(op)`（op 形如 `memories.insert`；`backupTo` 也计入写操作，失败时按契约返回 `err` 而非抛出）。前一写失败不阻塞后续写（混沌恢复语义）。
- **执行线程边界**：当前没有 SQLite worker；`DatabaseSync` 读写仍在调用进程内执行。写队列只保证顺序与故障隔离，不保证同步磁盘 I/O 不占用事件循环；查询与事务必须保持有界并通过延迟门禁。
- **FTS**：`memories` 表带 `content_tok` 预分词列 + FTS5 外部内容表（`content_rowid` 指向显式 `mem_rowid INTEGER PRIMARY KEY`，避免 VACUUM 重排 rowid 破坏映射），触发器同步增删改。查询侧同样经 `ftsTokenize`，逐 token 加引号后隐式 AND；分词后无有效 token（空串/纯标点）时退回结构化过滤路径。
- **search 语义**：FTS 命中后叠加 type / minImportance / includeArchived（默认排除已归档）/ 空间半径（x,z 平面距离，near+radius 需同时给出，无坐标行不命中）/ keywords（content 或 entities_json 子串，AND）；排序统一为 `importance DESC, last_used_at DESC, created_at DESC, id ASC`（两实现一致，利于契约测试）。
- **决策追踪**：`append` = `BEGIN IMMEDIATE → seq=max(seq)+1 → INSERT → DELETE seq <= seq-limit → COMMIT` 单事务；`(player_id, seq)` 唯一。
- **备份**：`VACUUM INTO ?`（本机实测支持绑定参数），覆盖式（先删已存在目标）。InMemory 版落 JSON 快照文件。
- **InMemory 假实现**：纯 Map/数组同契约；全文检索退化为子串 `includes`；重复主键、`replaceAll` 原子性、淘汰与排序语义与 SQLite 对齐；同样支持 fault 注入（`createInMemory*Stores({ faults })`）。
- **错误语义**：`memories.update` / `goals.bumpAttempts` 对不存在的 id 抛错；`touch/archive/delete/updateStatus` 幂等 no-op；重复插入主键冲突抛错。
- **测试**：`test/stores.contract.test.ts` 双引擎参数化同套断言；`test/sqlite.test.ts` 验证 WAL/重开持久化/迁移幂等/备份快照可打开；`test/fts.test.ts` 分词单测。临时目录建库、用后清理，不依赖真实时间。
