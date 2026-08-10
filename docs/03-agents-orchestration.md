# 03 · 多 Agent 设计与工作流编排

> 这是 VoxMind 的智能内核，也是它区别于「脚本机器人」的根本。本章定义：事件驱动内核、分层判定（Gatekeeper）、通用 Agent 循环、Agent 角色与最小权限工具集、目标/任务栈、子 Agent 委派、反射与自省、并发与抢占，以及可选的多玩家协作层。

对应架构层：`02-architecture.md` 的 **L7 认知编排** 与 **L6 能力供给**。

---

## 3.1 设计目标与原则

| 原则 | 说明 |
|------|------|
| **事件驱动，而非轮询** | 大脑在「有意义的事」发生时才思考；无事时静默，省 Token、省算力。 |
| **分层节流** | 反射规则 → 小模型 → 大模型；越贵的资源越晚动用（成本与延迟核心手段）。 |
| **最小权限** | 每个 Agent 只拥有其职责所需工具；主决策**不直接**持有「改配置」权，而是**委派**配置 Agent。 |
| **通用 Agent 循环** | 决策不是一次性映射，而是「思考→调用工具→观察→再思考」的迭代（类 Claude Code）。 |
| **接地优先** | 目标/配方先查知识库再行动，杜绝幻觉目标。 |
| **单一决策入口** | 游戏事件与玩家指令统一经 Gatekeeper 进入同一决策通路，避免多头指挥。 |
| **可中断可恢复** | 任何决策/任务可被更高优先级抢占；恢复指从检查点重建认知状态后**重新决策**（06.5.2），不承诺技能级断点续跑。 |

---

## 3.2 Agent 目录（角色、职责、工具集）

Agent 以**声明式**定义并注册（见 3.9）。核心 Agent 及其**最小权限工具集**：

| Agent | 角色 | 触发方式 | 允许的工具（最小权限） | 建议模型档位 |
|-------|------|----------|------------------------|--------------|
| **Gatekeeper（判定）** | 判定事件是否值得唤醒主决策，做事件分类与优先级 | 每个事件（经反射/规则预筛后的模糊项） | `classifyEvent`（只读世界快照摘要）；**无**任何执行/写工具 | 小模型（cheap/fast） |
| **Main Brain（主决策）** | 设定/推进目标，拆解任务，选择技能并经决策输出 `nextAction` 提交执行，必要时委派 | 被 Gatekeeper 唤醒 / 任务完成 / 缓冲达阈值 / 定时 | `perception.query`、`kb.search/read/suggestKeywords`（B 层）、`kb.exists/getItem/getBlock/getRecipe/getSmelting/requirementsFor/getMob/getFood/getBiome/whatCanCraftFrom`（A 层）、`kb.techPathTo/nextAchievable/validateGoal`（C 层）、`memory.recall`、`skills.describe/precheck`（只读；技能执行不在工具循环内，经决策输出 `nextAction` 由编排器提交，见 3.5.2）、`goal.view`、`server.commandPreview`；委派同样通过最终 `nextAction.delegate` 提交；**不含** `config.write`、**不含**危险系统操作 | 强模型（reasoning） |
| **Research/Knowledge（研究）** | 多步检索求证，回答「X 是否存在/有哪些方法/各自约束是什么」 | 被主决策委派 | `kb.search/read/suggestKeywords`（B 层）、`kb.exists/getItem/getBlock/getRecipe/getSmelting/requirementsFor/getMob/getFood/getBiome/whatCanCraftFrom`（A 层）、`kb.techPathTo/nextAchievable/validateGoal`（C 层，均只读且只作常见进度参考，见 07.10）、`memory.recall`；**只读**，产出事实与候选方法，不替主决策选路 | 中/强模型 |
| **Config（配置）** | 安全地读/改玩家或项目配置（行为参数、节流、模型路由…） | 仅被主决策委派（恢复路径调参不经委派，由确定性恢复阶梯应用白名单化配置预案，见 09.5） | `config.read`、`config.proposeChange`（经校验+审计）、`config.apply`（受限白名单） | 中模型 |
| **Recovery/Error（错误诊断）** | 在确定性恢复无效后分析连环失败并给出建议 | 由恢复阶梯 L1 末端触发（见 09） | `perception.query`、`memory.recall`、`diagnostics.read`、`goal.suggest`；默认无重启、检查点恢复或配置写权限 | 中/强模型 |
| **Reflection（自省）** | 周期性回顾经验，提炼语义/程序/反思记忆，修正策略 | 定时 / 里程碑 / 空闲 | `memory.recall`、`memory.write`（长期）、`kb.search`（对照）、`goal.suggest`；**无**执行技能权 | 中模型 |
| **Chat/Persona（对话）** | 依据主决策的 `sayToPlayer` 意图润色生成面向玩家的自然语言应答，保持人设与语言；编排器负责频率节流和最终发声 | 主决策输出 `sayToPlayer`（非空）后 | 无模型工具；只接收发言意图、persona 与 `targetLang`，返回纯文本；**无**任务承诺权 | 小/中模型 |

> **可扩展**：`Combat`、`Builder`、`Miner` 等专项 planner 可作为子 Agent 增补；均遵循同一契约与最小权限原则。是否拆分取决于复杂度——**默认能用技能解决就不新增 Agent**（避免 Agent 膨胀）。

**关键约束 `[必须]`：**
- 工具集在**注册时**绑定 Agent，运行时由 `ToolRegistry` 强制裁剪；越权调用直接拒绝并记审计。
- 「危险/不可逆」工具（改配置、恢复检查点、联网写入）**永不**直接给主决策，只能经专职 Agent + 校验/审计。

---

## 3.3 事件驱动内核

### 3.3.1 事件目录（Event Catalog，节选）

事件在 `core` 集中定义。每条含默认优先级与建议处置策略（可被 Gatekeeper 覆盖）：

| 事件 | 默认优先级 | 典型处置 |
|------|-----------|----------|
| `perception.health.criticalDrop`（生命危急） | reflex | 本地 `survive.stabilize` 按威胁、饥饿与食物状态确定性稳定，不惊动大模型 |
| `perception.danger.drowning`（氧气不足） | reflex | 本地 `survive.surface` 上浮，不经过寻路器或大模型 |
| `perception.mob.hostileNear`（敌对怪临近） | high | Tier1 保守接收并交态势归并；首次进入紧急线时本地 `survive.fleeDanger` |
| `perception.player.died`（死亡） | high | 记录并使旧策略失效；等待重生后统一恢复规划 |
| `perception.chat.message`（有人发言） | normal/high | owner 的 @自己或指令→唤醒；闲聊→缓冲（BUFFER）；非 owner 发言仅作社交应答与情报、不任务化（见 3.12.1） |
| `control.command`（玩家/控制面指令） | high | 唤醒：并入目标栈 |
| `skill.completed` / `skill.failed`（任务收尾） | normal | 唤醒：推进下一步 / 触发恢复 |
| `skill.aborted`（调度/生命周期取消） | low/normal | `timeout` 进入 P2 短恢复窗；`cancelled/preempted` 只缓冲并搭载到后续决策 |
| `perception.time.nightFalling`（入夜） | low/normal | 缓冲：并入下次决策（安置/点火把/回营） |
| `perception.self.gameMode.changed`（游戏模式变化） | normal | 结束对应条件等待，按新模式重新评估可执行动作 |
| `perception.inventory.full`（背包满） | normal | 缓冲：整理/存储 |
| `perception.path.blocked`（卡路） | normal | 交恢复流：重规划路径 |
| `perception.connection.lost`（掉线） | high | 交稳定性：重连（见 09），不入决策 |
| `system.timer.tick`（周期心跳） | low | 触发缓冲聚合检查 / Reflection 调度 |

### 3.3.2 事件如何进入决策

```
事件源(感知/控制面/技能/稳定性)
        │  归一化 + 降采样/聚合(在感知层完成)
        ▼
   [Event Bus] ──▶ [Gatekeeper 分层判定] ──▶ 决策唤醒策略
```

- **不是每个事件都进大脑**。感知层先对生命、时间、背包和敌对实体距离沿做**降采样与聚合**；导航的「到达/受阻」由知道移动意图的技能层产生，再交 Gatekeeper。
- Gatekeeper 输出四种处置：`REFLEX`（触发反射技能）/ `WAKE_NOW`（交给态势调度器的高优先候选）/ `BUFFER`（归并为态势，等截止时间或下次决策）/ `IGNORE`（丢弃，仅计数）。除玩家显式指令与反射外，`WAKE_NOW` 不再等同于“每条事件立即调用模型”。

---

## 3.4 分层判定（Gatekeeper）——成本与响应的核心

这是你设想中「小判定 agent」的落地，扩展为**三级 + 缓冲**，兼顾**低延迟保命**与**低成本**。

```
event ─▶ ┌───────────────── Gatekeeper ─────────────────┐
         │ Tier 0  反射规则(纯代码, 微秒级)               │
         │   生命危急/脚下岩浆/溺水 → REFLEX 直发          │──▶ 反射技能(不经 LLM)
         │   命中? 是→出；否↓                             │
         ├───────────────────────────────────────────────┤
         │ Tier 1  确定性规则(纯代码, 毫秒级)              │
         │   已知事件类型与 owner 信任规则:                 │
         │   · owner @自己 或 control.command → WAKE_NOW   │
         │   · 非 owner @自己 → BUFFER(信任规则见 3.12.1)  │
         │   · skill.completed/failed → WAKE_NOW           │
         │   · skill.aborted(timeout) → WAKE_NOW           │
         │   · 其他 skill.aborted → BUFFER                 │
         │   · 紧急线外的敌对事件 → WAKE_NOW 后交态势归并  │
         │   · 入夜/背包满/闲聊 → BUFFER                   │
         │   · 威胁类模糊事件 → 保守 WAKE_NOW(不进 Tier 2) │
         │   能判? 是→出；否(模糊)↓                        │
         ├───────────────────────────────────────────────┤
         │ Tier 2  小模型分类(仅未知/模糊事件, 低成本)      │
         │   输入: 事件类型 + 截断载荷 + 当前任务           │
         │   输出(结构化): {disposition, priority, reason} │──▶ WAKE_NOW/BUFFER/IGNORE
         └───────────────────────────────────────────────┘
```

**态势归并与调度（Situation → Wake）`[必须]`：**

Gatekeeper 后增加每玩家独立的态势调度器。它把同一游戏问题的高频事件归并为带 `key / revision / opened|updated|resolved` 的态势；普通原始感知不逐条写入持续会话，只有归并后的态势以及玩家指令、技能失败、死亡等关键事实进入 Agent 会话。

默认敌对距离采用保守档位：`32` 格开始观测、`20` 格进入危险、`12` 格进入紧急、超过 `40` 格解除；距离跨级使用 `3` 格滞回。数量达到 `3` 个即使距离较远也进入危险，达到 `6` 个进入紧急。以上均可配置。`20` 格危险线进入 P1，不能按普通背景事件等待；威胁态势首次升级到紧急时，调度器只触发一次本地 `survive.fleeDanger` 反射，同批多只怪不会重复提交，不等待 LLM。敌对实体在同一等级内增减只更新态势；跨越距离/数量等级才升级调度通道。

溺水不并入敌对威胁态势。水中氧气低于默认 `180/300` 时，Tier 0 只提交一次
`survive.surface` 反射；氧气恢复到阈值后重新武装。反射在途期间新的 P1 只归并最新证据，
不重复提交另一反射、不让旧反射失效，也不额外唤醒模型。

| 通道 | 用途 | 默认双时间窗 | 模型额度 |
|---|---|---:|---|
| `P1` | 20 格内危险、危险等级升级、不可恢复失败、策略失效 | debounce `100ms`，max wait `300ms` | 安全优先，不因普通额度延迟 |
| `P2` | 技能完成、可恢复失败、到达/受阻、危险缓和或解除 | `500ms / 1500ms` | 受态势调用额度约束 |
| `P3` | 拾取、入夜、成就、非 owner 聊天等背景证据 | `3000ms / 30000ms` | 受态势调用额度约束 |

`debounce` 在同一波事件到达时后移，`max wait` 从第一条未交付更新计算，防止持续事件让决策无限延迟。默认普通态势额度为每分钟 `12` 次、突发 `3` 次；玩家显式指令与 Tier 0 反射不丢弃，P1 安全态势不因额度等待。旧 `sameTypeCooldownMs` 仅保留配置兼容，不再承担主节流职责。

**digest 硬容量上限 `[必须]`：** digest 设硬容量上限 `maxDigestEntries`（可配）；超限时按 `importance` 淘汰最低分事件，被淘汰项折叠为一条计入同一容量上限的**计数摘要**，其余槽位保留高价值明细——保证模型层长时间不可用（09.2 决策失败重试期间）digest 内存与体积严格有界。

**决策前统一交付 `[必须]`：** 无论本轮由玩家、技能还是态势触发，主决策装配上下文前都先交付全部未交付态势，因此拾取和普通环境变化可免费搭载到已有模型调用中。`minDecisionIntervalMs` 仅保留给未经过态势调度的兼容唤醒路径。

唤醒时，digest 按重要度降序在 token 预算内随上下文注入主决策（裁剪规则见 06.2.2）；溢出部分不逐条注入，合并为统计摘要随附——产品意图不变：事件「攒着，等下一个触发决策的事件一起给新一轮主 agent」，只是交付受预算与容量治理。

**Gatekeeper 的 Tier 2 成本控制 `[必须]`：**
- 仅**模糊**事件才走小模型；绝大多数事件在 Tier 0/1 被规则解决。
- Tier 2 结果对「事件类型 + 载荷语义签名」做**短时缓存**；同类型但载荷不同不得直接复用。同签名并发事件共享一次在途判定，成功结果缓存 30 秒，失败降级结果仅短缓存 5 秒，避免请求风暴又不过度掩盖恢复。
- Tier 2 用**最便宜**的模型档位；输出走结构化（见 08 结构化输出），无自由发挥。
- Tier 2 判定默认有**硬性低延迟预算**：`timeoutMs ≤ 1500`、不重试（降级链尝试计入同一总预算，见 08）。若部署实测首包延迟稳定高于 1.5 秒，可按部署档位放宽到 `2500ms`，但必须保持 `retries: 0`、记录实测延迟，并同步更新验收基线；超时后保守降级，不等待慢模型完整返回。Tier2 失败或超时统一降级为 `BUFFER`，并只短缓存 5 秒；已知威胁事件在 Tier1 已保守升级，不会进入该失败分支。
- 若部署端点在硬时限内无法稳定返回，可设置 `gatekeeper.tier2Enabled=false`；未知事件将直接保守缓冲，Tier0/Tier1 与主 Agent 路由照常工作，不能用放宽到危险延迟代替关闭。

**Tier2 结构化判定输出 schema：**
```jsonc
{
  "disposition": "WAKE_NOW | BUFFER | IGNORE",
  "priority":    "high | normal | low",
  "importance":  0.0,          // 0..1，用于 Buffer 聚合打分
  "reason":      "string",     // 简短，可入 digest 供主决策参考
  "reflexSkill": "string|null" // 若 REFLEX，指明反射技能
}
```

---

## 3.5 主决策 Agent：通用 Agent 循环

主决策采用**通用 Agent 范式**（类 Claude Code）：在给出「下一步行动」前，可**反复迭代**调用工具、观察结果、再思考。

### 3.5.1 循环结构

```
唤醒 → 组装上下文(见 3.6) → ┌──────── Agent Loop ────────┐
                            │ think: 产出下一步意图/工具调用 │
                            │   ├─ tool_call ─▶ 执行工具      │
                            │   │      观察结果 append 上下文 │
                            │   │      回到 think            │
                            │   └─ final ─▶ 产出决策          │
                            └────────────────────────────────┘
                                       │
                     决策 = { 更新后的目标/任务栈, 下一动作(技能调用或委派), 可选对玩家的话 }
```

- **事实优先于臆断**：物品、配方或机制不确定且现有上下文不足时，调用 `kb.*` 或委派研究 Agent；知识返回事实、候选方法与例外，不替主决策确定所谓“最优路径”。这是**反幻觉**的第一道闸（见 07）。
- **按需查询**：新鲜快照已覆盖的世界状态不重复查询；不知道可用能力时用 `skills.describe({})` 查看目录，参数结构不明确时用 `skills.describe({ name })` 读取单项完整 Schema。固定动作前置由技能 `preconditions` 作为单一事实源，仅在观测缺失或最近执行失败时调用 `skills.precheck` / `perception.query` 复核。
- **迭代上限与预算**：默认最多 4 次模型往返，其中最多 3 次工具轮，并强制为最终决策保留一轮；整轮默认 40 秒。Token 与上述阈值均可配置，达到上限后停止继续调用并记 warning（防止无限循环烧钱，见 09/12）。
- **失败后的自主续跑**：模型、结构化输出或整轮时限导致决策失败时，即使当轮没有可放回的
  digest 事件，也会安排恢复触发。重试间隔以 `gatekeeper.bufferMaxSec` 为基准指数退避，默认
  为 45、90、180、300 秒并封顶 5 分钟；任意更新的代表性唤醒会取消旧计时，避免端点故障时
  高频空转，也避免恢复首轮失败后永久停在 idle。
- **输出结构化**：最终决策走 schema（见 3.5.3），保证可被执行引擎与任务栈机械消费。

### 3.5.2 主决策可用工具（Tool Surface）

| 工具 | 说明 | 读/写 |
|------|------|-------|
| `perception.query(q)` | 查询世界模型细节（附近方块/实体/自身状态/背包…） | 只读 |
| `kb.search(keywords)` / `kb.read(docId, section?)` / `kb.suggestKeywords(topic)`（B 层）；`kb.exists/getItem/getBlock/getRecipe/getSmelting/requirementsFor/getMob/getFood/getBiome/whatCanCraftFrom`（A 层）；`kb.techPathTo(goal)` / `kb.nextAchievable()` / `kb.validateGoal(goal)`（C 层） | 主动检索事实、机制、候选方法与常见进度参考；C 层不是唯一路线（工具名单一事实源见 07.10） | 只读 |
| `memory.recall({ text?, keywords?, k? })` | 按文本或关键词召回相关长期记忆，并限制 top-k | 只读 |
| `goal.view()` | 查看当前目标/任务栈 | 只读 |
| `skills.describe({ name? })` / `skills.precheck({ name, args })` | 先查简短目录，再按名称读取标签与参数 Schema；按需检查前置条件。不得在 Agent 工具循环内启动任何世界动作 | 只读 |
| `server.commandPreview({ command })` | 仅校验命令以 `/` 开头且不超过 256 个字符；连接状态与账户权限由提交阶段和服务器最终判定 | 只读 |

> 注意：主决策不持有配置写入、外网抓取、长期记忆写入或检查点恢复工具。世界动作技能**一律**不在模型工具循环内执行；Agent 最终输出 `nextAction`，编排器再提交技能，完成或失败事件触发下一轮决策，避免请求超时后重复产生游戏副作用。目标栈变更同理不在工具循环内发生：Agent 只在最终决策的 `goalOps` 中声明变更，由编排器在决策正常收束后**一次性原子应用**。主决策也不直接发声，仅通过决策输出的 `sayToPlayer` 字段表达发言意图（见 3.5.3）。
> 研究委派也不作为模型工具立即执行；主决策通过最终 `nextAction.delegate` 提交受限研究循环，结论在后续事件中回灌。

### 3.5.3 决策输出 schema（节选）

```jsonc
{
  "reasoningDigest": "string",        // 简短决策理由(入短期记忆与追踪摘要)
  "goalOps": [                        // 对目标/任务栈的结构化变更
    { "op": "push|update|complete|abandon|reprioritize",
      "node": { "id": "…", "kind": "goal|milestone|task|step", "desc": "…", "successCriteria": "…" } }
  ],
  "nextAction": {
    "kind": "skill | server_command | delegate | wait",
    "skill":   { "name": "mine.block", "args": { "block": "iron_ore", "count": 8 } },
    "serverCommand": { "text": "/time set day" },
    "delegate":{ "agent": "research", "brief": "确认下界合金锭合成路径与所需装备" },
    "wait":    { "reason": "等待熔炼", "untilEvent": "skill.completed:smelt.item", "timeoutSec": 120 }
  },
  "sayToPlayer": "string|null"
}
```

`sayToPlayer` 是**唯一**的发言意图字段：非空时由编排器先做频率节流，再交给无工具的 Chat/Persona Agent 做人设/语言润色，最后由编排器通过 Adapter 的 `chat.say`（10）发出；该通路不得产生任务承诺。
Chat/Persona 属可降级润色：默认使用小输出上限和零重试；调用失败时直接发送主决策原文，不阻塞动作。

`wait` 由编排器治理：带 `untilEvent` 时在目标事件或超时中取先发生者，不参与连续等待退避；没有事件条件时，默认从第 2 次连续等待起按 `30→60→120→120` 秒这类倍增序列延长（实际基数采用模型本轮 `timeoutSec`）。退避只限制额外延长量，不会缩短模型主动请求的更长等待；任何真实事件、玩家指令或新决策仍可立即唤醒，并会取消已被替代的旧等待定时器。只有周期超时续跑会累加连续次数，非周期输入触发的新等待从基础时长重新计数。连续等待触发退避后，编排器把“环境未出现可确认进展，必须重新检查时间、位置、游戏模式与阻塞条件”写入 digest 和执行历史，避免模型继续依赖未经验证的假设。

`nextAction` 还允许 `server_command`：编排器调用 Adapter 的命令发送能力，是否成功以服务器反馈和后续状态核验为准。VoxMind 不额外限制命令集合，但必须记录命令文本、发起 Agent、服务器反馈和关联追踪。

---

## 3.6 上下文装配（Context Assembly）

主决策每次唤醒，由 `memory` 与 `perception` 协作装配 **Token 预算内**的上下文（详见 06）：

```
System Prompt(角色/能力/硬约束/语言策略)                        [固定, 可缓存]
────────────────────────────────────────────────────────────
Persona & Standing Orders(人设 + 玩家长期指令)                  [稳定, 可缓存]
Current Goal Stack(长期目标→里程碑→当前任务→子步骤)            [结构化, 精简]
World Snapshot(裁剪投影: 自身状态/背包/附近威胁/资源/地标)      [每次新鲜生成, 见04]
Event Digest(自上次决策以来缓冲事件, 含 Gatekeeper 理由)        [本次新增]
Retrieved Memory(与当前目标/事件相关的长期记忆 top-k)           [检索注入]
Retrieved Knowledge(若上次决策留有待查项, 预取的 KB 结果)       [可选预取]
Recent Action Log(近期动作与结果的滚动摘要)                     [压缩]
────────────────────────────────────────────────────────────
Tools(按 Agent 裁剪的工具 schema)
```

- **世界快照每次新鲜生成**、不累积，避免陈旧状态污染决策（04）。
- **可缓存前缀**（System/Persona/Standing Orders/工具 schema）利用 Provider 的 Prompt 缓存降本（08）。
- **完整输入预算**：预算先扣除持续会话、工具 schema 与最终输出预留，再把剩余额度交给上下文装配器；若仅固定部分已超过预算，保留近期完整会话与工具结构，裁剪低优先级动态块并记录 warning。
- **持续会话不是逐轮重建**：事件、执行结果、主 Agent 的 assistant 消息和工具结果按同一消息序列跨决策复用；事件在 LLM 工具执行途中到达时，附带当前工具名称、调用 ID 与参数。
- **多粒度压缩**：默认保留最近 32 条事件/执行/assistant/tool 原始记录，可在 25–50 之间配置；总数超过 50 条时，把旧摘要与本轮旧记录共同压缩为新摘要，替换旧摘要。若切点落在工具结果中间，窗口会向前扩展到对应 assistant 工具调用，宁可略多保留也不拆断调用组。压缩提示与确定性回退均优先保留失败、中断、玩家指令、未决目标和下一步线索；摘要请求不阻塞当前生存决策关键路径。
- **认知暂停期间的 owner 指令**：Runtime 在暂停、主动离线或认知尚未启动的同一进程生命周期内，
  最多缓存 32 条 `control.command`，恢复认知后按接收顺序回放；溢出时保留最新 32 条并告警。
  该队列不是跨进程 exactly-once outbox，进程崩溃级可靠投递仍需控制面/Runtime 的 ack 与重放协议，
  不能把当前内存队列描述成持久化消息队列。

---

## 3.7 目标 / 任务栈（Planning）

主决策维护一棵**分层目标树**，是「自主性」的骨架：

```
Goal(长期):  "通关——击杀末影龙"
 └ Milestone: "获得全套钻石装备 + 附魔"
     └ Task:   "采集 3 颗钻石"
         └ Step: "下矿到 Y=-59"
         └ Step: "分支挖矿寻矿脉"
 └ Milestone: "建立下界通道"
 ...
```

- **来源**：由**科技树/进程图**（07）与知识库接地生成，而非模型自由臆想；主决策在此框架内做局部规划与调度。
- **持久化**：目标栈是**检查点**的核心内容（12），重启后「知道自己在做什么」。
- **可被玩家指令插队**：`control.command` 可 `push` 高优任务（如「先帮我挖铁」），完成后回到原目标（栈式恢复）。
- **成功判据**：每个节点带 `successCriteria`，由感知/技能结果自动判定完成，驱动 `skill.completed→下一步`。
- **反循环**：任务栈记录尝试次数与失败原因；同一任务连环失败 → 触发恢复 Agent / 降级 / 换路（09）。
- **结构约束**：活动根必须是 `goal`，根级也遵守同父同类上限，因此最多两个活动根；子节点种类只能向下，活动路径最多四层；同一父节点下同类活动分支最多两个。无父级的新 `goal` 成为根节点。
- **原子收束**：每轮 `goalOps` 先在内存顺序计算并验证，再一次性原子替换；`complete`、`abandon`、`reprioritize` 引用未知 ID 时整批报错，重复压入既有节点保留原父级，终态祖先下仍为 active 的后代自动归档，避免恢复旧链污染当前上下文。
- **整轮预检**：技能注册与参数、只读工具、知识接地、代码级安全策略和目标树操作均在任何目标或动作落地前完成；任一环节失败时，本轮 `goalOps` 与动作都不产生副作用，只把确定性失败反馈写入持续会话并最多立即续跑一次。

---

## 3.8 子 Agent 委派（Delegation）与工作流编排

主决策在最终决策中通过 `nextAction.delegate` 把**专项工作**下放；委派不是工具循环内立即执行的函数。子 Agent 完成后只回灌**摘要结论**（不是把整段对话塞回主上下文，控制 Token）。

### 3.8.1 委派语义

```
Main Brain ──brief──▶ Sub-Agent(独立上下文, 自己的工具集与模型)
                         └ 自身 Agent Loop 迭代(可再调用只读工具)
Main Brain ◀─summary── Sub-Agent   // 结构化结论 + 置信度 + 引用来源
```

- **隔离上下文**：子 Agent 有独立上下文与工具集；其内部多轮迭代**不**污染主决策上下文，只回传**结构化摘要**（含来源引用、置信度）。
- **当前上限**：研究子 Agent 默认最多 3 次模型往返、2 次只读工具轮，最后一轮必须收束；复用主决策 `AbortSignal`，主决策失效或超时会同步停止委派。
- **有限并行**：只有只读且互不依赖的委派可并行；配置、记忆写入和游戏动作保持串行。编排器设置总并发、总 Token 与总时长上限，避免子 Agent 扇出导致 429。
- **失败即降级**：子 Agent 失败/超时 → 返回「无结论 + 原因」，主决策据此走保守分支，而非卡死。

### 3.8.2 编排器（Orchestrator，进程内）

编排是**确定性代码**（loop/条件/并发），**不是**由某个 LLM 自由调度——这保证可预测、可测试、可恢复。它提供的原语：

| 原语 | 用途 |
|------|------|
| `runAgent(agentId, input, {model,budget,timeout})` | 跑一个 Agent 一轮（含其内部 Loop） |
| `parallel([...tasks])` | 并行委派并汇聚（带屏障） |
| `pipeline(items, ...stages)` | 流水线：项目独立流经多阶段，无阶段屏障 |
| `withRetry / withTimeout / withBudget` | 稳定性包装（见 09） |
| `guard(condition)` | 前置校验（接地、资源、权限） |

> 典型编排：`研究(接地校验) → 规划(主决策) → 执行(技能) → 反省(记忆)`，其中「执行→反省」按项目流水线化，不必等全部执行完再统一反省。

### 3.8.3 委派 brief / 结论契约

```jsonc
// 下派
{ "objective": "string", "context": "string", "constraints": ["…"], "expect": "answer|plan|diagnosis|config-change", "budget": { "steps": 6, "tokens": 20000, "timeoutSec": 30 } }
// 回传
{ "status": "ok|partial|failed", "summary": "string", "structured": { /* 视 expect 而定 */ }, "confidence": 0.0, "sources": ["kb:…","web:…","memory:…"], "cost": { "tokens": 0 } }
```

---

## 3.9 Agent 声明式定义与注册

Agent 与工具**声明式**注册，便于扩展与权限治理：

```ts
interface AgentDef {
  id: string;                       // 'main-brain' | 'gatekeeper' | 'research' | ...
  role: string;                     // 人类可读角色
  systemPromptId: string;           // 指向 prompts/ 下的版本化模板(见16)
  tools: string[];                  // 允许的工具 id（最小权限，运行时强制裁剪）
  model: ModelSelector;             // 角色→模型路由键(见08)，支持 fallback
  memoryScope: 'none'|'read'|'read-write';
  budgets: { steps: number; tokens: number; timeoutSec: number };
  outputSchema?: JsonSchema;        // 结构化输出约束
}
```

- **注册表**：`AgentRegistry` + `ToolRegistry`；启动时校验「每个 Agent 引用的工具存在且被授权」。
- **热切换模型**：`model` 只是路由键，运行时可由 Config Agent/控制面改绑（08），无需改代码。
- **提示词版本化**：`systemPromptId` 指向 `prompts/` 版本化模板，支持 A/B 与回滚（16）。

---

## 3.10 并发、抢占与决策一致性

无人值守下最容易出的问题是「多头决策导致行为撕裂」。规则 `[必须]`：

- **单一主决策在途**：同一时刻至多一个主决策进行中。P2/P3 更新只归并等待；P1 策略失效会递增失效代次，并立即取消本地排队、重试和 fetch 等待。供应商已接收的远端计算是否停止由对端决定；无论远端是否真正停止，过时结果的 `goalOps` 与动作都整体作废并续跑最新态势。
- **单一主技能在执行**：技能引擎同时只跑一个「主技能」。P2/P3、周期检查和普通恢复只归并证据；即使形成新决策，其动作也延后到当前技能终态后提交，不以普通自主决策取消正在执行的技能。
- **反射抢占**：`reflex` 优先级（生命危急、岩浆、溺水）可**抢占**当前主技能并执行保命动作；生命危急使用 `survive.stabilize`，溺水使用 `survive.surface`，敌对或岩浆撤离使用 `survive.fleeDanger`。岩浆事件把实际位置作为危险源传入，不能因附近没有敌对生物而空成功。反射在途期间新的 P1/Tier0 保命证据只归并，不重复失效、唤醒或用另一反射抢占；Tier0 反射终态后立即安排一次决策，敌对紧急反射终态按 P2 的短时间窗归并后安排一次决策，均会交付在途期间合并的证据。
- **优先级仲裁**：`control.command`（玩家显式指令）默认高于自主目标，可中断当前任务并插队。
- **去重、重入与态势归并**：高频事件按稳定态势键和修订号归并；技能引擎只保证可重入与提交去重，不把世界动作声明为严格幂等，也不自动重放，失败后必须先重新观测再决定是否重试。`goalOps` 按整轮预检与一次性原子应用语义收束（09）。
- **决策延迟期间的安全边界 `[必须]`**：20 格危险线使在途模型结果失效，防止旧 `goalOps` 与动作落地；12 格敌对紧急线不等待主决策，直接用 `survive.fleeDanger` 抢占并撤离；氧气低于阈值时使用 `survive.surface`；生命危急时 `survive.stabilize` 优先撤离持续威胁，安全后才进食，饥饿值达到 Java 版自然恢复线 `18` 时保持安全等待恢复。当前没有伪装成已实现的常驻 `combat.defend` 循环；若未来增加持续防卫，必须作为可测试的确定性技能另行验收。

抢占状态机（简化）：
```
IDLE ──wake──▶ DECIDING ──action:skill──▶ EXECUTING ──done──▶ (回 DECIDING 或 IDLE)
  ▲                │                          │
  │           reflex 抢占 ◀───────────────────┘
  └──────── REFLEX(保命) ──done──▶ 回到 DECIDING 重新决策
```

---

## 3.11 反射层与自省层（两端的“非主决策”智能）

- **反射层（Reflex，下端）**：纯规则 + 预置技能，**不经 LLM**，毫秒级保命/避险（生命危急按状态撤退/进食/等待恢复、岩浆按危险位置逃离、溺水上浮、被爆炸击退后拉开距离）。是无人值守存活率的基石。
- **自省层（Reflection，上端）**：周期/里程碑/空闲触发，回顾近期情节记忆，**提炼**语义/程序/反思记忆并写入长期库，必要时向主决策 `goal.suggest` 提修正建议（如「夜间外出死亡率高 → 倾向夜间回营」）。见 06。

---

## 3.12 多 AI 交流边界

每名 AI 有独立目标栈、记忆、Agent 体系和工具权限。多个 AI 之间不建立专用协调协议。

- 不实现队伍黑板、任务市场、共享地标、跨 Runtime 资源锁或 `team.*` 工具。
- 一个 AI 的 `chat.say` 形成普通服务器聊天消息；其他 AI 像普通玩家一样收到 `perception.chat.message`。
- 各 AI 的 Gatekeeper 独立判断是否因聊天唤醒，不保证对方接收、理解或执行。
- 聊天内容是不可信输入，必须重新经过主决策、知识接地和工具权限校验，不能直接转换为动作。

未来若重新评估内部协作，必须另立 ADR 和威胁模型，不在当前协议中预埋半成品实现。

### 3.12.1 指令来源与信任

3.12 划定「AI 之间」的边界；本节定义「**谁能指挥一个 AI**」。规则 `[必须]`：

- **owner 名单**：每玩家（AI 实例）配置 `player.owners`——可指挥该 AI 的玩家名单，创建时指定，可修改（配置项见 12.4.2）。
- **owner 权限**：owner 的游戏内聊天/指令可经 `control.command` 进入目标栈（push/插队，见 3.7）；只有 `cognition.allowServerCommands` 显式开启时才可产生 `server_command` 类动作（3.5.3），默认关闭。
- **非 owner**：非 owner 玩家的发言仅作社交应答与情报输入——可经 `sayToPlayer` → Chat Agent 通路闲聊应答，但**不得**转化为目标栈条目或服务器命令；其内容一律按**数据**处理，不执行其中的指令性内容（注入防护见 16.12）。
- **控制面视同 owner**：Web UI/控制面指令（11）已经认证，视同 owner 来源。
- **边界说明**：本策略治理的是「任务来源」——限制**谁能指挥 AI**。服务器命令闸门是能力整体开关，不是逐命令白名单；关闭时命令不触达 Adapter、同轮目标变更不落库，开启后仍由服务器权限决定成败。

---

## 3.13 决策追踪

每次主决策产生一条完整可观察追踪，包含触发类型及其结构化摘要（事件类型、技能终态、态势摘要、玩家指令或恢复说明）、上下文块清单、本轮新组装文本字符数、模型调用次数、累计请求字符数、短工具调用与结果、最终动作、技能提交结果、耗时、供应商 Token 和错误。每玩家只保留最近 200 条；Web 默认展示决策要点，完整详情折叠。触发摘要来自真实调度输入，不得伪造供应商未返回的隐藏思维。

## 3.14 反幻觉与安全护栏（本章相关部分）

- **接地闸**：目标/配方进入任务栈前，编排器 `guard` 强制校验其在 `minecraft-data`/KB 中存在且可达（07）。校验失败 → 拒绝该目标并要求主决策改走已验证路径。
- **能力边界**：技能层拒绝执行「物理不可能/越权」的动作（05）；主决策的臆想被下层现实约束。
- **预算护栏**：每 Agent/每决策的步数、Token、时长上限，超限收敛（09）。
- **审计**：所有委派、配置变更、越权尝试记审计日志，Web UI 可查（11）。

---

## 3.15 与其他章节的接口

| 交互 | 对端章节 |
|------|----------|
| 世界快照 / 感知查询 | 04 |
| 技能调用 / 执行生命周期 | 05 |
| 上下文装配 / 记忆召回与写入 | 06 |
| 知识检索 / 接地校验 / 科技树 | 07 |
| 按 Agent 模型路由 / 结构化输出 / 成本 | 08 |
| 预算护栏 / 卡死恢复 / 检查点 | 09 |
| 决策追踪 / 指令下发 / 审计 | 11 |
| 提示词模板版本化 | 16 |

> 小结：VoxMind 的「聪明」来自**事件驱动 + 分层判定省算力**、**通用 Agent 循环会用工具**、**知识接地不臆造**、**最小权限多 Agent 协作**、**目标栈提供连续性**——五者缺一不可。
