# @voxmind/perception

符号化感知与世界模型（黑板）：消费 Adapter 状态流，维护带新鲜度元数据的世界信念；把高频信号**降采样/聚合**为语义事件（去抖/阈值/状态沿/进出半径/背压合并）后才进事件总线；提供只读查询 `IPerceptionQuery` 与 Token 友好的快照投影。

- 单写者：只有感知层写世界模型；世界模型是"信念"不是"真相"，显式区分已知/过期/未知。
- `@doc docs/04-perception-worldmodel.md`
