# @voxmind/model-gateway

集中模型网关：四协议适配器（OpenAI Chat Completions【默认】/ OpenAI Responses / Anthropic Messages / Gemini generateContent）、按 Agent 路由、治理管线（超时→重试→路由隔离熔断→端点共享并发→计量→schema 校验）、结构化输出校验重试环、成本计量、假 Provider（契约测试用）。

- 模型 HTTP 只准出现在本包；上层不 import 任何厂商 SDK（用内置 fetch + 自研 SSE 解析）。
- 密钥仅本包经环境变量读取，绝不下发 Runtime。
- `@doc docs/08-model-layer.md`
