# @voxmind/perception

符号化感知与世界模型（黑板）：消费 Adapter 状态流，维护带新鲜度元数据的世界信念；把高频信号**降采样/聚合**为语义事件（去抖/阈值/状态沿/进出半径/背压合并）后才进事件总线；提供只读查询 `IPerceptionQuery` 与 Token 友好的快照投影。

- 单写者：只有感知层写世界模型；世界模型是"信念"不是"真相"，显式区分已知/过期/未知。
- `@doc docs/04-perception-worldmodel.md`

## 实现要点（Wave C）

- **世界模型**（`world-model.ts`）：self/inventory/env 存为 `Belief`（staleAfterMs 默认 self 2s / inventory 5s / env 10s）；实体每批全量替换；每批 version++ 并触发 `onWorldChanged`。地标同 kind 且相距 ≤4 格合并更新，`landmark(kind)` 取最近登记。POI 走 `view.findBlocks`（内置兴趣名单：矿石/原木/工作台/熔炉/箱子/床/岩浆/水），LRU 容量 128，**每 8 版**懒惰重查一次，读取时对已加载区块用 `blockAt` 复核剔除失效项。死亡/换维度（env.dimension 变化）重置实体与 POI（地标保留）；disconnected/kicked → `connectionStale=true`，connected → false。
- **聚合器**（`aggregator.ts`，docs/04 · 4.3 [必须]）：health 降幅阈值（默认 2）/ criticalDrop·hunger·lava·drowning·inventory.full 沿触发 / phase 跃迁（→night/→dawn）/ 敌对按实体 id 与距离等级聚合（默认 32 格观测、20 格危险、12 格紧急、40 格解除，跨级使用 3 格滞回）/ itemPickup 500ms 窗口合并为一条 itemGained / **背压**：每秒语义事件超 `maxEventsPerSec`（默认 10）的超出部分按类型合并为一条 `perception.summary`，在下一秒窗口开头发出。
- **感知查询**（`query.ts`）：除方块、实体、背包、地标与有预算的 `pathProbe` 外，提供半径 1–4 格的 `spatialContext`（立足、身体净空、四向一步出口、近邻伤害方块）和 `inspectTarget`（存在、距离、视线、即时交互距离）。观测不足时三值字段返回 `unknown`；实体 ID 已消失但有最后坐标时返回 `targetExists: no`，连位置也无从得知时才返回 `null`。查询不生成行动建议。
- **快照投影**（`projector.ts`）：六档 profile 按 docs/4.4.3 侧重；生存/战斗/导航快照额外包含一行紧凑空间摘要，合成、聊天和 Gatekeeper 简报不采样或附带空间数据；生存快照还包含饱和度、状态效果、游戏模式、盔甲、生态域和亮度等真实观测；紧凑中文 + canonical id + 取整坐标；过期信念标注「(可能已过期)」；确定性（同状态同输出）；Token 估算 `ceil(ascii/4 + cjk/1.6)`，超预算按优先级裁剪。

## 约定与边界（下游注意）

- **`perception.arrived` / `perception.path.blocked` 事件类型保留但本层不产生**——到达/卡住的判定归技能层（导航意图只有技能层知道）；`PerceptionTuning.stuckMs` 为其预留。
- `danger.drowning` 按**沿触发**处理：`air` 统一为 0–300，在水中进入 `< drowningAirThreshold` 时触发，恢复到 `≥ drowningAirThreshold` 后重新武装；默认阈值为 180，避免持续态每批刷屏。
- reflex 优先级事件（criticalDrop/lava/drowning，见 core `DEFAULT_EVENT_PRIORITY`）**不受背压抑制**（安全兜底，仍计入窗口计数）。
- `PerceptionTuning.hostileDebounceMs` 是废弃兼容字段；感知层使用距离滞回，时间合并由 cognition 的态势调度器负责。
- 聚合器无定时器（可用 ManualClock 测试）：itemGained 窗口与 summary 在**下一个输入激励**（状态批/事件）到达时结算；`stop()` 会冲刷在途聚合。
