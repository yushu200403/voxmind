# 00 · 可行性与稳定性审计基线

> 审计日期：2026-07-26  
> 审计对象：`docs/README.md` 与 01–17 章  
> 本章记录外部依赖的现实边界、必须修正的设计假设和实施前置闸门。若其他章节与本章冲突，以本章及 README 的“已确认产品决策”为准。

## 0.1 审计结论

VoxMind 的总体方向**可以实施**：Mineflayer 能连接 Java 版 1.21.1，Node.js 能覆盖控制面、玩家运行时、Web API、前端构建、模型网关、SQLite/PostgreSQL 接入和知识索引。

但“从零自主通关”不是仅靠接入 Mineflayer 和大模型就自然成立的能力。它依赖大量可重复验证的确定性技能、状态核验、失败补偿和真实服务器长稳测试。项目必须先通过 0.4 的可行性闸门，再承诺后续里程碑；未通过测试的插件或技能只能标记为“候选”，不能写成已具备能力。

## 0.2 已确认产品决策

| 维度 | 最终决定 |
|------|----------|
| 项目名称 | `VoxMind（灵匠）`，包命名空间 `@voxmind/*` |
| 游戏范围 | Minecraft Java 1.21.1；只连接用户提供的局域网或远程服务器 |
| 游戏服务边界 | 项目不下载、不启动、不停止、不配置、不管理 Minecraft 服务器 |
| 登录 | 默认 `offline`；可选 Microsoft 正版登录 |
| 行为能力 | 以 Mineflayer、插件、协议及服务器账户实际权限为能力上限；服务器命令默认关闭，显式开启后才允许通过聊天命令执行服务器指令 |
| 指令来源与信任 | 每玩家配置 `player.owners`（可指挥该 AI 的玩家名单，创建时指定，可改）；owner 的聊天/指令可 push 目标，服务器命令还须通过全局能力闸门；非 owner 聊天仅作社交应答与情报，不得转化为目标或命令；控制面指令视同 owner（见 03） |
| 模型协议 | OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini `generateContent` 四类；默认 Chat Completions |
| 存储 | 每玩家数据（长期记忆、目标栈、检查点、事件日志、技能日志、库存快照）在所有部署形态下存放于该玩家数据目录/卷内的 SQLite（含 FTS5）；PostgreSQL（Docker Compose 必须部署）只承载控制面共享数据（players/users/audit/costs/decision_traces）；知识库当前由各 Runtime 从包内语料构建只读内存索引，不使用 SQLite KB 产物；不使用 Redis |
| 攻略语料 | 当前默认内置 28 篇自研策展攻略（14 个主题、中英双语、可再分发）；没有用户 Wiki 导入、外部抓取或独立构建产物，未来扩展必须单独实现并通过合规与检索验收 |
| mcmod.cn | 仅作未来在线查询候选，当前没有注册查询工具，不抓取、不镜像、不内置（项目聚焦原版 + 许可合规） |
| 多 AI | 可创建多个独立 AI；本阶段不做队伍黑板、任务市场或内部协作协议；AI 间只通过普通游戏聊天交流 |
| Web | 前后端分离；浏览器只负责友好管理界面，机器人和模型网关运行在 Node.js 后端 |
| 追踪保留 | 每名 AI 仅保留最近 200 条决策追踪；每条保留完整可观察详情，UI 默认显示摘要，详情折叠 |
| 实现语言 | Node.js 24 + TypeScript；前端使用 TypeScript/HTML/CSS；不编写 Python、Java 等项目代码 |

## 0.3 现实依赖核验

### Mineflayer 本体

- 2026-07-26 查询到 npm 最新版为 `4.37.1`，包元数据要求 Node.js `>=22`。
- Mineflayer README 声明支持 1.8 至 1.21.11（枚举列表只列到 1.21 大版本）；1.21.1 由底层 node-minecraft-protocol 的支持列表明确覆盖。README 声明不替代 F-08 的真实服务器实测。
- 本机 Node.js 为 `v22.22.2`，满足本体最低要求。
- Mineflayer 原生覆盖连接、实体/方块查询、移动控制、攻击、背包、合成、容器、挖掘、放置、物品使用和聊天，但“覆盖 API”不等于“具备稳定的自主通关策略”。

来源：

- [Mineflayer README](https://github.com/PrismarineJS/mineflayer/blob/master/docs/README.md)
- [Mineflayer package.json](https://github.com/PrismarineJS/mineflayer/blob/master/package.json)
- [Mineflayer API](https://github.com/PrismarineJS/mineflayer/blob/master/docs/api.md)

### 插件现状

以下版本只是 2026-07-26 的**观察值**，不是 VoxMind 的已验证组合：

| 包 | npm 观察版本 | npm 最近修改 | 审计判断 |
|----|--------------|--------------|----------|
| `mineflayer-pathfinder` | 2.4.5 | 2023-09-04 | 必须实测；其路径生成器文档明确可能在单次 tick 内阻塞事件循环 |
| `mineflayer-collectblock` | 1.6.0 | 2025-01-24 | 已接入 `mine.block` 的受控候选路径；可减少寻路、选工具、挖掘和拾取的组合试错，但尚未通过 F-07 真服验证 |
| `mineflayer-pvp` | 1.3.2 | 2022-07-03 | 只能作为基础战斗候选，不足以直接承担末影龙战斗 |
| `mineflayer-tool` | 1.2.0 | 2022-05-11 | 随 collectblock 引入的候选传递依赖；须核验 1.21.1 方块、附魔、耐久与资源选择行为 |
| `mineflayer-auto-eat` | 5.0.3 | 2025-08-01 | 第三方插件（linkle69 个人仓库），不属于 PrismarineJS 组织；**ESM-only，不支持 CommonJS**，集成时须核验构建链兼容 |
| `mineflayer-armor-manager` | 2.0.1 | 2023-07-01 | 原个人项目，仓库现已并入 PrismarineJS 组织，但 2023-07 后未再发版；peer dependency 只声明 Mineflayer `^4.10.0` |
| `minecrafthawkeye` | 1.3.9 | 2024-05-11 | 第三方插件（sefirosweb 个人仓库），不属于 PrismarineJS 组织；远程瞄准/弹道计算候选，服务 `combat.ranged` 与龙战清水晶（见 05.5）；同样须 F-07 级实测验证，未验证前不得依赖 |
| `minecraft-data` | 3.111.0 | 2026-06-18 | 可用作版本化结构数据，但不是完整玩法知识库 |

因此采用以下政策：

1. Mineflayer 原生 API 是首选基线。
2. 每个插件都是可替换候选，必须单独登记维护者、许可、版本和契约测试结果。
3. 插件未进入 `support-matrix.json` 的 `verified` 集合前，不得成为生产必需依赖。
4. pathfinder 的计算预算、tick 阻塞和取消语义必须专项测试。
5. collectblock、PVP、自动进食、自动装备等插件失效时，系统必须能回退到原生动作或明确报告“不支持”，不得静默假装成功。collectblock 当前只处理单方块采集，Promise 完成后仍核验背包增量；能力不可用时回退到 `moveTo + dig`。pathfinder 失效或事件循环延迟不达标（F-06）时，回退路径为限制单次 `nav.goto` 目标距离并将长途导航拆为短距分段（段间让出事件循环，见 10.3.1），而非原生回退。

来源：

- [mineflayer-pathfinder 文档](https://github.com/PrismarineJS/mineflayer-pathfinder/blob/master/readme.md)
- [mineflayer-collectblock](https://github.com/PrismarineJS/mineflayer-collectblock)
- [mineflayer-pvp](https://github.com/PrismarineJS/mineflayer-pvp)
- [mineflayer-tool](https://github.com/PrismarineJS/mineflayer-tool)
- [minecraft-data API](https://github.com/PrismarineJS/node-minecraft-data/blob/master/doc/api.md)

### 四类模型接口

四类接口的消息、系统提示、工具调用、流式事件、结构化输出和会话状态并不相同，不能只用一个宽泛的 `chat()` 接口假定能力等价。

- OpenAI Chat Completions 继续受支持，且按项目要求作为默认兼容协议。
- OpenAI 官方建议新项目优先考虑 Responses，但 VoxMind 将其实现为独立适配器，不强制用户切换。
- Responses 可用 `previous_response_id` 管理上下文，但这会增加供应商状态依赖；VoxMind 默认自行持有标准化历史，并对 Responses 请求使用本地可审计策略。
- Anthropic Messages API 是无状态接口，请求必须提供所需会话轮次。
- Gemini 使用 `contents`、`functionDeclarations`、`functionCall`、`functionResponse` 等自身结构。

来源：

- [OpenAI：迁移到 Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses)
- [OpenAI：Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [OpenAI：Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages)（docs.anthropic.com 已 301 迁移至 platform.claude.com）
- [Anthropic Tool Use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview)
- [Gemini generateContent](https://ai.google.dev/api/generate-content)
- [Gemini Function Calling](https://ai.google.dev/gemini-api/docs/function-calling)

## 0.4 实施前可行性闸门

M0 阶段必须连接一台由开发者提供的 1.21.1 测试服务器，完成以下真实测试。VoxMind 只连接该服务器，不负责启动或管理它。

| 编号 | 必须验证 | 通过标准 |
|------|----------|----------|
| F-01 | offline 登录、断开、重连 | 连续 20 次无资源泄漏；踢出原因可诊断 |
| F-02 | Microsoft 登录 | 设备码流程、令牌缓存目录、令牌失效均可处理；不记录凭据 |
| F-03 | 聊天与命令 | 能收发普通聊天；有权限时能发送 `/` 命令并记录服务器反馈 |
| F-04 | 基础动作 | 移动、看向、挖掘、放置、攻击、装备、使用物品均有超时和结果核验 |
| F-05 | 背包与容器 | 合成、工作台、熔炉、箱子操作失败后不会错误标记成功 |
| F-06 | pathfinder | 1.21.1 常见地形、跨水域、挖掘/搭路、停止与超时可控；事件循环延迟达标 |
| F-07 | 插件候选 | collectblock、pvp、tool、auto-eat、armor-manager 分别测试；不合格即移除或自研 |
| F-08 | 版本数据 | `minecraft-data('1.21.1')` 能加载；核心物品、方块、配方与目标服行为一致 |
| F-09 | 四类模型协议 | 真实端点完成文本、单工具、多轮与合法结构化输出；429、超时、非法结构化及协议请求形状由可编排假 Provider 契约测试补齐。仅在适配器声明流式能力后增加真实流式门禁 |
| F-10 | 进程监督 | 强杀玩家进程后父进程能检测、退避重启、恢复检查点且不形成重启风暴 |

只有 F-01 至 F-10 全部通过，版本组合才可从 `candidate` 进入 `verified`。任何失败都必须在 Adapter 或能力层明确暴露，不允许靠提示词掩盖。

## 0.5 原文中的主要不可行假设及处置

| 原假设 | 问题 | 修正 |
|--------|------|------|
| “上游升级后业务零改动” | 无法绝对保证行为与契约永不变化 | 改为锁定生产版本、升级隔离、契约阻断、可回退 |
| “技能幂等、容器事务回滚” | 游戏世界动作通常不可回滚，也无法严格幂等 | 改为可重入、执行后核验、补偿和人工可诊断 |
| “Runtime 无状态” | Runtime 有在途动作、连接和本地缓存 | 改为可重建；持久状态外置，在途状态通过日志与检查点恢复 |
| “进程内看门狗检测事件循环假死” | 同一事件循环阻塞时定时器也无法执行 | 父进程心跳为最终判据；进程内检测只处理逻辑停滞 |
| “插件都是统一官方生态” | 多个插件由不同维护者维护，更新时间差异大 | 每插件独立验证，原生 API 优先 |
| “minecraft-data 是完整绝对真值” | 它提供结构数据，不覆盖完整玩法策略与服务器差异 | 结构事实、人工科技图、攻略语料分层，并保留来源 |
| “在线结果直接回填知识库” | 可能受提示注入、版本错误或来源不可信影响 | 先进入低置信隔离缓存，经校验后才能晋升 |
| “Docker 动态创建每玩家容器” | 需要 Docker Socket/K8s 等高权限控制面 | 首期由 `runtime-host` 在容器内 fork 每玩家子进程 |
| “可选自带 MC 服务器” | 超出用户明确边界，且引入 Java 运行时 | 完全移除，测试也只连接外部预配置服务器 |
| “组队协调作为当前路线图” | 用户明确暂不需要 | 删除队伍黑板、任务市场和内部协作 API |

## 0.6 当前验证边界

当前工作区准备发布 `v0.1.19` M1 源码预发布，已包含源码、自动化测试与真机探针。当前能够确认：

- 本次发布候选已通过 `pnpm run release:check`：后端/Web 类型检查、59 个测试文件（924 项通过、1 项条件跳过）、ESLint、依赖边界、公开树扫描与 Web 生产构建均成功；
- 兼容 Chat Completions 的测试端点已有 F-09 文本、工具、多轮与结构化真实调用证据；
- 当前 1.21.1 Vanilla 世界已完成 F-01、F-03 至 F-08、F-10 真机回归，8 项通过、0 项失败、2 项按环境条件跳过；
- 文档、协议契约与当前 M1 实现已重新对齐。

以下内容仍须在相应环境中实测，不能从本地自动化或单次金丝雀外推为“已验证”：

- collectblock/tool 等候选插件的独立真服场景，以及复杂地形、背包满、工具损坏与抢占取消边界；
- Docker Compose、PostgreSQL 迁移、面向用户的备份恢复流程和故障恢复；
- 72 小时长稳；
- 从零生存、下界、末地与完整通关成功率。

因此，`v0.1.19` 只能标记为源码预发布，不能宣称稳定生产、便携制品或无人值守验收已经完成。
