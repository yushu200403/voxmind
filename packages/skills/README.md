# @voxmind/skills

技能库 + 执行引擎：技能是 Agent 眼中的"工具"，只管"怎么做"不管"该不该做"。引擎保证单主技能、反射抢占、超时、优雅中断、可重入（重试前重新观测世界、按目标状态算剩余工作）、失败如实上报（结构化 FailureReason）。技能内**不调用 LLM、不改目标栈**。

- `craft.*` 运行时取真实配方（接地）；物品不存在直接 precondition 失败。
- `@doc docs/05-skills-actions.md`

## 引擎语义（实现要点，下游依赖）

- **invoke 顺序**：注册表查询 → argsSchema.safeParse（失败均返回 `failed(precondition)`，不发事件）→ idempotencyKey 去重（在途 + 最近 32 个已完成，FIFO 淘汰）→ 并发规则 → started 事件/journal → preconditions（失败不进 run）→ withTimeout(run)。
- **并发**：忙时新 main 直接 `failed({kind:'precondition',missing:'engine-busy'}, recoverable:true)`（优雅中断由编排器负责，docs/03 · 3.10）；reflex 先 `abortCurrent('preempted')` 等清理完成再跑。
- **超时**：`opts.timeoutMs ?? (tags 含 longrunning ? 默认×3 : 默认 60s)`；超时→abort signal→onAbort→`aborted('timeout')`。
- **abortCurrent(reason)**：abort signal → 等 run promise 落定（onAbort 只调一次）→ 结果强制 `aborted(reason)`；无在途 no-op。
- **技能中断约定**：技能内检测 `signal.aborted` 后返回 `{status:'aborted',abortReason:'cancelled'}`，引擎按实际来源（preempted/cancelled/timeout）归一。
- **zod v4 JSON Schema**（本机 4.4.3 实测）：`z.toJSONSchema` 输出 `{ $schema, type:'object', properties, required, additionalProperties:false }`；`.default()` 字段仍进 required，故内置技能一律 `.optional()` + 代码内兜底。
- 扩展导出：`toRegistrable`（ISkill<A,R> → 注册表形参的纯类型收窄；见契约变更提案）、`BUILTIN_SKILL_NAMES`、`LOG_NAMES`。

## M1 技能集（registerBuiltinSkills）

nav.goto / nav.returnHome（home>bed>spawn 地标）/ gather.wood / mine.block / craft.item（kb 真配方 + 缺料清单 + 工作台）/ smelt.item（产物或原料名均可 + 背包选燃料）/ survive.eat（熟食>面包>其他）/ survive.fleeDanger[reflex] / combat.retreat / collect.drops（简化：走近依赖自动拾取，背包核验）/ store.deposit / store.withdraw。全部：真实前置校验、响应 signal、执行后核验背包/世界状态。
