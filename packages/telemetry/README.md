# @voxmind/telemetry

结构化 JSON 日志（自动脱敏）、进程内指标（计数/直方图/仪表）、correlationId 传播。日志格式：`{ts, level, module, playerId?, correlationId?, event, ...ctx}`。

- 密钥/凭据字段自动脱敏（authorization/api_key/token/cookie 等）。
- `@doc docs/16-coding-standards.md#165-日志指标追踪约定-必须`
