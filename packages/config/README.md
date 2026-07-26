# @voxmind/config

分层配置：内置默认 → 全局配置文件 → 环境变量（VOXMIND_*）→ 每玩家覆盖 → 运行时热更。全量 zod schema 校验；非法配置拒绝并保留旧值。`decisionTraceLimitPerPlayer` 固定 200（schema 拒绝其他值）。

- 密钥不入配置明文：模型端点只存 `apiKeyEnv`（环境变量名），密钥由 Model Gateway 读取。
- `@doc docs/12-persistence-config.md#124-配置系统分层--校验--热更必须`
