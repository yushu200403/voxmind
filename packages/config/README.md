# @voxmind/config

分层配置：Schema 内置默认 → JSON 配置文件（默认 `config/local.json`，可由
`VOXMIND_CONFIG` 改路径）→ 环境变量别名（`VOXMIND_*`）→ 每玩家覆盖 → 运行时
`update()`。全量 zod schema 校验；非法配置拒绝并保留旧值。当前不解析 YAML。

- 密钥不入配置明文：模型端点只存 `apiKeyEnv`（环境变量名），密钥由 Model Gateway 读取。
- 调度 tick、态势时间窗/容量/额度按当前配置动态读取或订阅；敌对数量阈值在下一次威胁
  事件时重新参与分级。溺水空气阈值（默认 `180/300`）、敌对距离/滞回、`player.owners`、
  连接和存储配置在 Runtime 装配时读取，修改后需重启对应 Runtime。
- `decisionTraceLimitPerPlayer` 固定 200（Schema 拒绝其他值）。
- `@doc docs/12-persistence-config.md#124-配置系统分层--校验--热更必须`
