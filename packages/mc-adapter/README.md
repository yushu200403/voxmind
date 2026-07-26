# @voxmind/mc-adapter

Mineflayer 防腐层（ACL）——**全仓唯一** import mineflayer 及其插件的地方。把易变上游 API 收敛为稳定内部契约（`IWorldSource`/`IActuator`/`IChatIO`/`ILifecycle`/`ICapabilities`），并提供可编排的 `FakeAdapter`（业务离线测试用）与版本矩阵。

- 插件（pathfinder 等）均为**候选**，未经真实服务器 F 系测试不得标 verified（`support-matrix.json`）。
- pathfinder 计算预算：单 tick ≤ 40ms、单次规划 ≤ 2s（docs/10.3.1）。
- `@doc docs/10-library-adaptation.md`
