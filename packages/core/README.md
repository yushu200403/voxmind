# @voxmind/core

横切基础包：共享类型（Vec3/规范化 MC 观测/失败模型）、`Result`/`DomainError` 错误模型、事件信封与进程内事件总线、事件目录（类型化 payload）、`Clock`/`Rng`/id 生成器注入、`ILogger` 接口、超时与重试工具。

- 本包是**叶子包**：不依赖任何业务包与第三方运行库（dependency-cruiser 强制）。
- `@doc docs/02-architecture.md#27-事件总线event-bus` `@doc docs/16-coding-standards.md#164-错误处理约定-必须`
