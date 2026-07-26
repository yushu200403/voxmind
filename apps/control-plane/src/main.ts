/**
 * control-plane 进程入口（Wave E 实现）。
 * 职责：REST API（/api/v1，见 docs/11.2 M1 子集：players CRUD+启停、command、traces、
 * goals、state、kb/search、config、model routes、health）+ WS 实时频道（11.3，seq 补投）+
 * Orchestrator（spawn runtime-host、心跳聚合、告警）+ 集中 Model Gateway（Runtime 模型请求
 * 经内部协议转发到此，密钥只在这里）+ 控制面 SQLite（players/audit/costs/decision_traces）。
 * 默认绑定 127.0.0.1（11.6）；可托管 web-ui 构建产物（@fastify/static）。
 * @doc docs/11-web-ui-api.md
 */
export {};
