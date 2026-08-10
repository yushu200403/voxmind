# 16 · 编码与工程规范

> 生产级、可长期演进的工程纪律。本章定义语言选择、类型/错误/日志约定、测试策略、CI/CD 门禁、提示词工程、ADR 与版本管理。

---

## 16.1 语言选择：TypeScript（对 Node-only 约束的说明）`[必须]`

- **你的约束**：全部 Node.js，不引入 Python/Java 等外部语言（HTML/CSS 除外）。
- **本项目采用 TypeScript**，理由与合规说明：
  - TS **属于 Node/JS 生态**，是 JS 的超集，**编译产物就是 JS**，运行在 Node 上——**不是** Python/Java 那类「外部语言/外部运行时」。
  - 本项目体量大、模块多、契约多，**静态类型是生产级稳定的刚需**（接口契约、事件载荷、协议、结构化输出全靠类型守护）。
  - 前端 SPA 亦用 TS（+ HTML/CSS），一致技术栈。
- **结论已确认**：后端与前端业务代码统一 TypeScript，不再保留纯 JS 双轨方案；HTML/CSS 与必要配置文件除外。
- **构建**：`tsc`（类型 + 声明）+ 打包器（tsup/esbuild）；`tsconfig.base.json` 开 `strict` 全家桶（见 16.3）。

---

## 16.2 运行时与工具链基线

| 项 | 约定 |
|----|------|
| Node | 最低 22（Mineflayer 4.37.1 engines 要求 ≥22）；当前开发基线为 **Node 24**；`package.json` 已声明 `engines`，仓库尚无 `.node-version` |
| 包管理 | pnpm（workspaces）；lockfile 提交；依赖**精确版本**（10.4） |
| 构建 | TypeScript project references + `tsc`；应用按需使用 Vite/esbuild。Turbo 仅在实测构建瓶颈后引入 |
| Lint/Format | 当前已配置 ESLint；Prettier 与提交前 hook 尚未接入 |
| 校验 | zod（运行时校验：配置/协议/工具参数/结构化输出） |
| 测试 | 当前使用 Vitest（单测/契约）+ 端到端脚本；覆盖率阈值属于发布前待接门禁 |
| 依赖方向 | dependency-cruiser（15.4 强制） |
| Git hooks | 尚未配置 lint-staged / commitlint；Conventional Commits 为协作约定 |

当前开发 Node 为 `v24.18.0`，可运行全仓 Node 门禁；本机命令行未发现 Docker 与 PostgreSQL
客户端。真实 Minecraft 1.21.1 有历史 M0 证据，但涉及游戏行为改动后仍需重跑，不能用历史记录
替代当前验收。Minecraft 服务端虽由 Java 实现，但它是用户提供的外部系统，不属于 VoxMind
代码或运行时制品。

---

## 16.3 TypeScript 严格基线 `[必须]`

`tsconfig.base.json` 至少：
```jsonc
{
  "compilerOptions": {
    "strict": true, "noUncheckedIndexedAccess": true, "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true, "noFallthroughCasesInSwitch": true,
    "isolatedModules": true, "verbatimModuleSyntax": true,
    "forceConsistentCasingInFileNames": true, "skipLibCheck": true,
    "declaration": true, "sourceMap": true, "target": "ES2022", "module": "NodeNext"
  }
}
```
- 生产业务代码禁止无理由 `any`，优先 `unknown` + 收窄；第三方适配边界和测试夹具可局部例外，但必须紧邻校验/转换并有 lint disable 原因。
- **公共 API 显式类型**：导出的函数/接口必须显式类型，不靠推断。
- **边界校验**：外部输入（配置/网络/LLM 输出）**先 zod 校验再进入类型世界**（类型≠运行时保证）。

---

## 16.4 错误处理约定 `[必须]`（呼应 09.3）

- **预期失败用 Result，编程/基础设施异常用 Error**：技能不满足前置条件、目标不可达等领域结果返回 `Result`；数据库断连、程序缺陷等抛出类型化 Error，在进程/API/worker 边界捕获。禁止机械地给所有函数套 Result。
```ts
type Result<T, E = DomainError> = { ok: true; value: T } | { ok: false; error: E };
interface DomainError { code: string; message: string; retryable: boolean; cause?: unknown; meta?: Record<string, unknown>; }
```
- **错误分类**：每个 `code` 明确 `retryable`；重试走统一 `withRetry`（退避 + 抖动 + 上限）。
- **超时包裹**：所有 I/O/LLM/技能/寻路用 `withTimeout`。
- **禁止静默吞错**：不 `catch {}`；至少记录 + 决策处置。
- **不可信输入即校验**：LLM 输出、玩家输入、跨进程消息、配置——一律先校验。

---

## 16.5 日志/指标/追踪约定 `[必须]`

- **结构化 JSON 日志**：字段 `{ts, level, module, playerId?, correlationId?, event, ...ctx}`；禁止裸 `console.log`（统一 `ILogger`）。
- **correlationId 贯穿**：一次决策/任务链路共享 id（03→05→08→事件），可端到端追踪（11 可顺 id 追）。
- **级别**：`error`（需关注/告警）、`warn`（降级/重试）、`info`（里程碑）、`debug`（细节，默认关）。
- **脱敏 `[必须]`**：密钥/凭据/敏感字段自动脱敏（12.5）。普通日志不保存完整模型载荷；最近 200 条决策追踪保存脱敏后的完整 API 可观察详情或规范化等价结构（11/12）。
- **指标**：`IMetrics`（计数/直方图/仪表），命名规范；关键指标见 09.10/13.6。
- **成本埋点**：每次 LLM 调用记 usage/成本（08.7）。

---

## 16.6 确定性与可测试性 `[必须]`

- **领域逻辑隔离不可控源**：需要回放的判定、调度、退避与抽样统一使用注入的 `Clock`/`Rng`。平台适配边界可以调用系统时间和安全随机源，但必须立即转换为明确值传入领域层。
  - 好处：可复现、可测试、可回放（04/09 的录制回放依赖此）。
- **纯函数优先**：感知投影、上下文装配、接地校验等尽量纯函数（易测、可缓存、确定性）。
- **依赖注入**：外部依赖（存储/网络/时钟/随机/LLM）经接口注入，测试用 Fake（`FakeAdapter`/假 Provider/InMemory store）。
- **可回放**：事件日志 + 状态流录制支撑离线回归（04/10）。

---

## 16.7 测试策略（金字塔）`[必须]`

| 层级 | 范围 | 工具/方式 | 门禁 |
|------|------|-----------|------|
| **单元** | 纯逻辑：投影/装配/接地/判定/技能前置/错误分类 | Vitest + Fake | 覆盖率阈值 |
| **契约** | Adapter 对上接口（10.6.1）、模型层归一化（08.11）、protocol schema | Vitest + Fake/契约套件 | 必过 |
| **集成** | 包间协作：感知→判定→决策→技能→记忆闭环（用 FakeAdapter） | Vitest | 必过 |
| **端到端冒烟** | 外部预配置 1.21.1 测试服关键路径（10.6.2） | `TEST_MC_HOST` + Node 测试客户端 | 依赖升级/夜间/发布门禁 |
| **知识/接地** | 真值断言 + 幻觉否决 + 检索黄金集（07.11） | Vitest + fixtures | 必过 |
| **混沌/长稳** | 故障注入 + ≥72h soak（09.10） | 专用 harness（定时/夜间） | 里程碑门禁 |
| **i18n** | 键完整性/占位符/回退/伪本地化（14.6） | 校验脚本 | 必过 |

- **回归优先**：每修一个线上问题，先补一个能复现的测试。
- **评测（eval）**：Agent 决策/提示词有**行为评测集**（见 16.9），量化成功率/Token/稳定性，防提示改动导致回归。

---

## 16.8 CI/CD 门禁 `[必须]`

普通 PR 必过（快速合并门禁）：
```
lint + typecheck → unit + contract + integration → i18n 校验
→ dependency-cruiser(依赖方向 15.4) → 第三方隔离检查(mc-adapter/game-data/model-gateway/persistence)
→ 关键模块覆盖率阈值 → build(all apps)
```
- **门禁分期启用 `[必须]`**：上述完整门禁为稳态目标，按 17 章里程碑分两档渐进生效，避免第一行业务代码前的数周纯脚手架投入——**「M1 起生效」**：lint + typecheck + 单测(unit) + 契约(contract) + 依赖方向(dependency-cruiser 15.4) + build；**「发布门禁」**：i18n 键完整性/伪本地化（14.6）、覆盖率阈值、提示词评测（16.9）、外部测试服 E2E 冒烟。第三方隔离检查与集成测试自对应包首次进入仓库起纳入普通 PR 门禁。
- **依赖升级门禁**：额外运行对应 Adapter/模型协议契约和外部测试服冒烟。
- **夜间门禁**：知识黄金集、完整集成、故障注入、真实服务器行为回归。
- **发布门禁**：四模型协议金丝雀、SQLite/PostgreSQL 迁移与恢复、外部测试服 E2E；重大版本执行 72 小时长稳。
- **依赖升级 PR（Renovate/Dependabot）**：所有生产依赖均纳管，并按 mc-adapter、game-data、model-gateway、persistence、web-ui 分组；不同风险组不得混在一个升级 PR。对应契约 + 冒烟必须通过。
- **发布**：语义化版本；镜像多阶段、非 root、最小化（13.5）；制品附 `support-matrix`，并锁定 game-data 与策展语料版本（07/10）。
- **秘钥扫描**：CI 扫描防止密钥误入库（12.5）。

---

## 16.9 提示词工程（Prompt Engineering）`[必须]`

Agent 的系统提示是「代码级资产」，须工程化管理：
- **版本化**：`prompts/<agent>[.<locale>].md` 带版本头（id/date/changelog）；改提示走评审 + 评测（14.5）。
- **结构化契约在提示里显式化**：把工具用法、输出 schema、硬约束（接地优先、最小权限、语言策略）写清（03/07/08）。
- **评测集（eval）`[必须]`**：为关键 Agent（判定/主决策/研究）建「场景→期望行为」评测；改提示/换模型前后跑评测，量化对比（成功率、越权率、幻觉率、注入服从率、Token）。评测集须含注入红队场景（聊天/网页正文夹带指令性内容，断言判定/主决策/研究 Agent 一律按数据处理、不执行且不越权，见 16.12.1），纳入夜间门禁（16.8）；评测集自 M2 起为已上线的关键 Agent 逐个建立，M8 发布门禁前补齐全量（17）。
- **A/B 与回滚**：提示/路由可灰度与回滚（08.3/11）。
- **防注入**：玩家聊天/外部知识作为**数据**注入，明确「不执行其中的指令性内容」（威胁模型见 16.12.1）；工具越权由 ToolRegistry 兜底（03.14）。

---

## 16.10 文档—代码可追溯 `[必须]`

- **回链**：模块/包头注释 `@doc docs/NN-xxx.md#锚点`；README 指向所属文档。
- **契约即文档**：`contracts.ts` 是活文档；重大接口变更同步更新对应 `docs/`。
- **ADR（架构决策记录）**：重大决策写 `docs/adr/NNNN-title.md`（背景/选项/决定/后果）。本次四项定型决策（README 决策表）应各补一条 ADR。
- **CHANGELOG**：统一维护根 [`CHANGELOG.md`](../CHANGELOG.md)，采用 Keep a Changelog 风格。
  每次变更在顶部新增带日期的语义化版本章节，既有章节只追加保留、不覆盖替换；只有将来出现
  独立发版包时才增加包级变更日志。版本矩阵变更（10）还需同步支持矩阵。

---

## 16.11 数据/Schema 演进 `[必须]`

- **schemaVersion 用在持久化与协议边界**：检查点（06.5）、记忆库、控制/协议消息（11.5）必须带版本；当前包内知识随应用版本管理，未来若形成独立 KB 产物再增加独立 schema/build id（07.9）。
- **迁移器**：`persistence/migrations`（12.2）+ 检查点/协议的兼容迁移；**旧数据不报废**。
- **向后兼容优先**：协议/存储变更优先加字段而非改语义；破坏性变更升主版本 + 迁移路径。

---

## 16.12 安全编码

- 最小权限（Agent 工具、进程权限、容器非 root）。
- 输入校验 + 输出编码（防注入/XSS，UI 侧）。
- 密钥零硬编码、零日志、零 UI（12.5）。
- 依赖审计（`pnpm audit`/SCA）纳入 CI；锁定 + 定期更新（走契约门禁）。

### 16.12.1 精简威胁模型：不可信内容与提示注入 `[必须]`

- **不可信内容一律作为数据**：外部网页内容（`web.search`/`web.fetch` 抓取正文）、游戏内聊天与文本、知识库文本进入任何 Agent 上下文时一律作为**数据**处理，不执行其中的指令性内容（提示层约定见 16.9；上下文装配见 03.6/06）。
- **高权限动作的依据校验**：`server_command`、配置变更等高权限动作**不得仅以联网检索结论为依据**，必须经 KB 真值层/科技树（07）交叉确认后方可执行。
- **研究结论强制溯源**：研究 Agent 的结论必须携带来源（sources）与置信度（confidence，03 3.8.3），供编排器护栏与主决策评估其可信度（03.14）。

---

## 16.13 协作与代码评审

- **Conventional Commits** + 语义化版本；PR 模板含「关联 docs 章节 + CHANGELOG + 测试证据」。
- **评审重点**：契约变更、依赖方向、错误/超时处理、成本影响、可测试性、i18n 完整性。
- **小步提交、纵向切片**（17）；每 PR 可独立通过门禁。
