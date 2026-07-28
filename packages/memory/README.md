# @voxmind/memory

三层记忆：短期上下文装配与压缩（Token 预算内、优先级裁剪、可缓存前缀）、玩家级共享黑板事实、mem0 式长期记忆（extract→resolve→store 写管线，默认无向量：FTS5 + 实体键/坐标召回 + 小模型比对；MVP 允许 ADD-only 降级）。

- 持续会话：事件、执行结果、assistant/tool 消息跨决策复用并写玩家级 KV；近期窗口目标
  40 条，总数超过 50 条压缩旧摘要与旧记录。工具调用组不从中间切开，压缩模型失败时
  使用确定性摘要并告警。
- 在途事件：工具执行期间到达的事件会附带当前工具名称、调用 ID 与参数；失败、
  中断和超时记录优先保留。
- 当前长期记忆实现是无向量 ADD-only + 去重 + 软遗忘；完整 UPDATE/MERGE/DELETE Resolve
  仍是增强目标。
- 事实分级：observed/reported/inferred；推断不得覆盖观测事实。
- 重启恢复：长期库持久 + 工作记忆 KV 快照 + 检查点游标（06.5）。
- `@doc docs/06-memory-context.md`
