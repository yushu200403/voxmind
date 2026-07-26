# @voxmind/runtime-host

玩家子进程监督者（进程级看门狗）：由 control-plane fork，按 host.spawn/stop/restart 管理
player-runtime 子进程；心跳缺失判假死强杀、RestartTracker 退避重启与风暴熔断隔离（L4）、
玩家级租约防双拉起，并在控制面与子进程之间做 Envelope 中继（RelayToPlayer 下行 / FromPlayer 上行）。
核心 `createRuntimeHost` 全注入可测（假链路 + 假子进程 + ManualClock + tick()）。

`@doc docs/09-reliability.md#97-双层看门狗与健康`
