# 05 · 技能 / 行为系统

> 技能（Skill）是 AI「能做的事」。模型通过只读工具渐进查询技能目录与契约，最终在 `nextAction` 中声明一次世界动作，由确定性编排器提交。本文定义技能契约、执行引擎（调度/超时/中断/去重）、基于 Mineflayer 生态的封装策略、自研技能与安全护栏。

对应架构层：`02-architecture.md` 的 **L2 技能执行引擎** 与 **L6 能力供给**。技能建立在 L1 Adapter（10）之上，由 L7 认知（03）在最终 `nextAction.skill` 中声明，再由确定性编排器提交。

---

## 5.1 概念模型

- **动作原语（Primitive）**：不可再分的底层动作，直接对应 Adapter 能力（移动到、挖某方块、放置、攻击、使用物品、装备、丢弃、打开容器…）。
- **技能（Skill）**：参数化、有明确成功判据的**确定性动作契约**，可由原语与其他技能组合。Agent 通过只读 `skills.describe/precheck` 查询契约，但不能在工具循环内直接执行技能。
- **技能库（Skill Library）**：全部技能的注册集合，声明式、可扩展。
- **执行引擎（Skill Engine）**：负责技能的调度、生命周期、超时、中断、提交去重与事件广播。

**关键区分**：技能**只管「怎么做一件具体的事」**（如「采集 8 个铁矿」），**不做**「该不该做、先做哪个」的决策——那是认知层（03）的职责。技能失败时**如实上报**，不自作主张改目标。

---

## 5.2 技能契约（ISkill）`[必须]`

所有技能实现统一接口，保证可被引擎一致调度：

```ts
interface SkillContext {
  world: IPerceptionQuery;     // 只读感知(04)
  act: IActuator;              // 动作执行(经 Adapter, 10)
  caps: ICapabilities;         // 当前 Adapter 已探测能力
  kb: SkillKbView;             // 知识只读子集(07)，用于取真实配方/数值
  log: ILogger;
  signal: AbortSignal;         // 中断信号(可抢占)
  reportProgress(p: SkillProgress): void;
  checkpoint(state: unknown): void;        // 内部进度注记，不构成引擎级 resume 契约
  registerLandmark(lm: LandmarkRef): void; // 经感知层单写者登记营地/床/箱子等地标
}

interface ISkill<A = unknown, R = unknown> {
  name: string;                       // 唯一，命名空间化: 'mine.block' / 'craft.item' / 'build.wall'
  description: string;                 // 供 skills.describe 按需查询的用途说明
  argsSchema: import('zod').ZodType<A>;  // 注册/提交时校验；查询时转换为 JSON Schema
  tags: SkillTag[];
  estimateCost?(args: A, ctx): SkillEstimate;      // 预估时长/风险/资源（技能内部可选能力）
  preconditions(args: A, ctx): Precheck;           // 前置校验（资源/位置/可行性）
  run(args: A, ctx: SkillContext): Promise<SkillResult<R>>;
  onAbort?(ctx): Promise<void>;                    // 优雅中断清理
}

type SkillResult<R> =
  | { status: 'success'; value: R; observations?: string }
  | { status: 'failed'; reason: FailureReason; recoverable: boolean; observations?: string }
  | { status: 'aborted'; abortReason: 'preempted' | 'cancelled' | 'timeout' };  // 供 digest 与记忆区分中止来源
```

**契约要求：**
- **前置校验（preconditions）先行**：执行前核对资源/位置/工具/可行性，早失败早返回（避免半途卡死）。这也是**接地**的一环——模型可调用 `skills.precheck` 触发同一前置校验；可选 `estimateCost` 是技能内部契约，当前没有独立的 `skills.estimate` 工具。
- **可中断（interruptible）**：长时技能必须响应 `signal`，在安全点让出并 `onAbort` 清理（03 的抢占依赖此）。
- **可重入而非伪幂等**：挖掘、放置、攻击和容器操作都可能产生不可回滚副作用。重试前必须重新观测世界，以目标状态计算剩余工作；每一步执行后核验，失败时使用补偿或明确交回主决策。
- **进度上报**：长时技能周期 `reportProgress`，驱动 `skill.progress` 事件与 Web UI 展示。
- **如实上报**：失败给**结构化原因**（见 5.6），不吞异常、不假装成功。
- **无决策**：技能内不调用 LLM、不改目标栈（保持确定性、可测试、廉价）。少数「复合技能」若需局部规划，走**受限的确定性规划器**（如寻路、建造布局算法），仍不引入自由 LLM。

---

## 5.3 执行引擎（Skill Engine）

```ts
interface ISkillEngine {
  invoke<A>(name: string, args: A, opts?: InvokeOpts): Promise<SkillResult<unknown>>;
  current(): RunningSkill | null;
  abortCurrent(reason: 'preempted' | 'cancelled'): Promise<void>;
}
interface InvokeOpts {
  timeoutMs?: number;
  idempotencyKey?: string;
  correlationId?: string;
  priority?: 'main' | 'reflex';
}
```

**引擎职责 `[必须]`：**
1. **单主技能**：同一时刻只运行一个「主技能」；普通自主决策的新动作等待当前技能进入终态，不主动替换；玩家显式指令可优雅中断，反射技能可**抢占**（03 并发规则）。
2. **生命周期事件**：`started/progress/completed/failed/aborted` 广播到 Event Bus（供决策续跑、Web UI 展示、记忆记录）。
3. **超时与预算**：每技能带超时；超时→中断→上报 `aborted(timeout)`，绝不无限挂起（无人值守关键）。
4. **失败交回**：引擎不自动重放世界动作；`recoverable` 只标记是否值得主决策重新评估。任何重试都必须先获取新鲜观测，再作为新的动作提交。
5. **调用去重**：`idempotencyKey` 只防止同一提交在引擎队列中重复入队，不能把世界动作变成严格幂等；进程重启后仍须按实际世界状态重算。
6. **卡死检测联动**：技能长时间无 `progress` → 触发卡死信号（09），引擎中断并上报。
7. **本进程互斥**：同一 AI 同时只持有一个容器窗口或主交互；不实现跨 AI 资源锁，服务器上的其他玩家仍可能并发修改对象。

---

## 5.4 基于 Mineflayer 生态的封装

我们**不**让技能直接 `import mineflayer`，而是经 **L1 Adapter 的 `IActuator`/`IWorldSource`**（10）。下表插件均为候选而非已验证依赖；只有进入支持矩阵 `verified` 后才能用于生产：

| Mineflayer 生态能力 | 封装为我们的原语/技能 | 备注 |
|---------------------|------------------------|------|
| `mineflayer-pathfinder` | `nav.goto(pos/goal)`, `nav.follow(entity)`, `nav.flee(from)` | 核心候选；必须测事件循环阻塞、停止语义和 1.21.1 地形 |
| `mineflayer-collectblock` | `mine.block` | 已接入受控候选路径，每次只采集一个方块；可减少寻路/选工具/挖掘/拾取试错，但依赖 pathfinder/tool，仍须 F-07 真服验证 |
| `mineflayer-pvp` | 未来扩展 `combat.engage` / 持续防卫 | 仍是未验证候选；当前 `combat.attack`、`combat.engage` 与 `combat.retreat` 均由项目本地闭环实现，不直接承诺完整 PvP 或末影龙战斗 |
| `minecrafthawkeye`（第三方） | `combat.ranged(target)` | 远程瞄准无成熟 PrismarineJS 官方插件；自研弹道计算为首选实现路径，该库仅为候选（00/10），未进入支持矩阵 `verified` 前不得依赖 |
| `mineflayer-tool` | collectblock 内部选工具 | 候选传递依赖；必须核验 1.21.1、附魔、耐久、不可采集方块与高价值工具保护 |
| `mineflayer-auto-eat` | `survive.eat`（由 `survive.stabilize` 按需调用） | 第三方候选；不可用时回退到 Mineflayer 原生装备/使用物品 |
| `mineflayer-armor-manager` | `equip.bestArmor` | 第三方候选；不可用时由确定性装备评分替代 |
| 原生 API（dig/placeBlock/craft/openContainer/…） | 对应原语 | 由 Adapter 收敛版本差异 |

**封装目标 `[必须]`：** 优先把升级影响收敛在 Adapter。若稳定内部契约足以表达新行为，业务无需改动；若契约本身需要演进，则必须版本化、迁移并通过全量契约测试，不能承诺永远“零改动”。

---

## 5.5 技能分类目录（首期规划）

按能力域组织；标 `[核心]` 为通关闭环必需，`[帮手]` 偏玩家协助，`[高阶]` 为自研复杂技能。

> 实现边界：本节是路线图目录，不等于当前注册表。M1 已注册技能以
> [`packages/skills/README.md`](../packages/skills/README.md) 为准；当前紧急威胁反射使用
> `survive.fleeDanger` 或有界 `combat.engage`，生命危急使用 `survive.stabilize`，未获水肺策略放行的溺水使用 `survive.surface`。当前还提供
> `block.interact`、`entity.interact`、`combat.attack` 与 `item.use` 原子动作，以及 `survive.sleep`、
> `equip.bestArmor` 与 `combat.retreat`；`combat.engage` 只是受攻击次数、超时和硬安全线限制的普通近战闭环，尚无常驻 `combat.defend` 或完整 PvP。

### 通用原子动作

- `block.interact(position,item?)`：与指定方块交互一次；可选装备主手物品，不自动寻路。若 `item` 本身是可放置方块则确定性拒绝，并指向 `place.block`，避免把激活包误当成放置成功。
- `entity.interact(entityId,item?)`：与指定实体交互一次；可选装备主手物品，可用于剪羊等由 AI 选择的合法交互。
- `combat.attack(entityId,item?)`：攻击指定实体一次，不自动选敌、追击或连续战斗。
- `item.use(item,hand?)`：装备并使用一次指定物品，不推断用途。
- 实体通常按 3 格、方块按 4 格做保守快速预检；超距返回实际距离与允许距离，由 AI 决定是否移动、换目标或放弃。

### 生存与自保（reflex/reactive）
- `survive.stabilize` `[核心][reflex]`：生命危急的确定性入口；附近有敌对生物时先撤退，安全且低于 Java 版自然恢复线、有食物时进食，饥饿值达到 `18` 时保持安全等待恢复；不经 LLM。
- `survive.eat` `[核心]`：从背包按优先级选择食物并进食、核验饥饿值恢复。
- `survive.surface` `[核心][reflex]`：溺水时持续按住跳跃上浮，观测到氧气开始恢复即成功；不经过 pathfinder，结束、中断和超时路径都必须释放控制键。
- `survive.fleeDanger` `[核心][reflex]`：脱离岩浆/深渊/爆炸/围攻；岩浆反射使用事件中的实际位置作为危险源。
- `combat.attack` / `combat.retreat` `[核心]`：分别提供单次指定攻击与撤退。
- `combat.engage` `[核心][reflex]`：装备指定近战武器、追近并按 650ms 冷却有界反击；每轮在 24 格安全半径内复核生命、敌数与敌种，越线立即撤退。当前明确拒绝爆炸、飞行与首领类威胁，不冒充完整 PvP。
- `combat.ranged(target)` `[核心][高阶]`：弓/雪球远程攻击，含蓄力时长与弹道落点预判（自研弹道计算为首选，`minecrafthawkeye` 为候选库，见 5.4/00/10）；服务于 `end.destroyCrystals` 的清水晶与龙战走位。
- 不提供固定庇护技能或预设房型：知识库说明材料性质、环境风险和多种过夜方式，由 AI 使用导航、采掘、放置及通用交互能力自行组合。
- `survive.sleep` `[核心]`：只在主世界夜晚/雷暴、附近无敌对生物且有床时执行；到达目标后再次确认该坐标存在床，再调用睡眠动作。动作成功后登记床地标；重生点是否已设置以服务器与执行反馈为准。下界/末地明确拒绝，避免床爆炸。供 09.6 死亡恢复缩短「复活 → 限时回取掉落物」路程。

### 采集与资源
- `mine.block` / `mine.vein` `[核心]`：定向采集/矿脉追挖。
- `mine.stripMine(y, dir)` `[高阶]`：分支挖矿策略（钻石层 Y≈-59）。
- `gather.wood` / `gather.food`（狩猎/采摘/钓鱼） `[核心]`。
- `collect.drops` `[核心]`：拾取掉落物（含死亡找回，见下）。

### 合成与冶炼
- `craft.item(item, count)` `[核心]`：**用 KB 真实配方**合成；`count` 是目标产物数量，技能按 `ceil(count / 单次产量)` 换算配方执行次数，实际产物允许超过目标；缺料自动回溯需求（见 5.8 接地）。
- `smelt.item` `[核心]`：熔炼（管理燃料/熔炉）。
- `craft.toolchain(target)` `[高阶]`：从现有资源推导「补齐工具链到目标装备」的步骤序列（确定性规划）。

### 装备
- `equip.bestArmor` `[核心][帮手]`：按原版材质优先级为四个盔甲槽选择背包中更高等级装备，逐槽执行并核验；当前观测不含附魔，故不臆测附魔优劣。

### 建造与营地
- `place.block(item)` `[核心]`：把背包方块放在玩家附近地面；尝试多个支撑面，并核验背包消耗与世界方块出现。当前用于放置工作台等基础交互方块。
- `build.wall/pillar/platform/roof` `[帮手]`：结构化建造原语。
- `build.blueprint(bp)` `[高阶]`：按蓝图（相对坐标+方块表）建造，带材料核算与放置顺序规划。
- `base.establish` `[高阶]`：选址 + 放置床/箱子/工作台/熔炉，登记为地标（04/06）。
- `store.deposit/withdraw` `[核心]`：容器存取；同一 AI 内互斥，操作后重新读取窗口核验。

### 导航与探索
- `nav.goto/follow/flee` `[核心]`。
- `explore.search(target)` `[高阶]`：为找特定资源/结构（村庄、要塞、生物群系）的探索策略，带已探区域记忆（避免绕圈）。
- `nav.returnHome` `[核心]`：回营（用地标）。

### 维度与通关流程（`[高阶]`，通关闭环）
- `nether.buildPortal` / `nether.enter` / `nether.getBlazeRods` / `nether.tradePiglin`（换末影珍珠路径）。
- `end.findStronghold`（用末影之眼）/ `end.openPortal`。
- `end.fightDragon` 拆为可独立验收的子技能，各自标注独立成功判据并逐个进入 F-07 式真实服务器验证（00/10），与 17 章 M7 阶段测试一一对应：
  - `end.destroyCrystals`：清末地水晶（含打龙塔/搭柱，远程依赖 `combat.ranged`）。
  - `end.dodgeDragon`：躲避龙息与俯冲。
  - `end.attackDragon`：把握龙落地的地面输出窗口。
  - `end.avoidEndermen`：回避末影人仇恨（不对视等走位策略）。
- 失败降级路径：龙战失败 → 撤回主世界补给/重铺装备 → 多次尝试（依托 09.6 死亡恢复）；策略不可行时如实上报主决策改用备选战术（如床爆炸战术，见 07 攻略语料；风险登记见 17.5 R18）。
> 科技树/进程图（07）只提供一条常见进度参考。技能负责执行具体环节，路线选择、替代方案和任务拆解由认知层结合世界快照、知识与执行反馈自主决定；确定性代码只负责权限、物理前置、原子提交和紧急反射。

### 玩家协助（`[帮手]`）
- `assist.follow(player)` / `assist.comeHere` / `assist.deliver(items, player)`。
- 玩家自然语言任务由主决策转化为目标栈，不伪装成一个“万能技能”。
- `chat.say`：面向玩家发声（由 Chat Agent 生成内容，见 03/14）。
- `server.command`：受认知层总闸门保护的特殊动作，默认关闭；关闭时不触达 Adapter，相关目标变更也不落库。显式开启后可把以 `/` 开头的命令发到服务器，VoxMind 不添加逐命令白名单；能否执行由账户权限和服务器决定，结果必须根据服务器反馈或世界状态核验并完整审计。

---

## 5.6 失败原因模型（FailureReason）

结构化、可被决策/恢复 Agent 机械消费（09）：

```ts
type FailureReason =
  | { kind: 'precondition'; missing: string }          // 前置不满足（缺料/缺工具/位置不符）
  | { kind: 'unreachable'; target: Vec3 }              // 寻路失败
  | { kind: 'out-of-range'; distance: number; maxDistance: number; target?: Vec3 }
  | { kind: 'target-missing'; target: string }
  | { kind: 'interrupted-by-threat'; threat: string }  // 被威胁打断
  | { kind: 'resource-depleted' }                      // 目标资源没了
  | { kind: 'timeout' }
  | { kind: 'blocked'; detail: string }                // 卡住（地形/门/岩浆阻隔）
  | { kind: 'inventory-full' }
  | { kind: 'tool-broke' }
  | { kind: 'server-rejected'; detail: string }        // 服务器拒绝、踢出或权限不足；保留原始原因
  | { kind: 'adapter-error'; detail: string }          // 底层库/协议错误
  | { kind: 'unknown'; detail: string };
```
- 每类携带 `recoverable` 与 `observations`（自然语言线索，供 LLM 决策参考）。
- 决策层据此选择：重试 / 换路 / 补料（回溯需求）/ 放弃并改目标 / 交恢复 Agent。
- `aborted`、`cancelled`、`preempted`、`PathStopped`、`stopAll` 或 `AbortSignal` 表示调度/生命周期取消；它们会作为历史事实进入 digest 与持续记忆，但不能单独作为方块碰撞、物理死锁或客户端损坏的证据。
- 取消态势按原因节流：`timeout` 进入 P2 短恢复窗；玩家取消与反射抢占通常已有对应指令/反射续跑，只缓冲证据，不额外高频唤醒模型。

---

## 5.7 安全护栏（Guardrails）`[必须]`

技能层是**现实约束**层，约束认知层的臆想：

- **物理/规则可行性**：拒绝执行不可能动作（如合成不存在的物品、挖基岩、无梯无水从高处硬走）。校验优先于尝试。
- **危险操作确认**：`dangerous` 标签技能（挖脚下方块、临岩浆作业、丢弃贵重物、跳伞）需满足额外安全条件或经更高确认。
- **服务器策略可配置**：默认不增加 Mineflayer 之外的固定行为限制；部署者可按目标服务器规则配置攻击、聊天和交互频率。被踢或拒绝时记录原因并暂停自动重连风暴，不臆测一定是反作弊。
- **自毁保护**：反射层优先级最高；任何技能执行中触发生命危急 → 立即抢占 `survive.stabilize`，由当前威胁、饥饿和食物状态决定撤退、进食或在达到自然恢复线后等待恢复。岩浆撤离使用 `survive.fleeDanger`；紧急敌对态势只有在缓存策略与本地硬线同时允许时使用 `combat.engage`，否则逃离；水肺只可抑制普通低氧沿，硬紧急线仍使用 `survive.surface`。
- **越权拒绝**：技能只能用 `SkillContext` 暴露的能力；无法触达配置/网络/文件系统（最小权限）。
- **资源保护**：高价值物品操作前做快照和意图记录，操作后复核。Minecraft 容器没有跨客户端事务与可靠回滚，失败时只能重新观测、补偿或报告人工处理。

---

## 5.8 接地：技能与知识库的耦合

技能是**反幻觉的执行侧闸门**（与 03/07 呼应）：

- `craft.item` **不**内置配方常量，而是运行时 `kb.getRecipe(item)` 取**真实配方**；物品不存在 → 直接失败 `precondition/unknown-item`，从源头阻断「造发电机」类幻觉。技能层负责把目标产物数换算为配方执行次数，底层 `IActuator.craft` 不再重复换算。
- `gather.wood` 与 `mine.block` 的原生路径以 4 格交互范围接近目标，最终仍由 Adapter 校验能否挖掘；`mine.block` 先按方块真实 `harvestTools` 校验。非创造模式、`collect-block` 能力就绪且合格工具只有一种时，交给 collectblock 完成单方块的寻路、装备、挖掘和拾取；存在多种合格工具时继续使用原生路径，优先装备成本较低的工具，避免上游按挖掘速度消耗钻石或下界合金工具。collectblock 报告 `unsupported` 时自动回退 `moveTo + dig`，两条路径都以背包增量核验成功。掉落物、合成结果和上浮后的氧气快照允许最多 2 秒的可中断状态同步窗口，避免动作已成功却因感知更新稍晚而误报失败。
- `place.block` 先校验物品存在与背包数量，再在玩家附近选择地面支撑面；已占用或没有支撑的候选会在本地跳过，不交给底层逐个等待网络超时；放置后必须同时观察到背包减少和目标方块出现。
- `block.interact` / `entity.interact` / `combat.attack` / `item.use` 只执行指定的单次原子动作。目标不存在返回 `target-missing`，超距返回 `out-of-range`；技能不会把这些事实自动转换成寻路或替代目标。主决策可在失败后按需用 `target_inspect` 区分目标消失、超距和视线遮挡，再自主决定接近、换角度、换目标或放弃。`combat.engage` 是独立的有界宏技能，不改变这些原子动作的语义。
- `skills.precheck`/`preconditions` 让决策在固定动作前核实物品、配方及技能声明的其他前置；`perception.query` 则按需提供半径 1–4 格的 `spatialContext`、指定目标即时可供性和带预算且允许 `unknown` 的 `pathProbe`。局部观察不等于路线可达，任何只读查询也不能替代 Adapter 的执行时最终校验。可选 `estimateCost` 仍只供技能内部使用。
- 固定动作前置以技能 `preconditions` 为单一事实源；主决策先用 `skills.describe({})` 查看目录，仅在参数不明确时用 `skills.describe({ name })` 读取完整 Schema，在前置状态不明确时调用 `skills.precheck`。这些只读查询都不能绕过技能运行时的最终校验。

---

## 5.9 技能注册与渐进披露

```ts
skillRegistry.register(new MineBlockSkill());
// 不带名称只返回目录；指定名称才读取注册表中的完整参数契约：
skills.describe({});
skills.describe({ name: 'mine.block' });
```
- `skills.describe({})` 返回名称、标签和简短说明；`skills.describe({ name })` 返回单项说明、标签与 `argsJsonSchema`，避免把全部技能参数永久塞进模型工具定义。
- 世界动作技能不进入模型工具调用循环；模型最终输出 `nextAction.skill`，编排器再做注册、参数、接地、安全策略和目标树的整轮原子预检。
- **可见性按 Agent 裁剪**：当前只有主决策拥有技能查询工具，研究 Agent 不持有世界动作能力。
- 新增技能：实现 `ISkill` + 注册 + 写测试，**无需改动核心**（可扩展性）。

---

## 5.10 测试策略

- **单元**：mock `IActuator`/`IWorldSource`，验证前置校验、幂等、中断、失败分类。
- **集成/契约**：连接由开发者或 CI 环境预先提供的真实 1.21.1 测试服务器，运行挖矿/合成/寻路/建造等关键技能。VoxMind 测试程序不负责下载、启动或管理服务器。
- **混沌测试**：注入掉线/怪物打断/资源耗尽/超时，验证技能优雅失败与可恢复。
- **回放**：结合 04 的状态流录制，回归验证技能行为稳定。

---

## 5.11 对接清单

| 交互 | 对端 | 章节 |
|------|------|------|
| 动作执行 / 世界读 | `IActuator` / `IWorldSource` | 10 |
| 被调用 / 生命周期事件 / 抢占 | 认知层 | 03 |
| 真实配方 / 数值接地 | 知识库 | 07 |
| 参数 Schema / 决策结构化 | 认知编排与模型层 | 03/08 |
| 超时 / 卡死 / 恢复 | 稳定性 | 09 |
| 进度 / 状态展示 | Web UI | 11 |
