# @voxmind/cognition

认知编排（L7/L6）：Gatekeeper 三级判定 + digest 缓冲聚合、主决策通用 Agent 循环（只读工具 + `nextAction` 提交制 + `goalOps` 原子应用）、目标/任务栈、子 Agent 委派、ToolRegistry 最小权限、反射层、决策追踪（每玩家 200 条）。

- 世界动作技能**一律不在**模型工具循环内执行；编排是确定性代码，不由 LLM 自由调度。
- owner 制指令信任（3.12.1）：非 owner 聊天不任务化。
- `@doc docs/03-agents-orchestration.md`
