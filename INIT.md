# INIT.md · VoxMind 开发进度快照

> 更新时间：2026-07-26 晚（本文件随开发推进滚动更新）
> 文档基线：`docs/` v0.3 审计定稿；工程约定见 `ENGINEERING.md`；工具链偏差见 `docs/adr/0001-source-run-toolchain.md`

## 一、总体状态

**开发路线**：地基 → Wave A（基础包）→ Wave B（防腐层/网关/知识/记忆）→ Wave C（感知/技能）→ Wave D（认知层）→ Wave E（四个应用）→ Wave F（M0 探针 + 集成测试）→ 全量回归 → 真机服务器测试。

**当前位置**：Wave A/B/C/D（含认知层）与 Wave E 的 3 个应用已全部完成并提交；**正在并行推进**：player-runtime（组装进程）、M0 探针脚本（F-01~F-10）、REST/WS 前后端对齐。之后串行收尾：全链路集成测试 → 全量回归。真机服务器测试尚未进行（等本地回归全绿后才需要开服务器）。

**全仓质量基线（最近一次全量验证，认知层落地时）**：TypeScript 严格类型检查通过；**565 个自动化测试全绿**；eslint 与 dependency-cruiser（架构依赖方向）零违规。

## 二、已完成清单

### 0. 工具链与地基（commit `a4cb6ef`…）
- pnpm 11.17.0 装入项目 `.tools/`，全程用 `D:\MainProgram\NodeJS\node.exe`（Node 24.18.0）绝对路径调用，不碰系统环境变量。
- monorepo：pnpm workspaces + TS 5.9.3 严格模式 + vitest 4 + eslint 10 + dependency-cruiser 架构门禁。
- **关键实测定案**：存储用 Node 24 内置 `node:sqlite`（FTS5 全文检索与 `Intl.Segmenter` 中文分词均本机实测可用）→ 全项目零原生编译依赖，利于以后打一键包。
- 全部 15 个包 + 4 个应用的**契约（contracts.ts）由架构统一起草定稿**，实现不得改签名——这是多智能体并行开发不打架的基础。
- 4 个 Agent 提示词模板 v1（`prompts/`）；本地模型配置（`config/local.json` + `.env`，均已 gitignore，密钥不入库）。

### Wave A · 六个基础包（199 测试）
| 包 | 内容 | 测试 |
|---|---|---|
| `persistence` | node:sqlite 双库（每玩家/控制面）+ WAL + 迁移器 + FTS5 中文预分词 + 写队列 + 决策追踪 200 条同事务淘汰 + InMemory 假实现 + 故障注入钩子 | 70 |
| `telemetry` | 结构化 JSON 日志 + 密钥自动脱敏（Bearer/sk- 掩码/循环引用安全）+ 指标 p50/p95/p99 | 17 |
| `i18n` | 回退链（zh-TW→zh-CN→en）/插值/语言检测 + zh-CN/en 种子资源（键完整性测试强制一致） | 24 |
| `config` | 分层配置（默认→文件→环境变量→玩家覆盖→热更）+ zod 全量 schema（追踪条数锁死 200） | 20 |
| `reliability` | 看门狗（多信号卡死检测）/恢复阶梯 L1-L3 + 模型层安全模式分支/检查点/重启风暴熔断 | 32 |
| `game-data` | minecraft-data 1.21.1 唯一入口 + 策展熔炼/燃料表（上游缺失，已实测）+ 中文别名 368 条/译名 303 条 | 26 |

### Wave B · 四个核心服务包（160 测试）
| 包 | 内容 | 测试 |
|---|---|---|
| `mc-adapter` | Mineflayer 防腐层：真实适配器（编译级完成，真机行为点全部标注 `[M0-VERIFY]` 待实测）+ **FakeAdapter 可编排假世界**（下游全部离线测试的地基）+ support-matrix（verified 诚实为空） | 37 |
| `model-gateway` | 四协议适配器（OpenAI Chat/Responses、Anthropic、Gemini）+ 治理管线（超时/退避重试/熔断/并发闸/预算硬顶）+ 结构化输出校验重试环 + 假 Provider + 成本计量 | 37 |
| `knowledge` | A 层真值 + B 层纯 JS BM25 全文检索（**24 篇自研中英双语攻略语料**）+ C 层科技树 **41 节点**（通关主干，机器校验）+ 接地闸（"发电机"类幻觉在此被否决并给替代建议） | 53 |
| `memory` | 长期记忆（规则+小模型双路提炼/查重/软遗忘归档）+ 工作记忆 Token 预算装配（system 永不丢） | 33 |

### Wave C · 感知与技能（92 测试）
| 包 | 内容 | 测试 |
|---|---|---|
| `perception` | 世界模型信念（新鲜度元数据/单写者）+ 降采样聚合器（去抖/阈值/沿触发/进出半径/背压合并摘要）+ 六档 Token 友好快照投影 | 35 |
| `skills` | 执行引擎（单主技能/reflex 抢占/超时/优雅中断/去重/journal）+ **12 个 M1 技能**（走/回家/砍树/挖矿/合成/熔炼/进食/逃险/撤退/捡物/存取箱），全部真配方接地 + 执行后背包核验 | 57 |

### Wave E1 · 三个应用（52 测试）
| 应用 | 内容 | 测试 |
|---|---|---|
| `runtime-host` | 玩家子进程监督者：租约防双开/心跳 15s 假死判定/退避重启/风暴熔断隔离/消息中继；真实 fork+tsx 启动链已实测 | 21 |
| `control-plane` | REST `/api/v1`（玩家 CRUD/启停/指令/追踪/知识检索/配置热更）+ WS 实时频道（seq 补投/resync）+ 遥测摄入落库 + **集中模型网关代理**（子进程不持密钥）| 31 |
| `web-ui` | React 19 管理界面：玩家卡片/创建表单/启停/详情实时面板/决策追踪折叠详情/指令与聊天/中英切换（59 键）；构建产物 gzip 83KB | 构建门禁 |

### Wave D · 认知层 `cognition`（62 测试，commit `ae8f296`）
- **Gatekeeper 三级判定**：Tier0 反射规则（生命危急→进食/岩浆溺水→逃离，微秒级不经模型）→ Tier1 确定性规则全表（owner 指令/技能收尾/威胁类保守唤醒；环境类缓冲；专门通路忽略）→ Tier2 小模型分类（仅模糊事件，30 秒同签名缓存，失败保守降级）。
- **主决策 Agent 循环**：上下文预算装配 → 只读工具循环（17 个工具最小权限：感知查询/知识库全家/记忆召回/目标查看/技能预检）→ 结构化决策输出校验（失败重试）→ 目标栈原子应用 → 技能提交制执行（不在模型循环内产生世界副作用）。
- **反幻觉闭环**：接地闸在执行前否决幻觉目标（如"造发电机"），否决理由+正确替代反馈回下一轮决策上下文。
- **稳定性**：反射可抢占在途决策（其目标变更整体作废）；唤醒合并窗口治理高频事件；连续 3 次模型失败发模型层卡死信号（进安全模式通路）；决策失败事件放回缓冲自然重试。
- 委派研究子循环、发言润色+节流、每决策一条完整可观察追踪。

### 跨进程协议（`packages/protocol`）
Envelope 信封 + 控制命令 + 遥测 + 握手版本协商 + **模型代理**（Runtime→控制面集中网关）+ host 管理命令 + 消息路由包装（RelayToPlayer/FromPlayer）——三个进程按同一契约实现，收发两端 zod 校验。

## 三、进行中 / 未完成

| 项 | 状态 |
|---|---|
| `player-runtime`（把全部模块组装为单玩家进程：IPC 模型代理/心跳遥测/检查点恢复启动序列/优雅关闭） | ⏳ 子智能体实现中 |
| M0 探针脚本（scripts/test-mc-client，F-01~F-10；离线可跑的 F-08 版本数据与 F-10 进程监督会当场本机实测） | ⏳ 子智能体实现中 |
| REST/WS 前后端对齐（以 control-plane 实测契约为准修 web-ui + 加对齐契约测试钉死） | ⏳ 子智能体实现中 |
| 全链路集成测试（假世界+假模型：事件→判定→决策→技能→记忆→检查点→**杀进程重启恢复**） | 排队（等 player-runtime） |
| 全量回归（typecheck/test/lint/depcruise/build 全绿）+ 提交 | 排队（最后一步） |
| **真机服务器测试（M0 闸门 F-01~F-07 连服实测 + F-09 模型金丝雀）** | 等本地回归完成后进行；**届时才需要用户开 Minecraft 服务器**（127.0.0.1:25565，offline 模式） |

## 四、已知偏差与待验证项（诚实清单）

- Mineflayer 真实适配器的行为**未经真机验证**（无服务器可连），所有不确定点在代码中标注 `[M0-VERIFY]`；support-matrix 的 `verified` 保持空数组。
- 四协议适配器中 Gemini/Responses/Anthropic 的线上形状标注 `[CANARY-VERIFY]`，待真实端点金丝雀验证（用户端点为 Chat Completions 格式，主路径已可用）。
- 流式输出、Prompt 缓存标注、向量检索增强、PostgreSQL/Docker：接口已预留，按路线图属后续里程碑，本期不实现。
- 生产打包（dist/一键包）推迟到 M8；开发期 tsx 直跑源码（ADR-0001）。
- 用户提供的模型：DeepSeek-V4-Flash（推理模型，做 Gatekeeper 1.5s 低延迟档需实测，慢则该档换 llama3.1-8B——`config/local.json` 已按此配置）。

## 五、给下一个会话/开发者的入口

- 工程约定与常用命令：`ENGINEERING.md`（Node/pnpm 绝对路径调用方式）
- 权威设计：`docs/README.md` 决策速查表 + 各章
- 全量验证：`pnpm typecheck && pnpm test`（经 `.tools` 内 pnpm，见 ENGINEERING.md §1）
- 运行控制面（等 player-runtime 完成后）：`node --env-file=.env --import tsx apps/control-plane/src/main.ts`
