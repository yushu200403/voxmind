# INIT.md · VoxMind 开发进度快照

> 更新时间：2026-07-28（本文件随开发推进滚动更新）
> 文档基线：`docs/` v0.3 审计定稿；工程约定见 `ENGINEERING.md`；工具链偏差见 `docs/adr/0001-source-run-toolchain.md`

## 2026-07-28 持续 Agent、记忆与态势治理

- 主 Agent 已改为跨决策持续会话：事件、执行结果、assistant 消息和工具结果沿用同一历史；事件若在工具执行途中到达，会附带当前工具详情。
- 工作记忆目标保留最近 40 条原始记录；总数超过 50 条时，把旧摘要与旧记录共同压缩。工具调用组不会从中间切开，模型压缩失败时使用确定性摘要并告警。
- 高频触发改为按游戏态势归并：默认 32 格观测、20 格危险、12 格紧急、40 格解除，3/6 只进入危险/紧急；P1 不受普通额度阻塞，P2/P3 使用令牌桶。
- 同签名 Tier2 并发判定合并为一次请求，成功缓存 30 秒、失败缓存 5 秒；同类型但载荷不同不共享结果。
- 连接失败时不启动认知；死亡只记录并等待重生，重生后再恢复决策；危险升级或反射发生后，过时决策的目标变更与动作均不得落地。
- **当前质量基线（2026-07-28 本地回归）**：52 个测试文件、698 项通过、1 项条件跳过；后端/Web 类型检查、ESLint、dependency-cruiser、Web 生产构建和差异检查均通过。真实 Minecraft、Microsoft 登录、Docker/PostgreSQL 与 72 小时长稳不由本轮回归重新证明。

## 2026-07-27 配置与模型能力校准补充

- 默认模型端点已切换为 VVEAI OpenAI Chat Completions 兼容接口：`https://api.vveai.com/v1`。
- 主 Agent 使用 `gemini-3.6-flash`；小 Agent 使用 `gemini-3.1-flash-lite`。密钥只放在本地 `.env` 的 `VOXMIND_KEY_VVEAI`，不进入仓库。
- 真实 F-09 最小探针：主模型的文本、工具调用、工具结果多轮和结构化 JSON 均通过；小模型的文本、工具调用和结构化 JSON 通过，但在工具仍可用时可能重复调用工具而不返回文本。因此小模型只保留在研究、门卫、记忆提炼和对话等受限角色，研究循环必须保留步数上限与强制最终输出兜底。
- 网关 `/v1/models` 清单已确认两个精确模型标识均可用；未自动替换为 preview 或 search 变体。

## 一、总体状态

**当前处于 M1 最小闭环试运行阶段，M0 真机闸门已有历史通过记录；M2 及以后能力仍按路线图推进。**

- **历史质量基线（2026-07-26 22:44 实测）**：类型检查通过；**622 个自动化测试全绿**（45 文件，含三进程真实 fork 链 e2e）；eslint / depcruise 零违规；web 构建通过。当前基线见上方 2026-07-28 更新。
- **真机 M0（用户本机 1.21.1 offline 服务器，127.0.0.1:25565）**：**9 PASS / 0 FAIL / 1 SKIP**（F-02 微软登录按设计门控）。F-01 完整版 20/20 连接循环、RSS 平台期无泄漏；F-06 事件循环 p99=32ms（判据 100ms）；F-09 模型金丝雀全过。依赖组合已晋升 `support-matrix.json` **verified**（完整证据入档）。
- **整套系统真机试运行（M1 验收路径，历史证据）**：控制面+runtime-host+player-runtime 三进程真实拉起，AI 玩家 VoxBot 成功连入用户服务器（connected/满血/坐标实时上报），模型经集中网关完成决策与工具调用闭环。2026-07-28 的态势/记忆改造尚未重跑真实服务器剧本，当前只由自动化回归证明。

**真机试运行中发现并处理的问题**：
1. `.env` 被 PowerShell 写成 UTF-8 BOM → `--env-file` 解析出带隐形前缀的变量名 → 网关 auth 失败。已改 LF 无 BOM 写法（教训：Windows 下生成 env 文件必须无 BOM）。
2. DeepSeek-V4-Flash 首轮决策输出字段名不合 schema → prompts/main-brain.md 增补精确 JSON 示例与字段说明。
3. runtime-host 启动时未主动发 handshake，曾导致控制面 `/ready` 在首个玩家事件前返回 503；后续已修复为启动即发送 handshake envelope。
4. fastify 对无 Content-Type 的空 POST 返回 415（REST 客户端需始终带 `Content-Type: application/json`，web-ui 本来就带，curl 脚本注意）。

**剩余工作**：① 对 2026-07-28 新调度与持续记忆重跑 M1 真机剧本，并重新校准高压场景调用成本；② M2+ 按 docs/17 推进。

## 〇、夜间自主推进日志（2026-07-26 深夜 → 27 凌晨，用户授权全自主）

| 时间 | 步骤 | 结果 |
|---|---|---|
| 23:5x | **控制台增强 + 玩家统计全链路**（3 子智能体并行）：断开/重连世界、暂停/恢复 AI 四个控制端点贯穿 协议→AI进程→控制面→网页；统计（死亡/成就/在线时长/移动距离/决策/技能成败/物品 top50）持久化跨重启续算 + WS 实时推送 + 网页统计面板；成就从服务器广播中英双语解析；顺带修复 cognition stop 后不可重启缺陷 | ✅ 全仓 660 测试全绿，commit `ef4dd56` |
| 00:0x | **成本实测校准**（docs/8.7.2 要求，数据源=今晚 19 分钟真机运行的 costs 计量表）：主决策 DeepSeek 84 次调用（含工具循环步）/输入 32.6 万 token 其中 **68% 命中提示缓存**/输出 4.6 万；判定层仅 7 次小模型调用（Tier0/1 规则挡掉绝大多数）。折算 ≈120 万 token/时；较文档假设（30 次决策/时）实际唤醒频率更高（夜战威胁风暴 + 每决策多轮工具调用），digest 合并窗口有效但生存高压期决策密度大——后续可调 `minDecisionIntervalMs`/快照预算控频。用户端点免费，预算硬顶无忧 | ✅ 数据入档本表 |
| 00:1x | **判定层规则补充**：`perception.advancement.made` 进 Tier1 确定性规则（BUFFER low 0.4），成就不再触发小模型判定 | ✅ cognition 62 测试全绿 |
| 00:1x | **易用性**：新增根 `README.md`（项目门面+快速开始）与 **`start-voxmind.bat` 双击启动脚本**（自动开浏览器/缺 .env 提示/关窗即停） | ✅ |
| 00:2x | **three.js 3D 视觉**（专职子智能体）：详情页体素悬浮岛实时场景（岛形按玩家 id 种子生成、小人随真实坐标/朝向移动带步行动画、主世界/下界/末地维度换肤、生命饥饿双弧光环 shader、200 点发光轨迹、死亡爆散/成就喷泉粒子、掉线去饱和特效）+ 列表页星野横幅；性能红线全落实（16 draw call/锁像素比/无阴影/不可见暂停/卸载全量释放/three 懒加载独立分包——首屏 275KB 不含 three）；WebGL 失败优雅降级 | ✅ commit `7db6e2c`（depcruise 顺带排除 dist 误报） |
| 00:3x | **新版本上线实测**：重启整套系统——`/ready` 立即翻绿（握手修复生效）✅；统计管线上报 ✅；**检查点恢复实证：重启后 AI 记得"还差 7 个云杉原木"精确续上** ✅；3D 资源正常服务 ✅ | ✅ |
| 00:4x | **发现用户 MC 服务器已停**（25565 拒绝连接，应为用户睡前关闭）：VoxBot 按设计重试后保持存活等指令未崩溃。鉴于无世界可玩且电脑将自动关机 → 执行优雅收尾：stop VoxBot（status=stopped，检查点在库）→ 停控制面。全链干净落地 | ✅ |

### 给明早的你（用户）：怎么继续

1. 先开你的 Minecraft 服务器（和昨晚一样，127.0.0.1:25565，offline 模式）。
2. **双击仓库根的 `start-voxmind.bat`**——控制面自动启动并打开管理网页。
3. 网页上点 VoxBot 的「启动」——它会带着记忆回到世界（上次进度：已做出工作台，正在采集剩余云杉原木，下一步木镐）。
4. 新功能都在详情页：**3D 实时场景**（顶部）、**统计面板**（死亡/成就/时长/距离/物品）、**暂停 AI / 断开世界**等控制按钮。

### 观察备忘（非阻塞小项）
- orchestrator 收 host 握手时日志 `orchestrator.host-handshake ok:false`（握手 payload 解析分支的小瑕疵，/ready 功能正常翻绿）——下次会话顺手查一下 parse 分支。
- 服务器停机期间 AI 决策空转的问题已修复：连接失败时认知保持未启动，连接恢复后再启动并触发恢复决策。
- StateSummary 无 yaw 字段：3D 小人转身靠移动方向推导；Runtime 上报 yaw 后前端零改动生效（契约加可选字段即可）。

## 二、阶段实现清单（以下包级测试数为 2026-07-26 历史快照）

### 提交历史（主线）
| commit | 内容 |
|---|---|
| `9588456` 前 | 地基：工具链/契约/core/protocol/config + Wave A 六基础包（199 测试） |
| `9588456` | Wave B/C：mc-adapter/model-gateway/memory/perception/skills（199 测试） |
| `4074c92` | knowledge：真值层/BM25 检索/科技树 41 节点/接地闸 + 24 篇双语语料（53 测试） |
| `0bfd3a6` | Wave E1：runtime-host/control-plane/web-ui + 跨进程协议扩展（52 测试） |
| `ae8f296` | Wave D：cognition 认知层（62 测试） |
| `fbedec9` | player-runtime 组装 + M0 探针 + REST/WS 对齐修复 + mc-adapter ESM 修复 |

### 包层（packages/，全部含 contracts.ts 契约）
| 包 | 职责一句话 | 测试 |
|---|---|---|
| core | Result 错误模型/事件总线与目录/Clock·Rng 注入/规范化 MC 类型 | 10 |
| protocol | 跨进程 Envelope + 控制/遥测/模型代理/host 命令 zod 契约 | — |
| config | 分层配置 + 全量 schema + 热更（追踪条数锁死 200） | 20 |
| telemetry | JSON 日志自动脱敏 + 指标分位数 | 17 |
| persistence | node:sqlite 双库/FTS5 中文分词/写队列/迁移/200 条事务淘汰/InMemory + 故障注入 | 70 |
| reliability | 看门狗/恢复阶梯 L1-L3+安全模式/检查点/重启风暴熔断 | 32 |
| i18n | 回退链/插值/语言检测 + zh-CN·en 键完整性 | 24 |
| game-data | minecraft-data 1.21.1 唯一入口 + 策展熔炼燃料/别名 368/译名 303 | 26 |
| mc-adapter | Mineflayer 防腐层 + FakeAdapter 假世界 + support-matrix（verified 空=诚实） | 37 |
| model-gateway | 四协议适配/治理管线/结构化重试环/FakeProvider/成本计量 | 37 |
| knowledge | A 真值 + B BM25 全文检索（24 篇语料）+ C 科技树 41 节点 + 接地闸 | 53 |
| memory | 长期记忆（双路提炼/查重/软遗忘）+ 工作记忆预算装配 | 33 |
| perception | 世界模型信念/聚合降采样/六档快照投影 | 35 |
| skills | 技能引擎（单主技能/reflex 抢占/超时/去重）+ 12 个 M1 技能真配方接地 | 57 |
| cognition | Gatekeeper 三级判定/主决策工具循环/目标栈/17 只读工具最小权限/决策追踪 | 62 |

### 应用层（apps/）
| 应用 | 职责 | 测试 |
|---|---|---|
| player-runtime | 单玩家进程组装（9.9 启动序列/IPC 模型代理/检查点**重启恢复已实证**/优雅关闭） | 21 |
| runtime-host | 子进程监督（租约/心跳假死/退避重启/风暴隔离/消息中继），真实 fork+tsx 实测 | 21 |
| control-plane | REST /api/v1 + WS 频道（seq 补投）+ 遥测落库 + 集中模型网关（密钥只在此） | 31+13 |
| web-ui | React 管理界面（玩家卡片/创建/启停/详情/追踪折叠/指令聊天/中英切换） | build 门禁 |

### M0 探针（scripts/test-mc-client，历史执行记录）
`node node_modules/tsx/dist/cli.mjs scripts/test-mc-client/src/main.ts --probe all`
- **离线已实测 PASS**：F-08 版本数据（minecraft-data 1.21.1 加载+20 项核心真值）、F-10 进程监督（真实 fork→SIGKILL 强杀→退避重启 1041ms）。
- **初始待真机清单**：F-01 连接循环 / F-03 聊天命令 / F-04 基础动作 / F-05 背包容器 / F-06 寻路+事件循环延迟 / F-07 插件；这些条目的后续历史结果见本文件“一、总体状态”。F-02 微软登录仍由 `TEST_MS_AUTH=1` 门控，未授权时按设计跳过。
- 输出：终端表格 + `scripts/test-mc-client/last-run.json` + support-matrix 更新建议。

### 本轮修掉的真 bug（多智能体交叉发现）
1. mc-adapter：pathfinder CJS 命名导入在真实 Node ESM 下 SyntaxError（探针发现，已修+实测）。
2. web-ui WS 断线补投从未生效（消息形状与服务端不符，对齐修复+契约测试）。
3. web-ui 删除玩家的数据清理参数被服务端静默忽略（confirm→purge，弹窗文案同步改）。
4. memory 召回时 touch 写失败会吞掉整次召回结果（修复：副作用降级不砸主流程）。

## 三、运行手册与剩余细节（给下一个会话）

1. **已完成的收尾**（2026-07-26 深夜）：scripts/*/test 已并入根 vitest/tsconfig；lint 全仓清零；三进程真实 fork 链 e2e 已入 `test/e2e/`（5 用例，含模型代理往返）；M0 真机全过、support-matrix 晋升 verified。
2. **运行整套系统**：`node --env-file=.env --import tsx apps/control-plane/src/main.ts`（node 用 D:\MainProgram\NodeJS 绝对路径）→ 浏览器 `http://127.0.0.1:7860`（web-ui 已构建于 apps/web-ui/dist，控制面自动托管）→ 创建/启动玩家。REST 调试注意始终带 `Content-Type: application/json`。
3. **重跑探针**：`TEST_MC_HOST=127.0.0.1` + `tsx scripts/test-mc-client/src/main.ts --probe all [--full]`；模型金丝雀加 `VOXMIND_E2E_LLM=1`（.env 必须无 BOM）。
4. **当前模型路由事实**：示例使用 VVEAI 的 OpenAI Chat Completions 兼容端点；主 Agent 为 `gemini-3.6-flash`，小 Agent 为 `gemini-3.1-flash-lite`。已完成文本、工具调用与结构化输出的最小探针；小模型工具循环必须保留步数上限与强制最终输出兜底。
5. **已知边界**（诚实清单）：F-04 的 attack/useItem 与跨水域/挖掘搭路地形族需真机剧本补测（探针 notCovered 已标注）；Gemini/Responses/Anthropic 适配器 `[CANARY-VERIFY]` 待对应真实端点；流式/Prompt 缓存/向量/PostgreSQL/Docker/一键包按路线图后置。

## 四、工程入口（新会话必读顺序）

1. `ENGINEERING.md` —— 工具链绝对路径调用（Node 24 在 D:\MainProgram\NodeJS，pnpm 在 .tools/）、严格 TS 陷阱、架构铁律。
2. `docs/README.md` 决策速查表 —— 产品硬约束。
3. 本文件第三节 —— 从哪继续。
4. 验证命令：`pnpm typecheck && pnpm test`（另加探针套件 `vitest run --config scripts/test-mc-client/vitest.config.ts`）。
