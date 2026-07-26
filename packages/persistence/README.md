# @voxmind/persistence

存储层：每玩家 SQLite（Node 内置 `node:sqlite`，含 FTS5）+ 控制面 SQLite；仓储接口全异步；迁移器；InMemory 假实现；fault-injection 钩子（混沌测试用）。

- `node:sqlite` 只允许出现在本包（第三方隔离，docs/15.4）。已在本机 Node 24.18.0 实测 FTS5 可用。
- 决策追踪：插入第 201 条时同一事务删除最旧记录（docs/12.3 [必须]）。
- 中文 FTS：`ftsTokenize` 用 `Intl.Segmenter('zh')` 预分词（docs/07.4.1 [必须]），knowledge/memory 检索共用。
- PostgreSQL（Docker 控制面）按 docs/12 属后续里程碑，本期仅 SQLite 实现 + 仓储契约预留。
- `@doc docs/12-persistence-config.md`
