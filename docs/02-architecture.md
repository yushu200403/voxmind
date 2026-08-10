# 02 · 总体架构

本章定义 VoxMind 的宏观结构：**控制面 / 数据面** 的划分、**进程与部署拓扑**、**单个 Player Runtime 的内部分层**、**核心数据流**，以及**模块清单与依赖方向**。后续各章是本章某一层的展开。

---

## 2.1 架构总原则

- **控制面（Control Plane）与数据面（Data Plane）分离**：管理/编排逻辑与「实际玩游戏」的逻辑物理隔离。
- **单玩家单子进程（Process-per-Player）**：每个 AI 玩家是 `runtime-host` 监督的独立 **Player Runtime** 子进程。首期不动态创建 Docker 容器，避免暴露 Docker Socket；子进程崩溃互不影响。
- **分层 + 依赖倒置**：内部按职责分层；上层依赖下层的**接口**而非实现（依赖倒置，见 2.6 依赖方向）。
- **事件驱动内核**：Runtime 内部以 **Event Bus** 为中枢；感知、判定、认知、技能、稳定性都是事件的生产者/消费者。
- **契约化通信**：进程内用类型化接口 + 事件；跨进程用 **schema 校验的消息协议**（见 11）。

---

## 2.2 顶层拓扑（Control Plane / Data Plane）

```
                              ┌──────────────────────────────────────────┐
                              │              CONTROL PLANE                 │
                              │                                            │
    ┌────────────┐  HTTPS/WS  │  ┌───────────┐      ┌──────────────────┐  │
    │  Web UI    │◀──────────▶│  │  API      │◀────▶│  Orchestrator /  │  │
    │ (SPA, TS)  │            │  │  Gateway  │      │  Supervisor      │  │
    └────────────┘            │  │(REST+WS)  │      │  (进程编排/健康) │  │
                              │  └───────────┘      └──────┬───────────┘  │
                              │        │  Control DB (players/users/audit/costs/decision_traces)│
                              │        ▼                    │             │
                              │  ┌───────────────────────────────────┐   │
                              │  │  Shared Services                    │   │
                              │  │  · Model Gateway(集中代理)          │   │
                              │  │  · Knowledge Base（各 Runtime 内置）│   │
                              │  └───────────────────────────────────┘   │
                              └──────────────┬─────────────────────────────┘
                                             │ spawn / IPC(control) / heartbeat
              ┌──────────────────────────────┼───────────────────────────────┐
              ▼                              ▼                               ▼
   ┌────────────────────┐        ┌────────────────────┐          ┌────────────────────┐
   │  Player Runtime #1 │        │  Player Runtime #2 │   ...    │  Player Runtime #N │
   │  (Node process)    │        │  (Node process)    │          │  (Node process)    │
   │  ── DATA PLANE ──  │        │                    │          │                    │
   └─────────┬──────────┘        └─────────┬──────────┘          └─────────┬──────────┘
             │ Minecraft protocol (Mineflayer client)                      │
             ▼                              ▼                               ▼
   ┌─────────────────────────────────────────────────────────────────────────────────┐
   │                   Minecraft Java Server(s) 1.21.1 (原版 / Paper)                   │
   └─────────────────────────────────────────────────────────────────────────────────┘
```

要点：
- **Web UI** 只与 **API Gateway** 通信；不直接触达 Runtime。
- **Orchestrator** 负责 Runtime 的**生命周期**（创建/启动/停止/重启/健康探测/资源限额）与**控制通道**（下发指令、收集心跳与遥测）。
- **Model Gateway 是控制面必需子系统**：所有 Runtime 经它访问模型，统一密钥、四协议适配、全局限流、429 退避、熔断、成本和追踪。Runtime 不持有模型密钥。
- **Knowledge Base** 当前由各 Runtime 从包内 28 篇策展 Markdown 构建只读内存索引；没有共享检索服务、只读挂载或独立构建产物。
- **runtime-host** 负责子进程 spawn、心跳、终止与退避重启。Docker 模式下它作为固定服务运行，不请求 Docker 管理权限。
- **Runtime → MC Server** 是**数据面**：真正的游戏交互。多个 Runtime 可连同一服务器或不同服务器（可配置）。

---

## 2.3 部署形态映射

同一套代码，三种部署把上图「折叠」到不同边界（详见 13）：

| 形态 | 控制面 | Runtime | KB / Model |
|------|--------|---------|-----------|
| **一键整合包** | 本地控制面 + API；可托管前端静态文件 | `runtime-host` 在本机 `fork` 子进程 | SQLite；Runtime 内置 KB；集中 Model Gateway |
| **Docker / Compose** | 独立 `web-ui` + `control-plane` 服务 | 固定 `runtime-host` 容器内 `fork` 子进程 | PostgreSQL 必需；Runtime 内置 KB；集中 Model Gateway |
| **Web 部署** | Docker 形态加反向代理、TLS 与登录 | 同 Docker 首期方案 | PostgreSQL；Runtime 内置 KB；集中 Model Gateway |

> 关键：Runtime 不是严格无状态进程，而是**可重建进程**。持久目标、记忆、追踪和检查点在存储层；连接、在途动作与短时世界状态在重启后重新观测和核验。

---

## 2.4 多玩家关系：独立运行

- N 个 Runtime 在进程、目标、记忆、配置和故障域上相互独立，仅由控制面统一管理。
- 本阶段不实现队伍黑板、任务市场、共享地标、资源锁或专用 AI 间协议。
- 多个 AI 位于同一服务器时，只能像普通玩家一样通过游戏聊天发送和接收消息；这类消息仍按普通 `perception.chat.message` 进入各自决策流程。
- 一个 AI 的崩溃、模型超额或卡死不得影响其他 AI。

---

## 2.5 单个 Player Runtime 内部分层

一个 Runtime 是 VoxMind 的核心。自下而上分层，**箭头表示依赖方向（上依赖下）**：

```
┌─────────────────────────────────────────────────────────────────────────┐
│  L7  Cognition / 认知编排                                                  │
│      Gatekeeper · 态势调度器 · Main Brain(持续会话) · Sub-Agents · 目标栈   │  → 见 03
├─────────────────────────────────────────────────────────────────────────┤
│  L6  Capability Providers / 能力供给（只读查询与动作契约）                  │
│      SkillContractQuery · KnowledgeQuery · MemoryRecall · PerceptionQuery  │  → 03/04/05/06/07
├─────────────────────────────────────────────────────────────────────────┤
│  L5  Cross-cutting Cognitive Services / 认知支撑服务                        │
│      Memory(短期/长期) · Knowledge Base · Model Layer(多云路由)            │  → 06/07/08
├─────────────────────────────────────────────────────────────────────────┤
│  L4  Perception & World Model / 感知与世界模型（Blackboard）               │  → 04
├─────────────────────────────────────────────────────────────────────────┤
│  L3  Event Bus / 事件总线（进程内中枢）                                     │  → 本章 2.7
├─────────────────────────────────────────────────────────────────────────┤
│  L2  Skill Execution Engine / 技能执行引擎（调度、超时、中断、提交去重）    │  → 05
├─────────────────────────────────────────────────────────────────────────┤
│  L1  MC Adapter (ACL) / 行为库防腐层                                        │  → 10
│      Mineflayer + plugins 封装为稳定内部接口；版本矩阵；重连                │
├─────────────────────────────────────────────────────────────────────────┤
│  L0  Platform / 平台底座                                                    │
│      Runtime Kernel(生命周期) · Config · Telemetry(日志/指标/trace)         │  → 09/12/16
│      · Reliability(看门狗/检查点) · Persistence(SQLite/vector) · i18n · IPC │
└─────────────────────────────────────────────────────────────────────────┘
```

**分层职责速览：**

- **L0 平台底座**：不含游戏逻辑，只提供工程能力——配置、日志/指标/trace、持久化、看门狗、检查点、i18n、与控制面的 IPC、Runtime 生命周期内核。
- **L1 MC Adapter（防腐层）**：把 Mineflayer 及其插件的**易变 API** 收敛成 VoxMind 自己的稳定接口（`IWorldSource`、`IActuator`、`IChatIO`…）。上游升级只改这里（见 10）。
- **L2 技能执行引擎**：把「技能」作为可调度、可超时、可中断、可重入且提交去重的执行单元跑起来；一次只跑一个「主技能」，反射类可抢占。引擎不自动重放世界动作，失败后必须先重新观测再决定是否重试（见 05）。
- **L3 事件总线**：Runtime 的神经中枢。所有事件（感知事件、技能生命周期、健康、控制面指令）在此流转。类型化、可订阅、可回放（用于调试）。
- **L4 感知与世界模型**：消费 L1 的原始状态流，构建**符号化世界模型（黑板）**，并能生成裁剪快照（见 04）。
- **L5 认知支撑服务**：记忆、知识库、模型层——被 L6/L7 使用的横切服务。
- **L6 能力供给**：知识查询、记忆召回、感知查询与技能契约查询以只读 **Tools** 暴露；世界动作技能与子 Agent 委派由 L7 的最终 `nextAction` 声明，再由确定性编排器提交。**工具的可见性按 Agent 角色裁剪**（最小权限）。
- **L7 认知编排**：Gatekeeper 判定 + 态势归并/分级调度 + 持续主决策 Agent 循环 + 子 Agent + 目标/任务栈。真正的「大脑」（见 03）。

---

## 2.6 模块清单与依赖方向

代码以 monorepo 组织（详见 15）。核心包与其所属层：

| 包（`@voxmind/*`） | 层 | 职责 | 主要契约（对外接口） |
|--------------------|----|------|----------------------|
| `core` | 横切 | 共享类型、事件定义、Result/错误模型、DI、工具函数 | `Event`, `Result<T,E>`, `ILogger`, `Clock` |
| `protocol` | 横切 | 控制面↔Runtime、Runtime↔UI 的消息 schema | `ControlMessage`, `TelemetryMessage` |
| `config` | L0 | 配置分层加载与校验（zod） | `IConfig`, `loadConfig()` |
| `telemetry` | L0 | 日志/指标/trace | `ILogger`, `IMetrics`, `ITracer` |
| `persistence` | L0 | SQLite + 向量索引 + 仓储 | `IKvStore`, `IVectorStore`, `Repositories` |
| `reliability` | L0 | 看门狗、健康、恢复阶梯、检查点 | `IWatchdog`, `ICheckpointStore`, `IHealth` |
| `i18n` | L0 | 多语言运行时 | `II18n`, `t()` |
| `mc-adapter` | L1 | Mineflayer 防腐层、版本矩阵、重连 | `IWorldSource`, `IActuator`, `IChatIO`, `ILifecycle` |
| `perception` | L4 | 世界模型/黑板、快照投影 | `IWorldModel`, `ISnapshotProjector` |
| `skills` | L2/L6 | 技能库 + 执行引擎 | `ISkill`, `ISkillEngine`, `SkillRegistry` |
| `memory` | L5 | 短期上下文 + 长期记忆 | `IWorkingMemory`, `ILongTermMemory` |
| `knowledge` | L5 | 包内策展语料加载 + 进程内检索 + 接地闸 | `IKnowledgeBase`, `kb.search()` |
| `model-gateway` | 控制面/L5 | 四协议适配、路由、密钥、全局限流与追踪 | `IModelProvider`, `IModelRouter`, `chat()` |
| `cognition` | L7/L6 | Gatekeeper、主决策、子 Agent、编排、工具注册 | `CognitionHandle`, `MainBrainHandle`, `IToolRegistry`, `IGatekeeper`, `IGoalStack` |
| `runtime` (app) | L0-L7 | 组装以上为一个 Player Runtime 进程 | 进程入口 |
| `control-plane` (app) | 控制面 | Orchestrator + API Gateway | REST/WS |
| `runtime-host` (app) | 控制面/数据面边界 | fork、心跳、终止、退避重启 Player Runtime | IPC/内部 WS |
| `web-ui` (app) | 控制面 | 前端 SPA | — |

**依赖方向规则 `[必须]`：**
- 依赖只能自上而下（高层→低层）或指向横切包；**禁止反向依赖**与**循环依赖**（CI 用 `dependency-cruiser` 强制，见 16）。
- 高层通过**接口**依赖低层实现（依赖倒置）。例如 `cognition` 依赖 `IWorldModel` 接口，不 import `mineflayer`。
- `core`/`protocol`/`config`/`telemetry`/`i18n` 为横切，任何层可依赖；它们**不反向依赖**业务包。

---

## 2.7 事件总线（Event Bus）

Runtime 内部的中枢。所有跨层异步交互经此流转，避免层间直接强耦合。

**设计要点 `[必须]`：**
- **类型化**：每种事件有唯一 `type` 与 TypeScript 载荷类型；`core` 集中定义事件目录（event catalog）。
- **信封统一**：
  ```ts
  interface Event<T = unknown> {
    id: string;            // 唯一 id（由平台注入的单调计数/ULID，禁用 Math.random 直连，见 16）
    type: string;          // 命名空间化：'perception.mob.appeared' / 'skill.completed' / 'control.command'
    ts: number;            // 逻辑/墙钟时间戳（由 Clock 提供，便于回放与测试）
    payload: T;
    source: string;        // 生产者模块
    correlationId?: string;// 关联一次决策/任务链路
    priority?: 'reflex' | 'high' | 'normal' | 'low';
  }
  ```
- **投递语义**：普通进程内事件为尽力投递，进程崩溃时可能丢失；技能终态、玩家指令、目标变更等关键事实必须先写 journal/outbox 再发布。消费者按事件 id 去重，不能把内存 EventEmitter 描述成“至少一次”。
- **背压**：高频事件（如位置更新）在感知层**降采样/聚合**后才进总线，避免风暴（见 04）。
- **可回放**：事件日志可离线回放，用于复现 Bug 与回归测试。

**事件分类（非穷举，完整目录见 03）：**
`perception.*`（怪物出现、掉血、饥饿、掉线、夜幕、背包满、路径受阻…）、`skill.*`（started/progress/completed/failed/aborted）、`agent.*`（decision.requested/made、delegation.*）、`control.*`（来自控制面/玩家的指令）、`health.*`（看门狗、卡死）、`memory.*`、`knowledge.*`。

---

## 2.8 核心数据流：从事件到行动（Happy Path）

一次典型的「事件 → 决策 → 行动 → 记忆」闭环：

```
(1) MC Server ──raw──▶ [L1 Adapter] ──normalized state/events──▶ [L4 Perception]
                                                                     │
(2) [L4] 更新 World Model(黑板)，并向 [L3 Event Bus] 发出语义事件      │
        e.g. 'perception.mob.hostileNear'{entity:{kind:creeper,distance:6}} ▼
(3) [L3] ──event──▶ [L7 Gatekeeper 判定]
         Tier0 反射? ── 是 ─▶ 直接触发反射技能(见下(7))，不惊动大模型
         Tier1 规则? ── 忽略 / 缓冲 / 候选唤醒
         Tier2 小模型? ── 对模糊事件分类：ignore|buffer|wake_now
(4) [态势调度器] 按威胁/技能/生命周期/背景语义键归并事件并选择 P1/P2/P3
        P1 安全态势不受普通额度阻塞；P2/P3 受双时间窗与令牌桶治理
     决定 wake（或缓冲达阈值 / 上一任务完成 / 定时）
        ──▶ [L7 Main Brain 主决策 Agent] 被唤醒
(5) [Main Brain] 组装上下文：
        历史压缩摘要 + 最近 user/assistant/tool 会话 + 系统提示(角色) +
        目标/任务栈 + 新鲜 World Snapshot(L4) + 事件 digest +
        相关长期记忆(L5 Memory) + 相关知识(L5 KB)
     通过 [L5 Model Layer] 调用其“角色对应模型”
(6) Agent 循环：思考 → 调用只读工具(知识检索/记忆召回/技能契约查询) → 观察 → 再思考
        · 知识检索先行（接地校验，避免臆造目标）
        · 需要专项工作 → 在最终 `nextAction.delegate` 声明委派（研究/配置/恢复）
     产出：`goalOps` + 最终 `nextAction`（skill/server_command/delegate/wait）
(7) [L6→L2 Skill Engine] 执行技能 ──actuation──▶ [L1 Adapter] ──▶ MC Server
        技能过程持续发 'skill.progress'；完成/失败发事件回 [L3]
(8) 结果与经验 ──▶ [L5 Memory] 情节记忆；周期性 Reflection 提炼语义/程序/反思记忆
(9) 心跳/遥测/成本 ──▶ [L0 Telemetry] ──▶ 控制面（供 Web UI 展示）
```

**并发模型**：一个 Runtime 内，主决策与技能执行是**协作式单主线**（同一时刻只有一个「主技能」在跑，一个「决策」在进行），但**反射层可抢占**（如临界生命值→立即逃离/进食）。感知、遥测、心跳在后台并发。避免多决策竞态导致行为撕裂（详见 03 的并发与抢占）。

危险升级或反射发生在模型调用途中时，当前网络请求不一定能立即取消，但返回结果会被标记为过时，
其 `goalOps` 与动作均不落地。连接失败时不启动认知；死亡只记录上下文，重生后再恢复规划（见 03/09）。

---

## 2.9 与控制面的交互（Runtime ↔ Control Plane）

- **上行（Runtime→控制面）**：心跳、健康状态、遥测（当前目标、决策追踪、Token 成本、库存/生命概览、日志）、事件里程碑。
- **下行（控制面→Runtime）**：生命周期指令（stop/pause/resume）、玩家指令（自然语言任务、聊天）、配置热更新、模型路由变更。
- **通道**：父子进程用 Node IPC；Docker 中 `control-plane` 与 `runtime-host` 使用经过 schema 校验的 WebSocket。首期不引入消息队列或 Redis。
- **指令即事件**：下行指令进入 Runtime 后被封装为 `control.command` 事件，交由 Gatekeeper/主决策处理，与游戏内事件走同一通路（统一决策入口）。

---

## 2.10 横切关注点（Cross-cutting）

| 关注点 | 落点 | 章节 |
|--------|------|------|
| 配置 | `config`，分层（默认→全局→按玩家→运行时热更） | 12 |
| 日志/指标/追踪 | `telemetry`，结构化 + correlationId 贯穿 | 16 |
| 错误模型 | `core` 的 `Result`/typed error；边界处集中处理 | 09/16 |
| 稳定性 | `reliability`，看门狗/检查点/恢复 | 09 |
| 持久化 | `persistence`，Runtime 可重建、持久状态外置 | 12 |
| 安全/密钥 | 密钥仅在控制面/Model Gateway，Runtime 按需注入 | 12/13 |
| i18n | `i18n`，UI/游戏内/提示词三面 | 14 |
| 成本治理 | Model Layer 计量 + Gatekeeper 节流 + 上下文压缩 | 03/06/08 |

---

## 2.11 架构级质量保障

- **契约测试**守护层间接口与上游依赖（见 10、16）。
- **纵向切片**：先实现每层的最小可用实现，打通 2.8 的闭环，再横向加厚（见 17 路线图）。
- **关键事件 journal** + **最近 200 条决策追踪**（Web UI）使动作链路可审计。
- **依赖方向**由静态分析在 CI 强制，杜绝架构腐化。

> 下一章（03）展开 L7 认知编排——这是 VoxMind 的智能核心，也是与普通脚本机器人的根本区别所在。
