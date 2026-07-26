# @voxmind/memory

三层记忆：短期上下文装配与压缩（Token 预算内、优先级裁剪、可缓存前缀）、玩家级共享黑板事实、mem0 式长期记忆（extract→resolve→store 写管线，默认无向量：FTS5 + 实体键/坐标召回 + 小模型比对；MVP 允许 ADD-only 降级）。

- 事实分级：observed/reported/inferred；推断不得覆盖观测事实。
- 重启恢复：长期库持久 + 检查点游标（06.5）。
- `@doc docs/06-memory-context.md`
