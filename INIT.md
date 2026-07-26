# INIT.md · VoxMind 开发进度快照

> 更新时间：2026-07-26 22:10（本文件随开发推进滚动更新）
> 文档基线：`docs/` v0.3 审计定稿；工程约定见 `ENGINEERING.md`；工具链偏差见 `docs/adr/0001-source-run-toolchain.md`

## 一、总体状态

**全部 15 个包 + 4 个应用 + M0 探针脚本已实现完毕并提交**（最新 commit `fbedec9`）。
**全仓质量基线（2026-07-26 22:08 实测）**：TypeScript 严格类型检查通过；**616 个自动化测试全绿**（599 主套件 + 17 探针套件）；eslint / dependency-cruiser 零违规。

**剩余工作**（重要性排序）：
1. **收尾回归**（半小时级）：把 scripts/*/test 并入根测试配置、修根 lint 脚本对不存在目录的引用、可选加一个"控制面→host→玩家进程"三进程离线 IPC 冒烟测试。
2. **真机 M0 测试**：需要用户开 Minecraft 1.21.1 服务器（见下"真机测试操作指引"）。
3. M2+ 里程碑按 docs/17 路线图推进。

## 二、已完成清单（全部有测试钉死）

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

### M0 探针（scripts/test-mc-client，17 测试）
`node node_modules/tsx/dist/cli.mjs scripts/test-mc-client/src/main.ts --probe all`
- **离线已实测 PASS**：F-08 版本数据（minecraft-data 1.21.1 加载+20 项核心真值）、F-10 进程监督（真实 fork→SIGKILL 强杀→退避重启 1041ms）。
- **待真机**：F-01 连接循环 / F-03 聊天命令 / F-04 基础动作 / F-05 背包容器 / F-06 寻路+事件循环延迟 / F-07 插件（未装的诚实 SKIP）；F-02 微软登录（TEST_MS_AUTH=1 才跑）；F-09 模型协议真调用（VOXMIND_E2E_LLM=1 才跑）。
- 输出：终端表格 + `scripts/test-mc-client/last-run.json` + support-matrix 更新建议。

### 本轮修掉的真 bug（多智能体交叉发现）
1. mc-adapter：pathfinder CJS 命名导入在真实 Node ESM 下 SyntaxError（探针发现，已修+实测）。
2. web-ui WS 断线补投从未生效（消息形状与服务端不符，对齐修复+契约测试）。
3. web-ui 删除玩家的数据清理参数被服务端静默忽略（confirm→purge，弹窗文案同步改）。
4. memory 召回时 touch 写失败会吞掉整次召回结果（修复：副作用降级不砸主流程）。

## 三、剩余工作细节（给下一个会话）

1. **收尾回归**：
   - 根 `vitest.config.ts` include 加 `"scripts/*/test/**/*.test.ts"`；根 `tsconfig.json` include 加 `"scripts/*/test/**/*.ts"`（探针测试目前用自带 config 跑）。
   - 根 `package.json` 的 lint 脚本引用了不存在的根 `test/` 目录会报错——去掉该路径或建目录。
   - 可选：三进程离线 IPC 冒烟（control-plane 真 fork host→player，无 MC 服务器时玩家进程保持存活等指令，验证握手/心跳/WS 链路）。
2. **真机 M0 测试操作指引**（届时告诉用户）：
   - 用户开服务器：Minecraft Java 1.21.1，`server.properties` 设 `online-mode=false`，本机 25565 端口。
   - 跑探针：设 `TEST_MC_HOST=127.0.0.1` 后 `--probe all --full`；建议给测试账户预置 4 块木板+附近一个箱子（F-05 全子项可测）；`TEST_MC_OP=1` 可测命令反馈。
   - 模型金丝雀：`VOXMIND_E2E_LLM=1`（读 config/local.json + .env，已配 im33.xyz）。
   - 全过后把结果写入 `packages/mc-adapter/support-matrix.json` 的 verified。
   - 整套系统试运行：`node --env-file=.env --import tsx apps/control-plane/src/main.ts` → 浏览器 `http://127.0.0.1:7860` → 创建玩家 → 观察连服与决策。
3. **已知边界**（诚实清单）：Mineflayer 真实适配器行为标注 `[M0-VERIFY]` 待真机；Gemini/Responses/Anthropic 适配器标注 `[CANARY-VERIFY]` 待金丝雀；流式/Prompt 缓存/向量/PostgreSQL/Docker/一键包按路线图后置；DeepSeek-V4-Flash 是推理模型，Gatekeeper 1.5s 档若实测超时则换 llama3.1-8B（config/local.json 已按此配）。

## 四、工程入口（新会话必读顺序）

1. `ENGINEERING.md` —— 工具链绝对路径调用（Node 24 在 D:\MainProgram\NodeJS，pnpm 在 .tools/）、严格 TS 陷阱、架构铁律。
2. `docs/README.md` 决策速查表 —— 产品硬约束。
3. 本文件第三节 —— 从哪继续。
4. 验证命令：`pnpm typecheck && pnpm test`（另加探针套件 `vitest run --config scripts/test-mc-client/vitest.config.ts`）。
