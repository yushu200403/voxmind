# @voxmind/control-plane

控制面进程：REST(/api/v1) + WS 实时频道 + Orchestrator（fork runtime-host、遥测聚合、
玩家生命周期）+ 集中 Model Gateway（密钥只在本进程）+ 控制面 SQLite
（players/audit/costs/decision_traces）。`createControlPlane` 全注入可测（假 hostLink /
InMemory stores / FakeProvider），`src/main.ts` 是生产组装入口。

当前源码 CLI 从仓库根运行 `node --env-file=.env --import tsx apps/control-plane/src/main.ts`。
默认配置为被 Git 忽略的 `config/local.json`，可用 `VOXMIND_CONFIG` 指向其他 JSON；真实模型
密钥和 12–256 位 `VOXMIND_WEB_PASSWORD` 只放 `.env`。游客可读取 REST/WS；除登录外的
所有写请求必须同时通过管理员 HttpOnly Cookie 与 CSRF 校验。管理员会话仅在本进程内存中
保存并在重启后失效，不影响玩家数据。控制面数据库位于
`control.dataDir/control/control.db`，该数据目录及每玩家目录必须在重启、升级和迁移时
持久保留。

`@doc docs/11-web-ui-api.md` `@doc docs/08-model-layer.md#831-集中式-model-gateway`
