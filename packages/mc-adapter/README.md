# @voxmind/mc-adapter

Mineflayer 防腐层（ACL）——**全仓唯一** import mineflayer 及其插件的地方。把易变上游 API 收敛为稳定内部契约（`IWorldSource`/`IActuator`/`IChatIO`/`ILifecycle`/`ICapabilities`），并提供可编排的 `FakeAdapter`（业务离线测试用）与版本矩阵。

- 插件（pathfinder 等）均为**候选**，未经真实服务器 F 系测试不得标 verified（`support-matrix.json`）。
- pathfinder 计算预算：单 tick ≤ 40ms（`tickTimeout`）、单次规划 ≤ 2s（`thinkTimeout`）（docs/10.3.1；字段名经 pathfinder 2.4.5 `index.js` 实读核对）。
- `@doc docs/10-library-adaptation.md`

## FakeAdapter 语义（下游测试依赖）

- **虚拟时间**从 0 起，仅 `ctl.tick(ms)` 推进：先结算到期的延迟/超时动作，再发布一个全量状态批（seq 递增）。
- 动作默认同步成功并写 `actionLog`；`failNext`/`delayNext` 按动作名 FIFO 排队、可叠加（延迟到点后返回注入的失败）。
- **中断约定**：AbortSignal / `stopAll()` → `err({ reason: { kind: "unknown", detail: "aborted" }, recoverable: true })`。契约 `FailureReason` 无 aborted 枚举，Wave B 统一用该编码（Mineflayer 适配器同）；该结果只表示调度/生命周期取消，不能作为物理卡死证据。
- **专用上浮**：Fake 与 Mineflayer 均实现 `IActuator.surface()`；Mineflayer 持续设置 `jump`，观测到氧气恢复后返回，并在成功、取消、超时或异常路径释放控制状态。
- 事件注入（`incomingChat`/`forceKick`/`damageSelf`…）同步立即分发，不等 tick。
- `craft(itemName, crafts)` 的 `crafts` 表示配方执行次数，单次产量由真实配方决定；未注入配方表时每次模拟执行增加一个产物，注入后按配方次数增减材料并校验缺料/requiresTable。`smelt` 需目标处有名含 `furnace` 的方块。
- 扩展导出：`FakeCtlEx`（`setRecipes`/`damageSelf`/`setContainer`/`containerItems`/`now`）、`FakeRecipe`、`FakeAdapterOpts`。

## Mineflayer 适配器（真机验证状态以支持矩阵为准）

- 事件签名 / pathfinder 字段 / furnace·container API 全部对 4.37.1 与 2.4.5 的 `index.d.ts`+源码实读核对；无法离线核实的行为在代码中标注 `[M0-VERIFY]`（维度字符串前缀、entity.effects 形态、盔甲槽位名、燃料耗率、掉落物拾取解析、pathProbe 预算达标等）。`oxygenLevel` 已在真服校准并统一为核心契约 `0–300`，陆地满氧为 `300`。
- `mineflayer-collectblock 1.6.0` 已封装为单方块 `collectBlock()`，仅在 collectblock、tool、pathfinder 均加载后暴露 `collect-block` 能力；取消调用 `cancelTask()`，缺失依赖、缺少工具和背包已满会归一化返回。插件独立 Movements 已禁用并复用 Adapter 的安全寻路配置。当前仅通过离线契约测试，支持矩阵仍为 `candidate`，尚未完成真实服务器 F-07。
- 实体分类：`bot.registry.entitiesByName[name].type`（1.21.1 实测取值 hostile/animal/passive/mob/player/…，node 探针 2026-07-26）映射到 `EntityCategory`；不用 `entity.kind`（展示性分组字符串）。
- `env.biome`/`lightLevel` 暂省略（契约允许；禁止默认值伪装观测）。
- 自动重连：初次握手失败或连接 `end` 后均按指数退避（`backoffDelay`，默认 6 次 / 1s 起 / 30s 封顶）；同一时刻只运行一个重连循环，手动 `disconnect()` 会取消它。
- `surface()` 的自动化路径已通过；自然真服溺水场景尚未安全复验，不将其标记为真服完成。
