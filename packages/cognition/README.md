# @voxmind/cognition

认知编排（L7/L6）：Gatekeeper 三级判定 + 态势归并与分级调度 + digest 统一交付、主决策通用 Agent 循环（只读工具 + `nextAction` 提交制 + `goalOps` 原子应用 + 过时决策失效栅栏）、目标/任务栈、子 Agent 委派、ToolRegistry 最小权限、反射层、决策追踪（每玩家 200 条）。

- 世界动作技能**一律不在**模型工具循环内执行；编排是确定性代码，不由 LLM 自由调度。
- P1/P2/P3 使用双时间窗；P1 安全态势不受普通额度阻塞，P2/P3 使用令牌桶。紧急威胁
  状态沿只提交一次 `survive.fleeDanger`，同批实体不逐只触发。
- Tier2 仅处理规则未覆盖的模糊事件；同“事件类型 + 载荷签名”的并发请求合并，成功缓存
  30 秒、失败缓存 5 秒。
- 死亡只记录并等待重生；危险升级、玩家新指令或反射会使在途决策失效，过时 `goalOps`
  与动作均不落地。
- owner 制指令信任（3.12.1）：非 owner 聊天不任务化。
- `@doc docs/03-agents-orchestration.md`
