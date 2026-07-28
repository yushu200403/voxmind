# 06 · 记忆与上下文管理

> 你要求：完善的上下文管理与压缩作为**短期记忆**，类 mem0 的**长期记忆**，保证重启/出错后仍保有以前的记忆，且**显式考虑多 Agent 协作**。本章据此设计三层记忆体系与其持久化恢复。

对应架构层：`02-architecture.md` 的 **L5 认知支撑服务 · Memory**。服务对象是 03 的各 Agent。

---

## 6.1 记忆总览：三层 + 一个黑板

```
┌──────────────────────────────────────────────────────────────┐
│  Working Memory (短期/工作记忆)                                 │
│   · 持续 Agent 会话 + 上下文装配/压缩；最近 40 条保真，跨重启恢复 │  半持久
├──────────────────────────────────────────────────────────────┤
│  Blackboard (跨 Agent 共享工作区)                               │
│   · 世界模型(04) + 本轮共享事实/子Agent结论；生命周期 = 会话     │  半持久
├──────────────────────────────────────────────────────────────┤
│  Long-term Memory (长期记忆, mem0 式)                           │
│   · 情节/语义/程序/反思；全文+结构化检索，向量可选；长期持久     │  持久
└──────────────────────────────────────────────────────────────┘
                         ▲
                 Checkpoint(检查点): 目标栈 + 信念游标 + 记忆游标 → 重启恢复
```

| 层 | 存储 | 谁写 | 谁读 | 跨重启 |
|----|------|------|------|--------|
| Working Memory | 内存 + 玩家级 KV 会话快照 | 主 Agent / 上下文装配器 | 当前 Agent | 是（压缩摘要 + 最近 40 条） |
| Blackboard | 内存 + 周期落盘 | 感知层 / 子 Agent 结论汇聚 | 全体 Agent（只读为主） | 部分（关键部分入检查点） |
| Long-term | 每玩家 SQLite（所有部署形态，含 FTS5，见 12.1.1）+ FTS/结构化索引；向量为可选增强 | Reflection / 记忆写管线 | 经 `memory.recall` | 是 |

---

## 6.2 短期记忆：上下文装配与压缩

**目标**：在**Token 预算**内，为某个 Agent 的某次调用装出「信息量最大、噪声最小、最新鲜」的上下文（呼应 03.6）。

### 6.2.1 装配管线
```
Assemble(agent, trigger) =
  system(agent)                                   // 角色/硬约束/语言策略  [可缓存前缀]
  + persona + standingOrders                      // 人设 + 玩家长期指令    [可缓存]
  + goalStack.project()                           // 目标栈精简投影
  + world.snapshot(profileFor(agent), budget)     // 世界快照(04, 每次新鲜)
  + eventDigest                                   // Gatekeeper 缓冲事件(03)
  + memory.recall(queryFrom(goal,events), k)      // 长期记忆 top-k 注入
  + knowledgePrefetch?                            // 上轮遗留待查项的预取(07)
  + conversationHistory                            // 事件/执行结果/assistant/tool 持续会话消息
  + actionLog.rollingSummary()                    // 近期动作滚动摘要
  → fit(tokenBudget)                              // 预算裁剪(按优先级)
```

### 6.2.2 压缩策略 `[必须]`
- **世界状态不累积**：每次用**新鲜快照**替换旧快照（04），杜绝陈旧状态堆积。
- **滚动摘要（rolling summarization）**：动作/对话历史超过窗口时，用小模型把「较旧片段」压成结构化摘要（保留：做了什么、结果、学到什么、未决项）。
- **持续会话窗口**：主 Agent 最近 40 条消息以原始消息保留；达到 51 条时，将旧段与既有摘要交给 `memory-extract` 小模型生成新摘要，摘要替换旧段，继续保留最近 40 条。模型不可用时使用带失败/中断优先级的确定性摘要并记录告警。
- **分级保真**：近期高保真，久远低保真（摘要）；关键节点（死亡、里程碑、失败教训）**锚定不压缩**或优先保留。
- **预算裁剪优先级**：`硬约束 > 当前目标/任务 > 威胁/自身状态 > 事件digest > 检索记忆 > 环境细节 > 远期历史`。
- **执行历史保真**：最近会话消息由主 Agent 以多轮 user/assistant/tool 序列提供；压缩摘要与最近 40 条消息作为单独的会话前缀，不与新鲜世界快照混写。
- **去重**：与世界快照重复的信息不在历史里重复陈述。
- **可缓存前缀**：system/persona/standing orders/工具 schema 固定在前，命中 Provider 的 Prompt 缓存（08）降本。

### 6.2.3 溢出保护
当即便压缩仍超预算：丢弃最低优先级块并记 warning；绝不截断到破坏结构（保证 JSON/工具 schema 完整）。这是**成本 + 稳定**双重护栏。

---

## 6.3 长期记忆：mem0 式设计

### 6.3.1 记忆类型
| 类型 | 内容 | 例子 |
|------|------|------|
| **情节（Episodic）** | 发生过的事件/经历（带时空戳） | 「在 [X,Y,Z] 被苦力怕炸死，损失铁镐」 |
| **语义（Semantic）** | 关于**这个世界**的事实/信念 | 「主营地在 [124,63,-88]」「附近沙漠村庄坐标…」「Y=-59 找到过钻石」 |
| **程序（Procedural）** | 学会的、行之有效的做法 | 「夜间外出前先备好盾与食物」「打苦力怕用攻击后立即后撤」 |
| **反思（Reflective）** | 提炼的教训/策略偏好 | 「雷暴天减少户外活动」「优先补足护甲再深挖」 |

> 语义记忆与**世界地标**（04）打通：营地、箱子、矿点、村庄、传送门坐标是最常用的语义记忆。

### 6.3.2 写入管线（extract → resolve → store）
不是把所有对话都塞进库（那会噪声爆炸），而是**提炼**：
```
情节素材(动作日志/事件/子Agent结论)
   │  (a) Extract：小/中模型从素材中抽取“值得长期记住的记忆候选”(结构化)
   ▼
候选记忆[{type, content, evidence, entities, coords?, importance, ttl?}]
   │  (b) Resolve：与既有记忆做 语义+键 匹配 → ADD / UPDATE / MERGE / DELETE / NOOP
   │        （自研增量维护，参考 mem0 2025 论文版管线：新事实更新旧信念，矛盾以更新为准并留痕。
   │          注：mem0 官方 2026-04 起已改为 single-pass ADD-only（不再 UPDATE/DELETE），并有官方
   │          Node SDK `mem0ai` v3.x；保留 resolve 阶段是本项目的有意选择，正因其实现难度高，
   │          MVP 允许先走 ADD-only + 检索排序 + 软遗忘的降级路径，resolve 作为增强逐步上线）
   ▼
   (c) Store：写 结构化行(SQLite) + 元数据(来源/时间/置信/importance)；向量嵌入 [可选]
         （向量启用前提 = 08 的 embedding 路由已配置且对应后端通过 6.3.3 的跨平台与恢复测试；
           未启用时不写向量，仅落 FTS/结构化行）
```
- **默认（无向量）形态的 Resolve 算法** `[必须]`：向量未启用时（6.3.3 基线），Resolve 以 FTS5/实体键/坐标召回 top-k 既有记忆候选 → 交 08 路由表 `memory-extract` 档小模型做结构化逐条比对 → 输出 ADD / UPDATE / MERGE / DELETE / NOOP 判定；向量启用后该召回步骤可升级为语义近邻。该比对调用量计入 08.7 的每玩家预算与计量口径，避免异步管线成为预算盲区。
- **触发时机**：Reflection 周期、里程碑、重大事件（死亡/发现/完成）、空闲。异步进行，不阻塞决策。
- **事实分级**：`observed` 来自服务器状态/技能结果，`reported` 来自聊天或网页，`inferred` 来自模型。模型抽取不能把 `inferred` 提升为观测事实。
- **去重与冲突**：同实体/同坐标的记忆做合并；只有更晚且来源可靠的观测才能覆盖旧观测。推断与聊天报告并列保存，不得直接覆盖事实，并保留证据链。
- **重要度与遗忘**：`importance` + 最近使用 + TTL 驱动**软遗忘**（低价值旧记忆降权/归档），防止无限膨胀。

### 6.3.3 检索（`memory.recall`）——混合、可控
```ts
interface IRecall {
  recall(q: {
    text?: string;               // 语义查询
    keywords?: string[];         // 关键词/标签
    near?: Vec3; radius?: number; // 空间检索（找附近记忆/地标）
    type?: MemoryType[];         // 限定类型
    k?: number;                  // top-k
    minImportance?: number;
  }): MemoryHit[];               // 含来源、时间、置信、坐标
}
```
- **可靠基线**：默认使用 FTS5/全文检索 + 结构化过滤（类型/时间/坐标）+ 关键词。向量语义检索只有在对应后端通过跨平台与恢复测试后才启用；空间查询对找家、找矿点尤为关键。
- **注入受控**：召回结果经**相关性 + 预算**裁剪后注入上下文（6.2），并标注新鲜度。
- **主动召回**：Agent 也可在 Loop 中显式 `memory.recall` 追问（如「我以前在哪见过钻石？」）。

---

## 6.4 多 Agent 协作下的记忆 `[必须]`

你特别要求「显式考虑多 Agent 协作」。设计如下：

### 6.4.1 作用域（Memory Scopes）
| 作用域 | 可见性 | 用途 |
|--------|--------|------|
| **Shared（玩家级）** | 该玩家所有 Agent 可读 | 世界事实、地标、教训——「这个 AI 的共同记忆」 |
| **Agent-private** | 单个 Agent | 该 Agent 的专属笔记（少用，避免割裂） |
| **Delegation-scratch** | 一次委派链内 | 子 Agent 迭代草稿；结束仅回传**摘要**，草稿丢弃（控 Token） |
| **跨玩家** | 不可见 | 当前版本不共享 AI 间记忆；交流只走普通游戏聊天 |

- **默认写 Shared**：一个玩家是**单一身份**，各 Agent 的学习成果应汇入共同记忆，而非各记各的（避免「主决策学到的教训恢复 Agent 不知道」）。
- **Blackboard 隔离草稿**：子 Agent 的中间推理放 Delegation-scratch，**不**污染 Shared，只把结论沉淀。

### 6.4.2 一致性
- Shared 记忆**单写管线**（6.3.2 的 Store 串行化写），读多写少，避免并发写冲突。
- Blackboard 世界模型单写者（感知层，见 04）；子 Agent 结论以「追加事实」方式汇聚，不覆盖世界模型。

---

## 6.5 持久化与重启恢复 `[必须]`

**目标（你的硬要求）**：重启或出错后，AI 仍「记得我是谁、在做什么、学过什么」。

### 6.5.1 检查点（Checkpoint）
周期 + 关键节点前写入（09 详述看门狗联动）：
```jsonc
{
  "schemaVersion": 3,
  "playerId": "…",
  "goalStack": { /* 03.7 目标/任务栈快照 */ },
  "standingOrders": [ /* 玩家长期指令 */ ],
  "beliefsDigest": { "landmarks": [ /* 关键地标 */ ], "homeSpawn": "[…]" },
  "memoryCursor": { "lastReflectAt": 123456, "lastEpisodeId": "…" },
  "persona": { /* 人设/语言偏好 */ },
  "inFlight": { "currentGoalId": "…", "lastSkill": "mine.vein", "resumeHint": "…" },
  "ts": 123456
}
```
- **长期记忆库本身持久**（SQLite + 向量索引，12）；工作记忆会话摘要与最近消息另存玩家级 KV，检查点继续只存目标/信念游标，三者结合即可完整还原认知状态。
- **事务写入**：检查点与对应目标栈/journal 游标在同一数据库事务提交，并保留最近 N 个版本。SQLite 备份使用其在线备份机制，不直接复制仍在 WAL 写入的数据库文件。

### 6.5.2 恢复流程（启动/崩溃重启）
```
Boot → 载入 Config → 打开持久层(长期记忆库/检查点)
     → 载入最近有效 Checkpoint（校验 schemaVersion，必要时迁移）
     → 重建 GoalStack / StandingOrders / Persona
     → 连接 MC，重建 WorldModel(04)（空间信念重新观测；地标坐标来自语义记忆）
     → 主决策首轮以「恢复上下文」唤醒：回顾『我在做 X，进行到 Y』继续推进
```
- **恢复即一次特殊决策**：主决策拿到「上次进度 + 现状快照 + 相关记忆」，自行决定「续做 / 重评估 / 修正」，而非机械续跑（更鲁棒）。
- **schema 版本迁移**：检查点/记忆库带 `schemaVersion`，升级时走迁移器（12/16），旧存档不报废。

---

## 6.6 隐私 / 安全 / 体量治理

- 记忆内容可能含玩家聊天——遵循 12 的数据边界；可配置是否持久化玩家对话。
- **体量护栏**：软遗忘 + 归档 + `importance` 阈值，长期库大小可配上限，超限触发归档（冷存）。
- 记忆写入均**异步**、有超时，绝不阻塞游戏主线（无人值守）。
- 决策追踪不是长期记忆：每玩家只保留最近 200 条完整可观察追踪，超出即在同一事务删除最旧记录（见 11/12）。长期世界事实不受该 200 条限制。

---

## 6.7 关键接口汇总

```ts
interface IWorkingMemory { assemble(agentId: string, trigger: WakeTrigger): AssembledContext; }
interface ILongTermMemory {
  recall(q: RecallQuery): MemoryHit[];
  ingest(episode: EpisodeMaterial): Promise<void>;   // 触发 extract→resolve→store（异步）
  writeFact(fact: SemanticFact, scope?: MemoryScope): Promise<void>;
  export(): Snapshot; import(s: Snapshot): void;      // 备份/迁移
}
interface IBlackboard { world(): WorldModel; putFact(f, scope): void; getFacts(filter): Fact[]; }
interface ICheckpointStore { save(cp: Checkpoint): Promise<void>; latest(): Checkpoint | null; }
```

## 6.8 测试策略
- **重启恢复测试**：跑一段 → 杀进程 → 重启 → 断言目标栈/地标/教训完好，行为连续。
- **记忆演化测试**：喂入矛盾观测，验证 UPDATE/MERGE 正确、可追溯。
- **预算测试**：超大历史下上下文仍在预算内且关键信息不丢。
- **多 Agent 可见性测试**：主决策写入的教训，恢复/反省 Agent 能 recall 到。

## 6.9 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 世界快照 / 地标 | 感知 | 04 |
| 上下文装配 / 召回注入 / 目标栈 | 认知 | 03 |
| extract/resolve 用的小模型 | 模型层 | 08 |
| 存储引擎 / schema 迁移 | 持久化 | 12 |
| 检查点触发 / 恢复 | 稳定性 | 09 |
