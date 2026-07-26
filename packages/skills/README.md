# @voxmind/skills

技能库 + 执行引擎：技能是 Agent 眼中的"工具"，只管"怎么做"不管"该不该做"。引擎保证单主技能、反射抢占、超时、优雅中断、可重入（重试前重新观测世界、按目标状态算剩余工作）、失败如实上报（结构化 FailureReason）。技能内**不调用 LLM、不改目标栈**。

- `craft.*` 运行时取真实配方（接地）；物品不存在直接 precondition 失败。
- `@doc docs/05-skills-actions.md`
