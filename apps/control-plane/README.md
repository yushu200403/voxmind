# @voxmind/control-plane

控制面进程：REST(/api/v1) + WS 实时频道 + Orchestrator（fork runtime-host、遥测聚合、
玩家生命周期）+ 集中 Model Gateway（密钥只在本进程）+ 控制面 SQLite
（players/audit/costs/decision_traces）。`createControlPlane` 全注入可测（假 hostLink /
InMemory stores / FakeProvider），`src/main.ts` 是生产组装入口。

`@doc docs/11-web-ui-api.md` `@doc docs/08-model-layer.md#831-集中式-model-gateway`
