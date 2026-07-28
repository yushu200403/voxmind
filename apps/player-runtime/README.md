# @voxmind/player-runtime

单玩家 AI 进程：把感知/技能/知识/记忆/认知全部模块装配为一个可独立崩溃重启的进程
（`createPlayerRuntime` 全注入可测；`main.ts` 是由 runtime-host fork 的进程形态入口）。
经 IPC Envelope 与 runtime-host 通信：首条握手、心跳/状态/追踪遥测上行、控制命令下行；
模型调用经 `createProxyRouter`（IModelRouter over IPC）转发控制面集中 Gateway——本进程
不持有 API Key，chatStructured 的 zod 校验环在本侧完成（8.5）。有序启动/优雅关闭按 9.9：
载检查点和工作记忆，连接 MC 成功后才启动认知；连接失败重试退避后仍失败则报遥测并保持
存活等指令，不在空世界状态调用主 Agent。重连后启动/恢复认知。死亡只记录，重生后再恢复规划。

`main.ts` 不是用户 CLI：必须由 runtime-host fork，并通过
`VOXMIND_PLAYER_ID`、`VOXMIND_PLAYER_DIR`、`VOXMIND_PLAYER_CONFIG` 和 IPC 注入运行上下文。
每玩家 SQLite、检查点、工作记忆和 Microsoft `mc-profiles` 凭据缓存均位于其隔离数据目录。

`@doc docs/02-architecture.md#25-单个-player-runtime-内部分层`
`@doc docs/09-reliability.md#99-优雅关闭与启动`
