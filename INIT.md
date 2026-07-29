# INIT.md · VoxMind 开发进度快照

> 更新时间：2026-07-29（本文件随开发推进滚动更新）
> 文档基线：`docs/` v0.3 审计定稿；工程约定见 `ENGINEERING.md`；工具链偏差见 `docs/adr/0001-source-run-toolchain.md`

## 2026-07-28 Aternos 真实服持续迭代

- 控制面、runtime-host 与 VoxBot 已连接用户提供的 Aternos 1.21.1 offline 服务器；地址和端口仅保存在被 Git 忽略的 `config/local.json`，不写入公开文档。
- 现有 VoxBot 通过停止态 `PATCH /players/:id` 原子迁移服务器地址，玩家 ID、`player.db`、检查点、目标、记忆和统计均保留。
- 真服定位并修复 Mineflayer 氧气单位错误：陆地满氧由错误的 `20/400` 统一为核心契约的 `300`，假溺水 `survive.fleeDanger` 不再反复抢占采集。
- 真服定位并修复“伪技能假成功”：未注册技能或非法参数会立即反馈并续跑；已授权只读工具被错投为 `nextAction.skill` 时会安全执行并把结果回灌，不再浪费一轮模型调用只为改格式。
- 采集/挖掘改为 4 格方块交互接近范围，并等待掉落物与合成背包同步；真服已实际拾取丛林原木、合成木板/木棍/工作台与木斧。
- 新增并真服验证 `place.block`：VoxBot 已把背包工作台放置到附近地面，随后真实合成木斧与木剑；基础工具链已完成。该阶段死亡数为 0，后续溺水事故与当前累计值见下方 2026-07-29 记录。
- 目标操作改为内存计算后原子替换；终态祖先下的活动后代会自动归档，重复 `push` 保留原父级。
  真服 seq 153 已把 `task-suicide-unstuck` 设为 `abandoned`，数据库确认该分支 38 个节点中
  36 个已归档、2 个原本已完成，不再残留活动后代；当时 10 个活动节点收束为一条链，但深度仍需继续治理。
- 决策追踪新增模型调用次数与累计请求字符数。真服 seq 95 显示一轮决策发生 3 次模型往返、累计重发约 6.8 万字符、供应商计量 2.67 万输入 Token；模型响应仍可能达到 30–58 秒。
- 服务器命令默认关闭；禁用时命令不触达适配器，本轮 `goalOps` 也不落库，避免 `/tp`、`/kill` 等偏离普通生存逻辑。重启前的 `/kill` 尝试未造成死亡。
- 真服 seq 147 已实际验证 `/list` 被追踪为 `server-command-disabled`，适配器未执行命令；
  暂停期间收到的 owner 指令现在进入最多 32 条的有界队列，恢复认知后按顺序回放，不再因订阅注销而丢失。

## 2026-07-28 持续 Agent、记忆与态势治理

- 主 Agent 已改为跨决策持续会话：事件、执行结果、assistant 消息和工具结果沿用同一历史；事件若在工具执行途中到达，会附带当前工具详情。
- 工作记忆默认保留最近 32 条原始记录（可配 25–50）；总数超过 50 条时，把旧摘要与旧记录共同压缩。工具调用组不会从中间切开，模型压缩失败时使用确定性摘要并告警；压缩不再阻塞生存决策关键路径。
- 高频触发改为按游戏态势归并：默认 32 格观测、20 格危险、12 格紧急、40 格解除，3/6 只进入危险/紧急；P1 不受普通额度阻塞，P2/P3 使用令牌桶。
- 同签名 Tier2 并发判定合并为一次请求，成功缓存 30 秒、失败缓存 5 秒；同类型但载荷不同不共享结果。
- 连接失败时不启动认知；死亡只记录并等待重生，重生后再恢复决策；危险升级或反射发生后，过时决策的目标变更与动作均不得落地。
- **当前质量基线（2026-07-29 本地回归）**：54 个测试文件、756 项通过、1 项条件跳过；后端/Web 类型检查、ESLint、dependency-cruiser、Web 生产构建和差异检查均通过。真实 Minecraft 已验证基础工具链、氧气、放置、合成同步、服务器命令禁用与 `worldView`；Microsoft 登录、Docker/PostgreSQL 与 72 小时长稳仍未由本轮证明。

## 2026-07-28 前端重构与真实局部态势

- Web UI 已改为纯黑白新粗野主义/线框/无圆角的紧凑表格式布局；桌面端固定全屏外壳并使用内部容器滚动，移动端使用响应式单列和自然页面滚动。
- 新增亮色、暗色、跟随系统三种主题；浏览器存储不可用时仍可在当前页面切换，不阻断应用挂载。
- 玩家列表从卡片网格改为紧凑数据表，危险操作使用自定义确认对话框，状态和错误使用自定义 Toast。
- 原装饰性 Three.js 场景已替换为真实局部态势：玩家坐标与朝向、本页会话采样轨迹、48 格内最多 32 个真实附近实体，以及环境、昼夜阶段和天气。参考网格不是地形。
- Runtime 通过现有低频 `state` 频道上送可选 `worldView`；断线时停止上送旧态势。页面保留最后观测，15 秒无新观测时标记过期，切换玩家、维度、断线或长空档后轨迹不会错误连线。
- Edge 自动化已复验 1440×900 桌面端和 390×844 移动端：三主题、刷新持久化、自定义确认框取消、
  严格零圆角、桌面整页固定、移动自然滚动和无水平溢出均通过；新增 SVG 站点图标消除资源 404，
  WebGL 降级面板在移动端不再空占 700px。当前无头环境未提供可用 WebGL，真实画布仍未冒充完成硬件渲染验收。

## 2026-07-29 配置与模型能力校准补充

- 仓库公开示例与本机运行配置均使用 `https://im33.xyz/v1` 的 OpenAI Chat Completions 兼容接口，主 Agent 与子 Agent 均使用 `gemini-3.5-flash`。
- 真实密钥只放在被 Git 忽略的本地 `.env`，公开示例仅保留占位符。
- 真服已持续使用该模型完成文本、工具调用、工具结果多轮和结构化 JSON；工具循环仍必须保留步数上限、结构校验和强制最终输出兜底。

## 2026-07-29 决策安全、目标树与溺水治理

- 普通态势、周期检查和恢复决策不再取消正在执行的主技能；新动作等待技能终态。真服已观察
  `gather.wood`、`nav.goto`、`mine.block` 与 `collect.drops` 完整运行到真实终态，不再出现毫秒级
  `aborted`。只有玩家显式指令和保命反射可抢占。
- 技能注册与参数、只读工具、知识接地、代码级安全策略和目标操作在任何副作用前统一预检；
  非法技能、非法参数、主动求死/伪“重置碰撞”计划或目标树错误都会使本轮目标与动作一起拒绝，
  并最多立即恢复续跑一次。
- 活动目标树现强制根节点种类为 `goal`、活动根最多两个、种类向下、路径最多四层，
  同父同类活动分支最多两个；
  `complete`、`abandon`、`reprioritize` 使用未知 ID 时整批报错，不再静默成功。
- 取消类技能结果会以调度/生命周期事实进入 digest 与持续记忆，明确不能作为物理死锁证据。
- 真服暴露通用 `survive.fleeDanger` 在溺水时可能把玩家带向更深水域并导致死亡，累计死亡变为 4。
  已新增不经过 pathfinder 的 `survive.surface`，默认在氧气低于 `180/300` 时上浮到恢复并释放控制键；
  自动化路径已通过，但尚未为验收故意制造危险，仍待安全自然场景真服复验。
- 本轮停止前只读核对玩家库：共有 11 个活动节点、2 个活动根，结构约束仍满足，但木材与工作台
  进度存在重复分支。为保留领域不变量，本轮没有绕过目标栈直接修改 SQLite，也没有为清理数据
  重新启动 Agent。

## 2026-07-29 本轮迭代收尾

- 已停止真服自主迭代：控制面接受暂停命令，收尾核对时 Player Runtime 为断开状态，不再继续
  行为试验或模型调用。
- 修复多产物配方数量语义：`craft.item` 按目标产物数计算配方执行次数，Fake 与 Mineflayer Adapter
  统一把底层参数解释为执行次数，避免 12 个木板被误当成执行 12 次配方。

## 一、总体状态

**当前处于 M1 最小闭环试运行阶段，M0 真机闸门已有历史通过记录；M2 及以后能力仍按路线图推进。**

- **历史质量基线（2026-07-26 22:44 实测）**：类型检查通过；**622 个自动化测试全绿**（45 文件，含三进程真实 fork 链 e2e）；eslint / depcruise 零违规；web 构建通过。当前基线见上方 2026-07-28 更新。
- **真机 M0（用户本机 1.21.1 offline 服务器，127.0.0.1:25565）**：**9 PASS / 0 FAIL / 1 SKIP**（F-02 微软登录按设计门控）。F-01 完整版 20/20 连接循环、RSS 平台期无泄漏；F-06 事件循环 p99=32ms（判据 100ms）；F-09 模型金丝雀全过。依赖组合已晋升 `support-matrix.json` **verified**（完整证据入档）。
- **整套系统真机试运行（M1 验收路径，当前证据）**：控制面+runtime-host+player-runtime 三进程真实拉起，AI 玩家 VoxBot 成功连入 Aternos 服务器，完成丛林木采集、工作台放置、木斧与木剑合成；态势/记忆改造、氧气修复和真实 `worldView` 均已在该服运行。

**真机试运行中发现并处理的问题**：
1. `.env` 被 PowerShell 写成 UTF-8 BOM → `--env-file` 解析出带隐形前缀的变量名 → 网关 auth 失败。已改 LF 无 BOM 写法（教训：Windows 下生成 env 文件必须无 BOM）。
2. DeepSeek-V4-Flash 首轮决策输出字段名不合 schema → prompts/main-brain.md 增补精确 JSON 示例与字段说明。
3. runtime-host 启动时未主动发 handshake，曾导致控制面 `/ready` 在首个玩家事件前返回 503；后续已修复为启动即发送 handshake envelope。
4. fastify 对无 Content-Type 的空 POST 返回 415（REST 客户端需始终带 `Content-Type: application/json`，web-ui 本来就带，curl 脚本注意）。

**未纳入本轮收尾（若后续恢复开发）**：① 通过目标栈领域操作清理当前重复木材/工作台分支；
② 为模型请求补可取消链路，消除重启时 `host.stop.grace-timeout`；③ 在可用 WebGL 的真实浏览器
补一次 Three.js 硬件渲染验收；④ 仅在自然安全场景复验专用上浮；⑤ M2+ 按 docs/17 推进。

## 〇、夜间自主推进日志（2026-07-26 深夜 → 27 凌晨，用户授权全自主）

| 时间 | 步骤 | 结果 |
|---|---|---|
| 23:5x | **控制台增强 + 玩家统计全链路**（3 子智能体并行）：断开/重连世界、暂停/恢复 AI 四个控制端点贯穿 协议→AI进程→控制面→网页；统计（死亡/成就/在线时长/移动距离/决策/技能成败/物品 top50）持久化跨重启续算 + WS 实时推送 + 网页统计面板；成就从服务器广播中英双语解析；顺带修复 cognition stop 后不可重启缺陷 | ✅ 全仓 660 测试全绿，commit `ef4dd56` |
| 00:0x | **成本实测校准**（docs/8.7.2 要求，数据源=今晚 19 分钟真机运行的 costs 计量表）：主决策 DeepSeek 84 次调用（含工具循环步）/输入 32.6 万 token 其中 **68% 命中提示缓存**/输出 4.6 万；判定层仅 7 次小模型调用（Tier0/1 规则挡掉绝大多数）。折算 ≈120 万 token/时；较文档假设（30 次决策/时）实际唤醒频率更高（夜战威胁风暴 + 每决策多轮工具调用），digest 合并窗口有效但生存高压期决策密度大——后续可调 `minDecisionIntervalMs`/快照预算控频。用户端点免费，预算硬顶无忧 | ✅ 数据入档本表 |
| 00:1x | **判定层规则补充**：`perception.advancement.made` 进 Tier1 确定性规则（BUFFER low 0.4），成就不再触发小模型判定 | ✅ cognition 62 测试全绿 |
| 00:1x | **易用性**：新增根 `README.md`（项目门面+快速开始）与 **`start-voxmind.bat` 双击启动脚本**（自动开浏览器/缺 .env 提示/关窗即停） | ✅ |
| 00:2x | **历史 three.js 3D 视觉**：曾实现体素悬浮岛、星野横幅和装饰性粒子；该视觉在 2026-07-28 已由真实局部态势替换，不再作为当前功能说明 | ✅ 历史 commit `7db6e2c` |
| 00:3x | **新版本上线实测**：重启整套系统——`/ready` 立即翻绿（握手修复生效）✅；统计管线上报 ✅；**检查点恢复实证：重启后 AI 记得"还差 7 个云杉原木"精确续上** ✅；3D 资源正常服务 ✅ | ✅ |
| 00:4x | **发现用户 MC 服务器已停**（25565 拒绝连接，应为用户睡前关闭）：VoxBot 按设计重试后保持存活等指令未崩溃。鉴于无世界可玩且电脑将自动关机 → 执行优雅收尾：stop VoxBot（status=stopped，检查点在库）→ 停控制面。全链干净落地 | ✅ |

### 给明早的你（用户）：怎么继续

1. 先启动 Aternos Minecraft 服务器；真实地址已保存在本机 `config/local.json`，无需写入仓库。
2. **双击仓库根的 `start-voxmind.bat`**——控制面自动启动并打开管理网页。
3. 网页上点 VoxBot 的「启动」——它会带着记忆回到世界（当前已完成木斧与木剑，正在推进木镐、庇护所与后续工具链）。
4. 新功能都在详情页：**真实局部态势**、**统计面板**（死亡/成就/时长/距离/物品）、**暂停 AI / 断开世界**等控制按钮。

### 观察备忘（非阻塞小项）
- orchestrator 收 host 握手时日志 `orchestrator.host-handshake ok:false`（握手 payload 解析分支的小瑕疵，/ready 功能正常翻绿）——下次会话顺手查一下 parse 分支。
- 服务器停机期间 AI 决策空转的问题已修复：连接失败时认知保持未启动，连接恢复后再启动并触发恢复决策。
- `StateSummary.worldView.self.yaw` 已提供真实朝向；缺失时局部态势不显示方向箭头，不再推导或伪造朝向。
- 当前模型请求不可取消，停止/重启若恰逢长决策，runtime-host 仍可能在 5 秒后强制结束子进程并记录 `host.stop.grace-timeout`；检查点与玩家数据库仍会保留。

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
| skills | 技能引擎（单主技能/reflex 抢占/超时/去重）+ 14 个 M1 技能真配方接地 | 57 |
| cognition | Gatekeeper 三级判定/主决策工具循环/目标栈/17 只读工具最小权限/决策追踪 | 62 |

### 应用层（apps/）
| 应用 | 职责 | 测试 |
|---|---|---|
| player-runtime | 单玩家进程组装（9.9 启动序列/IPC 模型代理/检查点**重启恢复已实证**/优雅关闭） | 21 |
| runtime-host | 子进程监督（租约/心跳假死/退避重启/风暴隔离/消息中继），真实 fork+tsx 实测 | 21 |
| control-plane | REST /api/v1 + WS 频道（seq 补投）+ 遥测落库 + 集中模型网关（密钥只在此） | 31+13 |
| web-ui | React 管理界面（玩家数据表/创建/启停/详情/真实局部态势/追踪折叠/指令聊天/中英切换/三主题） | 类型、边界测试与 build 门禁 |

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
4. **当前模型路由事实**：示例使用 `https://im33.xyz/v1` 的 OpenAI Chat Completions 兼容端点；主 Agent 与子 Agent均为 `gemini-3.5-flash`。已完成文本、工具调用、工具结果多轮与结构化输出真服验证；工具循环必须保留步数上限与强制最终输出兜底。
5. **已知边界**（诚实清单）：F-04 的 attack/useItem 与跨水域/挖掘搭路地形族需真机剧本补测（探针 notCovered 已标注）；Gemini/Responses/Anthropic 适配器 `[CANARY-VERIFY]` 待对应真实端点；流式/Prompt 缓存/向量/PostgreSQL/Docker/一键包按路线图后置。

## 四、工程入口（新会话必读顺序）

1. `ENGINEERING.md` —— 工具链绝对路径调用（Node 24 在 D:\MainProgram\NodeJS，pnpm 在 .tools/）、严格 TS 陷阱、架构铁律。
2. `docs/README.md` 决策速查表 —— 产品硬约束。
3. 本文件第三节 —— 从哪继续。
4. 验证命令：`pnpm typecheck && pnpm test`（另加探针套件 `vitest run --config scripts/test-mc-client/vitest.config.ts`）。
