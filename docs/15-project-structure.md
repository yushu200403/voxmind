# 15 · 项目目录结构与模块边界

> 你要求「高度模块化、工程化，模块间通信规范化」。本章给出 monorepo 目录结构、各包边界与依赖方向、模块通信规范，以及命名/组织约定。

对应架构层：落实 `02-architecture.md` 的分层与依赖方向到物理代码组织。

---

## 15.1 组织策略

- **Monorepo + 包工作区 `[必须]`**：固定使用 `pnpm` workspaces + TypeScript project references。Turbo 只有在实测构建瓶颈后才引入。
- **私有包边界**：包可独立构建/测试，但首期全部 `private: true`、统一版本、统一发布，不为“看起来模块化”承担独立发版成本。
- **apps 组装、packages 复用**：`apps/*` 是可运行进程（组装包），`packages/*` 是被复用的库。
- **契约集中**：跨模块类型/事件/协议放 `core`/`protocol`，人人可依赖、它们不反依赖业务。
- **门禁分期**：CI 门禁不一次性全量启用，按里程碑分档渐进生效（工程门禁分期见 16.8）。

---

## 15.2 顶层目录

```
voxmind/
├─ README.md                    # 部署优先的项目入口与当前能力边界
├─ CHANGELOG.md                 # 根级版本变更记录
├─ LICENSE                      # MIT 许可证
├─ .env.example                # 可提交的环境变量模板，不含真实凭据
├─ package.json                 # 根：workspaces、scripts、engines(锁 Node LTS)
├─ pnpm-workspace.yaml
├─ turbo.json                   # 可选；仅在实测需要构建缓存时加入
├─ tsconfig.base.json           # 严格 TS 基线(16)
├─ .eslintrc / .prettierrc      # 规范(16)
├─ dependency-cruiser.config.js # 依赖方向强制(16)
├─ .github/workflows/           # CI：build/test/contract/e2e/i18n/dep-check(16)
│
├─ apps/                        # 可运行进程（组装层）
│  ├─ control-plane/            # Orchestrator + REST/WS API + 集中 Model Gateway
│  ├─ web-ui/                   # 前端 SPA（React + Vite + TS + i18next；hash 路由，无 router 库）
│  ├─ player-runtime/           # 单个 AI 玩家进程入口（组装 L0..L7）
│  └─ runtime-host/             # 监督并 fork 多个 player-runtime 子进程
│
├─ packages/                    # 可复用模块（@voxmind/*）
│  ├─ core/                     # 横切：类型/事件目录/Result/错误模型/DI/Clock/Rng/utils
│  ├─ protocol/                 # 横切：控制面↔Runtime↔UI 的 Envelope/消息 schema + 版本协商
│  ├─ config/                   # L0：分层配置加载 + zod schema + 热更
│  ├─ telemetry/                # L0：logger/metrics/tracer(correlationId)
│  ├─ persistence/              # L0：SQLite/vector/FTS 实现 + 仓储 + 迁移 + InMemory
│  ├─ reliability/              # L0：watchdog/健康/恢复阶梯/检查点
│  ├─ i18n/                     # L0：II18n 运行时
│  ├─ game-data/                # minecraft-data 唯一入口：版本化物品/方块/配方事实
│  ├─ mc-adapter/               # L1：Mineflayer 防腐层(唯一 import mineflayer) + 版本矩阵 + FakeAdapter
│  ├─ perception/               # L4：世界模型/黑板 + 快照投影 + 语义事件聚合
│  ├─ skills/                   # L2/L6：技能库 + 执行引擎 + 注册表
│  ├─ memory/                   # L5：短期上下文装配 + mem0 式长期记忆
│  ├─ knowledge/                # L5：KB 加载 + 检索工具 + 科技树 + 接地闸
│  │  └─ corpus/                # 当前 28 篇包内自研策展 Markdown；Runtime 构建内存 BM25
│  ├─ model-gateway/           # 四协议适配、路由、限流、熔断、计量与假 Provider
│  └─ cognition/                # L7/L6：Gatekeeper/主决策/子Agent/编排器/Agent&Tool 注册表
│
├─ prompts/                     # 版本化提示词模板(16)，按角色/语言(14)
├─ locales/                     # i18n 资源(14)：ui/ system/ kb/
├─ scripts/                     # 纯 Node 工具脚本
│  ├─ test-mc-client/           # 只连接 TEST_MC_HOST，不启动或管理服务器
│  └─ record-replay/            # 录制/回放世界状态流(04/10 测试)
├─ test/
│  ├─ contract/                 # Adapter 契约测试(10.6.1)
│  ├─ e2e/                      # 端到端冒烟(真实 MC, 10.6.2)
│  ├─ chaos/                    # 故障注入/长稳(09.10)
│  └─ fixtures/                 # 录制流/黄金集(07.11)/评测资产(种子/服务器配置/任务清单/判据脚本, 18.3.1)
├─ deploy/
│  ├─ docker/                   # Dockerfile(多阶段) + compose + healthcheck
│  └─ oneclick/                 # 一键包打包脚本/启动器(13.2)
└─ docs/                        # 本文档集(00..18)
```

> 注：上图同时包含当前目录和后续目标目录；`deploy/`、部分测试资产与发行目录在对应里程碑
> 通过验收前可以不存在。当前事实以仓库实际文件树为准，不要求为匹配设计图创建空壳。

---

## 15.3 单包内部结构（约定）

每个 `packages/*` 遵循一致骨架，降低认知负担：
```
packages/<name>/
├─ package.json          # name:@voxmind/<name>, 精确依赖(10.4), exports
├─ tsconfig.json         # extends 根基线
├─ src/
│  ├─ index.ts           # 唯一公共出口(barrel)：只导出对外契约与工厂
│  ├─ contracts.ts       # 对外接口/类型(该包的“契约”)
│  ├─ <feature>/...      # 内部实现(不对外导出)
│  └─ internal/...       # 明确私有
├─ test/                 # 单测(与源同包)
└─ README.md             # 该包职责 + @doc 回链到 docs/NN(见16)
```
- **封装 `[必须]`**：外部只能 import 包的 `index.ts` 暴露的契约；内部实现不外泄（`exports` 字段 + lint 限制深链导入）。
- **契约先行**：`contracts.ts` 是该包与外界的唯一约定；改契约=改版本+评审。

---

## 15.4 依赖方向（强制）`[必须]`

```
apps/*  ──▶  cognition ──▶ skills/memory/knowledge/model-gateway/perception
                              │            │
                              ▼            ▼
                        mc-adapter    persistence/telemetry/config/i18n/reliability
                              │
                              ▼
                       (mineflayer 等第三方，仅此处)

横切(core/protocol) ← 任何包可依赖；横切不依赖业务包
```

规则：
1. **自上而下**：高层依赖低层的**接口**（依赖倒置），禁止低层依赖高层。
2. **无环**：包间依赖图必须无环。
3. **第三方隔离**：`mineflayer` 与行为插件只允许出现在 `mc-adapter`；`minecraft-data` 只允许出现在 `game-data`；四类模型 HTTP/SDK 只允许出现在 `model-gateway`；数据库驱动只允许出现在 `persistence`。
4. **强制手段**：`dependency-cruiser`（或 eslint-plugin-boundaries）在 CI 校验以上规则，违规即失败（16）。

---

## 15.5 模块通信规范 `[必须]`

统一三种通信方式，各有其规范：

### 15.5.1 进程内 · 同步接口调用
- 通过**契约接口**（`contracts.ts`）+ **依赖注入**（`core` 的轻量 DI/工厂）获取依赖，不 `new` 具体实现、不用全局单例乱引。
- 返回 `Result<T, DomainError>`（16）；错误分类可重试；边界处理（09）。
- **无副作用泄漏**：只读接口（感知/知识/记忆 recall）保证无副作用（04/06/07）。

### 15.5.2 进程内 · 异步事件（Event Bus, 02.7）
- 事件类型集中在 `core` 的**事件目录**；信封统一（`Event<T>`，02.7）。
- 生产者只发事件，不关心消费者；消费者幂等；高频事件先聚合（04）。
- 关键事件落 `event_log`（12）可回放（09/测试）。

### 15.5.3 跨进程 · 消息协议（protocol 包, 11.5）
- 统一 `Envelope<T>` + `kind` 专属 schema；收发双端 **zod 校验**；**版本协商**。
- 当前传输仅为父子进程 IPC（本机）与 control-plane↔runtime-host WebSocket（分布式）；不引入 MQ/Redis，MQ 属未来选项需另行评审（02.9）。`correlationId` 贯穿链路（16）。
- 变更协议 = 升 `protocol` 版本 + 兼容策略（向后兼容优先）。

> **一句话规范**：**同层/下层能力用接口，跨模块解耦用事件，跨进程用带 schema 的协议**。三者都以 `core`/`protocol` 的集中定义为准，禁止各处私造消息格式。

---

## 15.6 命名与组织约定

| 项 | 约定 |
|----|------|
| 包名 | `@voxmind/<kebab>`（`mc-adapter`/`model-layer`…） |
| 事件 type | 命名空间点分：`perception.mob.hostileNear`、`skill.completed`、`control.command` |
| 工具 name | 域.动作：`perception.query`、`kb.search`、`memory.recall`、`skills.describe`；世界技能与委派只在最终 `nextAction` 中声明 |
| 接口 | `I` 前缀（`IWorldSource`、`ISkill`）；实现类无前缀 |
| 契约文件 | `contracts.ts`；出口 `index.ts`（barrel） |
| 配置键 | 点分命名空间（`model.routes`、`gatekeeper.bufferMaxSec`） |
| 文档回链 | 包/模块头注释 `@doc docs/NN-xxx.md#锚点`（16） |
| 提示词 | `prompts/<agent>[.<locale>].md` + 版本头（14/16） |

---

## 15.7 可扩展点（不改核心即可扩展）`[必须]`

模块化的价值在于「加东西不动核心」。明确的扩展点：

| 想加什么 | 怎么加 | 无需改 |
|----------|--------|--------|
| 新技能 | 实现 `ISkill` + `skillRegistry.register`（05.9） | 认知/引擎核心 |
| 新 Agent | `AgentRegistry.register(AgentDef)`（03.9） | 编排核心 |
| 新工具 | 注册工具 + 授权给某 Agent（03/05） | 其他 Agent |
| 新模型协议/端点 | 实现 `IModelProvider` 协议适配器 + 能力契约 + 路由配置（08.2） | 上层 |
| 新包内策展主题 | 在 `packages/knowledge/corpus` 增加中英 Markdown、完整 frontmatter 与黄金集测试（07.4/07.11） | 检索/接地核心 |
| 新语言 | 加 `locales/*/<lang>`（14） | 代码 |
| 新存储后端 | 实现仓储接口（12.2） | 业务 |
| 新客户端后端（替代 Mineflayer） | 另实现 `IWorldSource/IActuator`（10.9） | 业务 |

外部知识来源当前不是即插即用扩展点：仓库尚无导入器或 `build-kb` 管道，未来实现时必须先满足 07.7/07.8 的隔离、许可与验收要求。

---

## 15.8 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 分层/依赖倒置 | 架构 | 02 |
| 契约/事件/协议定义 | core/protocol | 02/11 |
| 依赖方向强制/CI | 工程规范 | 16 |
| 各模块具体职责 | 03–14 各章 | — |
