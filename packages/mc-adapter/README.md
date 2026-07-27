# @voxmind/mc-adapter

Mineflayer 防腐层（ACL）——**全仓唯一** import mineflayer 及其插件的地方。把易变上游 API 收敛为稳定内部契约（`IWorldSource`/`IActuator`/`IChatIO`/`ILifecycle`/`ICapabilities`），并提供可编排的 `FakeAdapter`（业务离线测试用）与版本矩阵。

- 插件（pathfinder 等）均为**候选**，未经真实服务器 F 系测试不得标 verified（`support-matrix.json`）。
- pathfinder 计算预算：单 tick ≤ 40ms（`tickTimeout`）、单次规划 ≤ 2s（`thinkTimeout`）（docs/10.3.1；字段名经 pathfinder 2.4.5 `index.js` 实读核对）。
- `@doc docs/10-library-adaptation.md`

## FakeAdapter 语义（下游测试依赖）

- **虚拟时间**从 0 起，仅 `ctl.tick(ms)` 推进：先结算到期的延迟/超时动作，再发布一个全量状态批（seq 递增）。
- 动作默认同步成功并写 `actionLog`；`failNext`/`delayNext` 按动作名 FIFO 排队、可叠加（延迟到点后返回注入的失败）。
- **中断约定**：AbortSignal / `stopAll()` → `err({ reason: { kind: "unknown", detail: "aborted" }, recoverable: true })`。契约 `FailureReason` 无 aborted 枚举，Wave B 统一用该编码（Mineflayer 适配器同）；如下游需要机械区分，见契约变更提案。
- 事件注入（`incomingChat`/`forceKick`/`damageSelf`…）同步立即分发，不等 tick。
- `craft`：未注入配方表 = 任意合成只加不减；注入后按配方增减、校验缺料/requiresTable。`smelt` 需目标处有名含 `furnace` 的方块。
- 扩展导出：`FakeCtlEx`（`setRecipes`/`damageSelf`/`setContainer`/`containerItems`/`now`）、`FakeRecipe`、`FakeAdapterOpts`。

## Mineflayer 适配器（编译级正确，真机验证在 M0）

- 事件签名 / pathfinder 字段 / furnace·container API 全部对 4.37.1 与 2.4.5 的 `index.d.ts`+源码实读核对；无法离线核实的行为在代码中标注 `[M0-VERIFY]`（维度字符串前缀、entity.effects 形态、盔甲槽位名、燃料耗率、掉落物拾取解析、oxygenLevel 量纲、pathProbe 预算达标等）。
- 实体分类：`bot.registry.entitiesByName[name].type`（1.21.1 实测取值 hostile/animal/passive/mob/player/…，node 探针 2026-07-26）映射到 `EntityCategory`；不用 `entity.kind`（展示性分组字符串）。
- `env.biome`/`lightLevel` 暂省略（契约允许；禁止默认值伪装观测）。
- 自动重连：初次握手失败或连接 `end` 后均按指数退避（`backoffDelay`，默认 6 次 / 1s 起 / 30s 封顶）；同一时刻只运行一个重连循环，手动 `disconnect()` 会取消它。
