# VoxMind（灵匠）· 开发文档

> 面向《我的世界》Java 版 1.21.1 的自主 **AI 玩家** 系统。
> 当前发布为 `v0.1.19` M1 源码预发布：本地源码运行、Web UI 多玩家管理、符号化感知、
> 持续 Agent 会话与基础恢复链路已经实现；72 小时无人值守、一键发行包、Docker/PostgreSQL
> 和完整通关仍是后续里程碑，不能按设计稿提前视为已交付，也不构成稳定生产承诺。

本目录是 VoxMind 的**权威工程文档集**。所有设计以本文档为准；实现须回链到对应章节。

---

## 文档地图

| 编号 | 文档 | 内容 |
|------|------|------|
| — | [`README.md`](./README.md) | 本导航索引、文档约定、关键决策速查 |
| 00 | [`00-feasibility-audit.md`](./00-feasibility-audit.md) | 现实依赖核验、可行性与稳定性审计、实施前置闸门 |
| 01 | [`01-overview.md`](./01-overview.md) | 项目名称、愿景、目标、功能总览、范围与非目标、术语表 |
| 02 | [`02-architecture.md`](./02-architecture.md) | 总体架构、分层模型、控制面/数据面、进程与部署拓扑、数据流 |
| 03 | [`03-agents-orchestration.md`](./03-agents-orchestration.md) | 多 Agent 设计、事件驱动、分层判定（Gatekeeper）、通用 Agent 循环、子 Agent、工作流编排、目标/任务栈 |
| 04 | [`04-perception-worldmodel.md`](./04-perception-worldmodel.md) | 符号化感知、世界模型（黑板）、状态快照与投影 |
| 05 | [`05-skills-actions.md`](./05-skills-actions.md) | 技能/动作系统、Mineflayer 行为封装、动作原语、技能注册与安全 |
| 06 | [`06-memory-context.md`](./06-memory-context.md) | 短期上下文压缩、mem0 式长期记忆、多 Agent 共享、重启恢复 |
| 07 | [`07-knowledge-base.md`](./07-knowledge-base.md) | 包内策展语料、离线全文索引、AI 主动检索、反幻觉接地、科技树与未来联网规划 |
| 08 | [`08-model-layer.md`](./08-model-layer.md) | 多云模型抽象、按 Agent 路由、工具调用归一化、成本/限流/重试/结构化输出 |
| 09 | [`09-reliability.md`](./09-reliability.md) | 错误处理、卡死检测、恢复阶梯、看门狗、检查点、无人值守 |
| 10 | [`10-library-adaptation.md`](./10-library-adaptation.md) | 依赖防腐层、版本矩阵、契约测试、抗上游更新 |
| 11 | [`11-web-ui-api.md`](./11-web-ui-api.md) | 后端 API、实时通信、前端 SPA、多玩家管理、通信协议 |
| 12 | [`12-persistence-config.md`](./12-persistence-config.md) | 存储引擎、数据 Schema、配置分层、密钥管理 |
| 13 | [`13-deployment.md`](./13-deployment.md) | 一键整合包、Docker/Compose、Web 部署、可观测性 |
| 14 | [`14-i18n.md`](./14-i18n.md) | 多语言：Web UI、游戏内聊天、提示词与知识 |
| 15 | [`15-project-structure.md`](./15-project-structure.md) | 完整目录结构、模块边界、依赖方向、模块通信规范 |
| 16 | [`16-coding-standards.md`](./16-coding-standards.md) | 工程规范、语言选择、错误/日志约定、测试、CI/CD |
| 17 | [`17-roadmap.md`](./17-roadmap.md) | 里程碑、MVP→通关、迭代计划、风险登记册 |
| 18 | [`18-requirements-acceptance.md`](./18-requirements-acceptance.md) | 需求追踪矩阵、生产指标与分阶段验收标准 |
| ADR | [`adr/`](./adr/) | 架构决策记录；现有 [`0001-source-run-toolchain.md`](./adr/0001-source-run-toolchain.md)（开发期源码直跑 tsx + `tsc --noEmit` 类型门禁，M8 打包阶段复审） |

**推荐阅读顺序**：00 → 01 → 02 →（03/04/05/06 核心认知与行为）→ 07/08 →（09/10 稳定性）→ 11/12/13 →（14/15/16/17 工程化）→ 18。

---

## 关键设计决策速查（本项目定型约束）

以下决策已确认，贯穿全文，视为**硬约束**。任何实现变更须先修订本表。

| 维度 | 决策 | 依据/影响 |
|------|------|-----------|
| 目标游戏 | Minecraft Java Edition **1.21.1** | 通过版本适配层锁定 Mineflayer / `minecraft-data` 版本矩阵（见 10） |
| 实现语言 | **Node.js 24 + TypeScript**（前端 HTML/CSS/TS） | `v0.1.19` 的 `engines`、本地回归和 CI 统一使用 Node 24；不编写 Python/Java 等项目代码 |
| 游戏连接 | **只连接用户提供的局域网/远程服务器** | 不下载、启动、停止、配置或管理任何 Minecraft 服务器 |
| 模型协议 | **四类适配器，Chat Completions 为默认** | OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini `generateContent`（见 08） |
| 感知 | **纯符号化世界模型** | 仅用 Mineflayer 结构化数据，不做截图/多模态，换取速度、成本与稳定（见 04） |
| 知识库 | **内置离线索引**，AI 主动关键词检索 | 以 `minecraft-data` 为结构化事实源；各 Runtime 从包内 28 篇自研策展攻略构建内存 BM25。当前没有联网 fallback、用户导入或独立构建产物（见 07） |
| mcmod.cn | **仅作未来在线查询候选，当前未注册** | 项目聚焦原版 + 许可合规；当前不抓取、不镜像、不内置（见 07.7/07.8） |
| 多玩家 | **每玩家独立子进程，不做内部组队协议** | 多个 AI 只通过普通游戏聊天交流；不实现队伍黑板/任务市场 |
| 模型网关 | **由控制面集中承载** | 统一密钥、全局限流、429 退避、熔断、路由、成本和追踪 |
| 存储 | **每玩家数据一律本地 SQLite（含 FTS5）；PostgreSQL 仅承载控制面；无 Redis** | 所有部署形态下，每玩家数据（长期记忆、目标栈、检查点、event_log、skill_journal、库存快照）存于该玩家数据目录/卷内的 SQLite；PostgreSQL（Docker Compose 必须同步部署）只承载控制面共享数据（players/users/audit/costs/decision_traces）；KB 当前是每个 Runtime 的只读内存索引，不进入两类数据库（见 07/12/13） |
| 运行形态 | **以 7×24 无人值守为目标** | 看门狗、卡死检测、检查点和自动重启已实现基础链路；72 小时长稳仍待验收（见 09） |
| 鉴权 | **默认 offline，可选 Microsoft** | 正版令牌使用隔离缓存目录；鉴权失败不无限重试 |
| 服务器权限 | **命令默认禁用，显式开启后继承账户权限** | `cognition.allowServerCommands=false` 时命令不触达 Adapter；开启后不设逐命令白名单，成功与否仍由服务器权限决定，全部进入追踪与审计 |
| 指令来源 | **owner 制：仅 `player.owners` 名单与控制面可指挥 AI** | owner 的聊天/指令可 push 目标；服务器命令还须通过全局能力闸门。非 owner 聊天仅作社交应答与情报，不转化为目标或命令；控制面指令视同 owner（见 03） |
| 决策追踪 | **每玩家最近 200 条** | 每条保留完整可观察详情；UI 默认摘要、详情折叠（见 11/12） |
| 高频触发治理 | **语义态势归并 + P1/P2/P3 双时间窗** | 32/20/12/40 格保守阈值；P1 不受普通额度阻塞；Tier2 同签名并发合并（见 03/04/12） |
| 持续上下文 | **已提交事实 + 验收后动作摘要 + 历史压缩摘要** | 本轮模型草稿不跨轮提交；默认保留最近 32 条，可配 25–50，超过 50 条压缩旧段（见 03/06） |
| “通关”定义 | 默认击杀末影龙；可扩展下界合金/信标等里程碑 | AI 基于世界事实与经验自主规划，科技图只作常见进度参考（见 07） |
| 判定层成本 | **分层：反射规则 → 小模型 → 大模型** | 兼顾响应速度与生产成本（见 03） |

---

## 文档约定

- **术语**：中文叙述 + 英文技术标识符。核心术语见 [`01-overview.md#术语表`](./01-overview.md)。
- **接口/契约**：以 TypeScript 接口或 JSON Schema 呈现，作为模块间**契约**；实现须匹配。
- **图示**：使用 ASCII / Mermaid，避免二进制资产入库。
- **稳定性优先级**：文中标注 `[必须]` `[建议]` `[可选]` 表示实现优先级。
- **回链**：代码模块顶部注释须标注 `@doc docs/NN-xxx.md#锚点`，保证文档—代码双向可追溯。

## 状态

- 版本：`v0.3`（审计后的设计基线；项目包与当前源码预发布版本为 `0.1.19`，两者含义不同）
- 状态：M1 源码预发布。本次发布候选已通过 `pnpm run release:check`：59 个测试文件、924 项通过、1 项条件跳过，后端/Web 类型检查、lint、依赖方向、公开树扫描与 Web 构建均成功。当前 1.21.1 Vanilla 世界上的真机回归已验证基础工具链、真实观测和持续 AI 闭环，但不替代 Microsoft 登录、Docker/PostgreSQL、面向用户的备份恢复流程或 72 小时长稳证据。
- 历史审计：外部依赖核查与 44 条发现记录见 [`AUDIT-2026-07-26.md`](./AUDIT-2026-07-26.md)。第三方组合只有进入支持矩阵并通过 [`00-feasibility-audit.md#04-实施前可行性闸门`](./00-feasibility-audit.md#04-实施前可行性闸门) 才能标为生产已验证。
- 维护：文档随实现滚动更新；每次行为变更同步追加到根目录 [`CHANGELOG.md`](../CHANGELOG.md) 的新版本章节，重大变更走 ADR（Architecture Decision Record，见 16）。
