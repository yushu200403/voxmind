# VoxMind（灵匠）

<p align="center">
  <strong>面向 Minecraft Java 版 1.21.1 的自主 AI 玩家系统</strong><br />
  从感知、决策到技能执行，在游戏世界中持续行动并保留可恢复记忆。
</p>

<p align="center">
  <a href="#部署与运行"><img src="https://img.shields.io/badge/Release-v0.1.19%20预发布-4C8BF5" alt="v0.1.19 源码预发布" /></a>
  <img src="https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 24" />
  <img src="https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white" alt="pnpm 11" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.9" />
  <img src="https://img.shields.io/badge/Minecraft_Java-1.21.1-62B47A" alt="Minecraft Java 1.21.1" />
  <img src="https://img.shields.io/badge/自动化测试-924%20通过-2EA44F" alt="924 项自动化测试通过" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="MIT 许可证" /></a>
</p>

> **v0.1.19 是 M1 源码预发布版。** 当前可创建并管理 AI 玩家，且已有真实 1.21.1 服务器上的持续闭环验证；它不是稳定生产版，也不包含便携整合包或 72 小时无人值守验收结论。

## 部署与运行

### 运行前准备

- 一台已启动的 **Minecraft Java 1.21.1** 服务器；项目只连接该服务器，不下载、启动或管理服务器本身。
- 已加入 PATH 的 Node.js 24 与 pnpm 11。
- OpenAI API 密钥；公开示例使用官方 OpenAI Chat Completions 端点。
- 一个仅供部署者使用的 Web 管理员密码（12–256 位）。
- Windows 本地源码运行环境；本版本没有 Docker、便携整合包或已验收的远程部署方案。

### 首次配置

1. 在仓库根目录安装锁定版本的依赖：

   ```powershell
   pnpm install --frozen-lockfile
   ```

2. 复制 [`config/global.example.json`](./config/global.example.json) 为 `config/local.json`，按实际情况修改 Minecraft 地址、模型端点、路由和预算。公开示例使用官方 OpenAI Chat Completions 端点，所有路由默认使用 `gpt-4.1-mini`。
3. 复制 [`.env.example`](./.env.example) 为 `.env`，设置 Web 管理员密码，并写入配置中
   `apiKeyEnv` 对应的模型密钥。例如：

   ```dotenv
   VOXMIND_WEB_PASSWORD=替换为你自己的至少12位强密码
   OPENAI_API_KEY=你的 OpenAI API 密钥
   ```

4. 启动 Minecraft 服务器。默认连接地址为 `127.0.0.1:25565`，示例配置默认使用 `offline` 登录。

> `.env` 与 `config/local.json` 已被 Git 忽略，请勿提交真实密码或密钥。缺少
> `VOXMIND_WEB_PASSWORD`、密码短于 12 位或包含首尾空白时，控制面会在启动 Runtime Host
> 前安全退出。

管理员会话默认固定有效 12 小时，只保存在控制面内存中；控制面重启后需要重新登录，`.env`
中的密码不会丢失。游客可以进入网页并读取状态、态势、追踪与 Token 用量，但所有创建、控制、
指令、聊天和配置写入都会被后端拒绝。公网访问必须放在 HTTPS 反向代理后；只有代理来源可信且
控制面不接受绕过代理的连接时，才设置 `VOXMIND_WEB_TRUST_PROXY=true`。

默认危险参数偏保守：32 格开始观测敌对生物，20 格进入危险态势，12 格进入紧急态势；3 只敌对生物进入危险，
6 只进入紧急。可在 `.env` 中使用
`VOXMIND_HOSTILE_*` 与 `VOXMIND_TRIGGER_*` 调整，完整变量见 [`.env.example`](./.env.example)；
单个敌对生物进入 12 格紧急线时会同步读取缓存反射策略：装备、生命、敌种与数量满足安全线时执行有界近战反击，否则本地逃离；该热路径不等待 LLM。距离阈值修改后需重启对应玩家
Runtime；数量阈值会在下一次威胁事件时重新参与分级，调度 tick、态势时间窗和额度支持配置热更。

水中氧气低于默认 `180/300` 时通常执行不经过寻路器的 `survive.surface` 上浮反射；若低频策略已确认水肺效果余量充足且氧气高于硬紧急线，则允许继续水下活动，效果临近结束或数据异常时仍上浮。
可用 `VOXMIND_DROWNING_AIR_THRESHOLD` 在 `1–299` 范围内调整，修改后需重启对应玩家 Runtime。

Agent 默认不能发送服务器命令，避免 `/tp`、`/kill`、`/setblock` 等命令破坏普通生存逻辑；只有明确接受风险时才设置
`VOXMIND_ALLOW_SERVER_COMMANDS=true`。连续上下文超过 50 条后会压缩旧段，默认完整保留最近 32 条，可用
`VOXMIND_MEMORY_RECENT_HISTORY_LIMIT` 在 25–50 之间调整。

模型调用默认设有每玩家每小时 `2400000` Token 硬顶；主 Agent 单轮最多 4 次模型往返、
其中最多 3 次工具轮，整轮默认 40 秒。达到额度或时限时只暂停模型路线，本地保命反射仍会执行。
小时额度由控制面进程内窗口执行，控制面整体重启会重置护栏窗口；成本记录仍会持久化。
这些参数可通过 `.env.example` 中的 `VOXMIND_MODEL_*`、`VOXMIND_AGENT_*` 和
`VOXMIND_RESEARCH_*` 调整。兼容端点可用 `capabilities.jsonMode` 与
`capabilities.forcedToolChoice` 声明结构化输出和强制工具选择能力；两者均为 `false` 时，网关会
只提供一个 `emit` 工具并使用 `auto`，同时允许正文 JSON 兜底。只有显式声明
`capabilities.reasoningEffort: true` 后，才会把路由的 `params.thinkingLevel` 映射为 Chat
Completions 的 `reasoning_effort`。

### Windows 一键启动

先将 [`start-voxmind.example.bat`](./start-voxmind.example.bat) 复制为 `start-voxmind.bat`，再双击该本机文件。脚本会校验 Node.js 与 pnpm；缺少 `.env` 时会从公开模板创建并退出，填写密码和密钥后需重新运行；缺少本地配置时会自动创建。配置齐全后，脚本会按锁文件安装依赖、构建 Web UI、启动控制面并打开：<http://127.0.0.1:7860>

浏览器打开后可输入管理员密码，或选择游客只读模式。管理员随后可完成：
**创建玩家 → 启动 → 观察状态与决策追踪**。

停止时请在启动窗口按 `Ctrl+C`，并等待控制面完成优雅退出。已经提交到持久化层的检查点、记忆和统计保存在 `data/`；尚在执行中的世界动作不承诺无损恢复。不要直接关闭窗口来替代正常退出。

### 命令行启动

在仓库根目录执行：

```powershell
pnpm install --frozen-lockfile
pnpm start
```

`pnpm start` 会先执行 `pnpm run build:web`，再启动控制面。启动成功后访问 <http://127.0.0.1:7860>；停止时按 `Ctrl+C` 并等待退出。

### 常见启动问题

| 现象 | 优先检查 |
|---|---|
| 启动脚本创建 `.env` 后退出 | 编辑根目录 `.env`，填入 Web 管理员密码和模型密钥，再重新运行脚本 |
| 控制面提示缺少或拒绝 Web 密码 | 设置 12–256 位且无首尾空白的 `VOXMIND_WEB_PASSWORD` |
| 控制面无法启动 | 确认 `node --version` 为 24.x、依赖按锁文件安装，并查看安全配置错误 |
| AI 无法进入世界 | 检查 Minecraft 服务器是否已启动、地址端口、版本与登录模式是否匹配 |
| 模型调用失败 | 检查 `.env` 是否为无 BOM UTF-8，环境变量名与 `apiKeyEnv` 是否一致 |
| 网页无法访问 | 检查 `7860` 端口占用，以及控制面控制台的错误日志 |

## 你可以做什么

- 管理员可通过 Web UI 创建、启停、暂停、恢复、断开或重连独立 AI 玩家；游客保持只读。
- 使用以黑白灰线框为主、适中状态色与实体色为辅的紧凑表格式界面管理玩家，并在亮色、
  暗色、跟随系统三种主题间切换。
- 实时查看生命、饥饿、坐标、维度、当前目标、当前技能和连接状态。
- 主 Agent 的生存、战斗与导航快照包含有界脚边空间摘要；目标交互失败时可按需区分目标消失、超距和视线遮挡，再自主选择接近、换角度或换目标。
- 在玩家列表里按名称或 ID 搜索、按状态筛选、按任意列排序；崩溃与隔离的玩家带状态色标。
- 在玩家详情查看真实局部态势：坐标与朝向、本页会话轨迹、48 格内最多 32 个附近实体、环境、昼夜阶段和天气。
- 把详情页四个面板中任意一个放大铺满工作区；决策追踪可暂停自动更新以便翻看历史。
- 通过地址栏直达某个玩家的详情页（`#/players/<id>`），刷新与浏览器前进后退都可用。
- 查看决策摘要与可展开的执行追踪；下发自然语言指令和游戏内聊天。
- 查看死亡、成就、在线时长、移动距离、物品等累计统计。
- 服务器掉线或重启时自动等待并重连；掉线期间暂停 AI 决策，不消耗模型预算。
- 在进程重启后恢复目标、检查点和长期记忆。

## 当前能力与边界

| 已验证 | 尚在推进 |
|---|---|
| Minecraft Java 1.21.1 连接、基础动作、寻路与进程监督 | 72 小时长稳与无人值守验收 |
| 感知 → 模型决策 → 知识接地 → 技能执行的真机闭环 | 从木石阶段稳定发展到铁器阶段 |
| 多个独立 AI 的控制面、管理员登录、游客只读与实时 Web 管理 | 下界、末地与末影龙通关能力 |
| 检查点、重启恢复、结构化日志、成本记录 | Docker、远程部署、面向用户的备份恢复流程和正式发行包 |

普通态势、周期检查和恢复建议不会取消正在执行的主技能；新动作会等当前技能进入终态后再提交。
只有玩家显式指令或本地保命反射可以抢占。决策在落地前统一预检技能、参数、接地、安全策略和目标树；
任一项非法时，目标变更与动作均不落地。

局部态势只展示控制面实际收到的有界观测。参考网格和距离环不是地形；轨迹只属于当前页面会话。断线后界面会把已收到的快照标为“最后观测”，连接仍在但 15 秒没有更新时标为“观测已过期”。本次发布候选已通过 `pnpm run release:check`：类型检查、924 项自动化测试（另有 1 项条件跳过）、ESLint、依赖边界、公开树扫描和 Web 生产构建均成功；当前 1.21.1 Vanilla 世界也完成了连接、动作、合成、寻路、版本数据和强杀重启探针回归。Edge 自动化已覆盖桌面/移动布局、三主题、自定义确认框与 WebGL 降级；当前无头环境没有可用 WebGL，真实 Three.js 画布仍待可用硬件渲染环境补测。

完整里程碑与验收条件见 [`docs/17-roadmap.md`](./docs/17-roadmap.md) 与 [`docs/18-requirements-acceptance.md`](./docs/18-requirements-acceptance.md)。

## 工作方式概览

```text
Minecraft 服务器
      │
      ▼
玩家运行时：感知 → 分层判定 → 模型决策 → 技能执行 → 记忆/检查点
      │ IPC
      ▼
运行时宿主：心跳监督、崩溃重启、重启风暴隔离
      │ IPC / REST / WebSocket
      ▼
控制面：模型网关、数据存储、实时事件、Web 管理界面
```

系统按玩家隔离子进程。模型密钥只由控制面持有；玩家运行时通过 IPC 请求模型能力，不直接接触密钥。

## 模型路由建议

公开示例配置使用官方 OpenAI Chat Completions 端点和 `gpt-4.1-mini`。请在部署前针对自己的账户、区域和模型可用性完成模型金丝雀验证：

| 路由角色 | 示例模型 | 使用建议 |
|---|---|---|---|
| 主 Agent、研究、门卫、记忆提炼、反思、对话 | `gpt-4.1-mini` | 保留工具步数上限、结构校验与无工具最终输出兜底 |

一轮主决策可能发生多次模型往返；决策追踪会同时记录本轮模型调用次数、累计请求字符数和供应商 Token 用量，便于区分“当前快照大小”与“持续历史及工具循环重发成本”。危险事件必须依赖本地反射和分层触发治理，不能等待 LLM。

## 项目结构

```text
apps/
  control-plane/   控制面：REST、WebSocket、模型网关与数据聚合
  runtime-host/    玩家子进程监督与恢复
  player-runtime/  单玩家运行时装配
  web-ui/          React 管理界面
packages/
  cognition/       分层判定、目标栈与决策循环
  perception/      符号化感知与世界模型
  skills/          游戏技能及执行引擎
  memory/          工作记忆与长期记忆
  knowledge/       事实、科技树与知识检索
  persistence/     SQLite、FTS、迁移与仓储
  ...              配置、协议、可靠性、遥测等基础包
```

## 开发与质量检查

项目使用 pnpm workspace、TypeScript 严格模式、ESLint、Vitest 与 dependency-cruiser。

```powershell
pnpm run release:check  # 完整源码发布门禁
pnpm typecheck       # 后端与包的类型检查
pnpm typecheck:web   # Web UI 类型检查
pnpm test            # 自动化测试
pnpm lint            # 代码规范检查
pnpm depcruise       # 依赖方向检查
pnpm --dir apps/web-ui build  # 构建 Web UI
```

如需运行 Minecraft 真机探针，请先准备测试服务器：

```powershell
$env:TEST_MC_HOST = "127.0.0.1"
node node_modules/tsx/dist/cli.mjs scripts/test-mc-client/src/main.ts --probe all
```

## 文档

| 文档 | 适合谁阅读 | 内容 |
|---|---|---|
| [`INIT.md`](./INIT.md) | 使用者、接手开发者 | 当前进度、运行手册和已知边界 |
| [`CHANGELOG.md`](./CHANGELOG.md) | 使用者、开发者 | 版本变更、修复和验证记录 |
| [`docs/README.md`](./docs/README.md) | 架构与产品人员 | 全部设计文档导航和关键决策 |
| [`ENGINEERING.md`](./ENGINEERING.md) | 开发者 | 工具链、代码规范和架构约束 |
| [`docs/17-roadmap.md`](./docs/17-roadmap.md) | 计划与验收人员 | 里程碑、风险和后续路线 |
| [`docs/18-requirements-acceptance.md`](./docs/18-requirements-acceptance.md) | 测试与发布人员 | 需求追踪与验收标准 |

## 技术栈

- Node.js 24、TypeScript、pnpm workspace
- Mineflayer 与 Minecraft 数据适配层
- React、Vite、Three.js
- Fastify、WebSocket、Zod
- SQLite（含 FTS5）、结构化 JSON 日志
- Vitest、ESLint、dependency-cruiser

## 许可证

项目源码与一般文档采用 [MIT License](./LICENSE)。`packages/knowledge/corpus/` 中的策展知识语料采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)；再分发或改编该目录内容时须保留署名与许可说明。完整边界见 [`NOTICE.md`](./NOTICE.md)。第三方依赖仍分别遵循各自许可证。
