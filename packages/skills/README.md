# @voxmind/skills

技能库 + 执行引擎：技能是由最终 `nextAction.skill` 提交的确定性动作契约，只管"怎么做"不管"该不该做"；模型仅通过 `skills.describe/precheck` 查询契约。引擎保证单主技能、反射抢占、超时、优雅中断、可重入（重试前重新观测世界、按目标状态算剩余工作）、失败如实上报（结构化 FailureReason）。技能内**不调用 LLM、不改目标栈**。

- `craft.*` 运行时取真实配方（接地）；`craft.item` 的 `count` 表示目标产物数，技能按单次产量换算为 Adapter 的配方执行次数；物品不存在直接 precondition 失败。
- `@doc docs/05-skills-actions.md`

## 引擎语义（实现要点，下游依赖）

- **invoke 顺序**：注册表查询 → argsSchema.safeParse（失败均返回 `failed(precondition)`，不发事件）→ idempotencyKey 去重（在途 + 最近 32 个已完成，FIFO 淘汰）→ 并发规则 → started 事件/journal → preconditions（失败不进 run）→ withTimeout(run)。
- **主决策提交前校验**：Main Brain 会先查注册表并校验参数；未注册技能或非法参数会进入工作记忆并立即续跑，避免把只读工具误当技能后永久等待。
- **渐进披露**：`skills.describe({})` 只列技能目录；`skills.describe({ name })` 才返回该技能的标签与完整参数 JSON Schema。模型不需要每轮携带全部技能参数，也不必靠失败试猜字段。
- **并发**：忙时新 main 直接 `failed({kind:'precondition',missing:'engine-busy'}, recoverable:true)`；编排器不会用普通自主决策替换在途主技能，而是等终态后再提交。玩家显式指令可优雅中断；reflex 先 `abortCurrent('preempted')`，等清理完成再跑。
- **超时**：`opts.timeoutMs ?? (tags 含 longrunning ? 默认×3 : 默认 60s)`；超时→abort signal→onAbort→`aborted('timeout')`。
- **abortCurrent(reason)**：abort signal → 等 run promise 落定（onAbort 只调一次）→ 结果强制 `aborted(reason)`；无在途 no-op。
- **技能中断约定**：技能内检测 `signal.aborted` 后返回 `{status:'aborted',abortReason:'cancelled'}`，引擎按实际来源（preempted/cancelled/timeout）归一。
- **取消语义**：`aborted/cancelled/preempted` 只表示调度或生命周期中止，会进入 digest 与持续记忆，但不能单独证明碰撞锁、寻路死锁或客户端损坏。
- **zod v4 JSON Schema**（本机 4.4.3 实测）：`z.toJSONSchema` 输出 `{ $schema, type:'object', properties, required, additionalProperties:false }`；`.default()` 字段仍进 required，故内置技能一律 `.optional()` + 代码内兜底。
- 扩展导出：`toRegistrable`（ISkill<A,R> → 注册表形参的纯类型收窄；见契约变更提案）、`BUILTIN_SKILL_NAMES`、`LOG_NAMES`。

## M1 技能集（registerBuiltinSkills）

当前注册 22 项。原子动作：block.interact / entity.interact / combat.attack / item.use（物品必填，避免空手静默成功）；这些动作只执行一次指定交互，超距或目标消失时返回结构化事实，不会自动导航、选敌或换路线。可靠宏技能：nav.goto / nav.returnHome（home>bed>spawn 地标）/ gather.wood / mine.block / place.block（把背包方块放到附近地面并核验）/ craft.item（kb 真配方 + 缺料清单 + 工作台）/ smelt.item（产物或原料名均可 + 背包选燃料）/ survive.sleep（主世界安全睡眠 + 出生床登记）/ equip.bestArmor（确定性选择四槽最佳材质盔甲）/ survive.stabilize[reflex]（生命危急时按威胁、饥饿和食物状态选择撤退/进食/达到食物值 18 后等待恢复）/ survive.eat（熟食>面包>其他）/ survive.surface[reflex]（持续上浮到氧气恢复，不经过 pathfinder）/ survive.fleeDanger[reflex] / combat.engage[reflex]（有界追近与反击，风险越界立即撤退，不冒充完整 PvP）/ combat.retreat / collect.drops（简化：走近依赖自动拾取，背包核验）/ store.deposit / store.withdraw。全部：真实前置校验、响应 signal、执行后如实回报。

真实服务器的掉落物、合成结果和上浮后的氧气快照可能晚于动作回执到达；相关技能会在可中断的 2 秒窗口内等待状态同步。多产物配方按 `ceil(目标数量 / 单次产量)` 执行，允许实际产出超过目标数量。原生方块交互路径先接近到 4 格范围，再由 Adapter 的 `canDigBlock` 或放置原语做最终可执行性校验；`survive.sleep` 到达目标后也会确认该坐标确有床。

`mine.block` 会读取方块的真实 `harvestTools`，缺少能产生掉落的工具时在动作前失败。非创造模式、`collect-block` 能力就绪且合格工具只有一种时，使用 collectblock 完成单方块的寻路、装备、挖掘与拾取；存在多种合格工具时走原生路径，当前手持工具合格则不替换，否则优先选择成本较低的工具，避免消耗钻石或下界合金装备。collectblock 返回 `unsupported` 时自动回退 `moveTo + dig`，两条路径都以背包增量核验成功。
