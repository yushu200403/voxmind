# VoxMind 工程基线（实现者必读）

> 本文件是所有实现工作（人类或 AI 子智能体）的**强制约定**。与 `docs/` 冲突时以 `docs/` 为准并上报。
> `@doc docs/15-project-structure.md` `@doc docs/16-coding-standards.md`

## 1. 工具链

- Node.js 24：必须可通过 `node --version` 访问。
- pnpm 11：建议通过 Corepack 启用，必须可通过 `pnpm --version` 访问。
- 常用命令（在仓库根执行；PowerShell 语法）：
  ```powershell
  pnpm install --frozen-lockfile # 按锁文件安装依赖
  pnpm start                  # 构建 Web UI 并启动本地控制面
  pnpm run release:check      # 源码发布完整门禁
  pnpm typecheck              # 全仓类型检查（tsc --noEmit）
  pnpm typecheck:web          # Web UI 类型检查
  pnpm test                   # 全部测试（vitest run）
  pnpm lint                   # ESLint
  pnpm depcruise              # 依赖方向检查
  pnpm run build:web          # Web UI 生产构建
  pnpm vitest run packages/core   # 只跑某个包的测试
  ```
- 运行 TS 入口（开发期不编译，直接 tsx 运行）：
  `node --import tsx <file.ts>`

## 2. 模块系统与 TS 约定

- 全仓 **ESM**（`"type": "module"`）；TS `module: preserve` + `moduleResolution: bundler`，**相对导入不写扩展名**。
- 包间引用一律 `import ... from "@voxmind/<name>"`（包的 `exports` 直指 `src/index.ts`，无构建步骤；生产打包是 M8 的事，见 ADR-0001）。
- **严格模式陷阱**（tsconfig 已开，写代码时注意）：
  - `exactOptionalPropertyTypes`：可选属性要么省略、要么给非 undefined 值；不要写 `{ foo: maybeUndefined }`，用条件展开 `...(v !== undefined ? { foo: v } : {})`。
  - `noUncheckedIndexedAccess`：`arr[i]` / `record[k]` 是 `T | undefined`，先判空。
  - `verbatimModuleSyntax`：仅类型导入必须 `import type { X }`。
- 禁 `any`（eslint error）；边界数据先 zod 校验再进类型世界。

## 3. 架构铁律（违反即返工）

- **依赖方向**（`dependency-cruiser.config.cjs` 强制）：`core`/`protocol` 是叶子横切包；
  `mineflayer` 只准出现在 `mc-adapter`；`minecraft-data` 只准出现在 `game-data`（mc-adapter 因 pathfinder 需要例外）；
  模型 HTTP 只准出现在 `model-gateway`；`node:sqlite` 只准出现在 `persistence`；`cognition` 不得 import `mc-adapter`。
- **契约先行**：每包 `src/contracts.ts` 是对外契约（已由架构统一起草）。**实现不得改动已有契约签名**；
  确有缺口时在实现中新增导出并在完成报告中列明"契约变更提案"，由集成阶段统一裁决。
- **单出口**：外部只能 import 包的 `index.ts` 暴露的内容。
- 每包根写 `README.md`：一段话职责 + `@doc docs/NN-xxx.md` 回链。

## 4. 编码规范要点（全文见 docs/16）

- **预期失败用 `Result<T, DomainError>`**（`@voxmind/core`），基础设施异常才 throw；禁止 `catch {}` 吞错。
- 所有 I/O / LLM / 技能 / 寻路调用包 `withTimeout`；重试统一 `withRetry`（退避+抖动+上限）。
- **不可控源注入**：领域逻辑用注入的 `Clock` / `Rng` / id 生成器，禁止直接 `Date.now()` / `Math.random()`（平台边界除外，需立即转为明确值传入）。
- 日志走 `ILogger`（结构化 JSON），禁止裸 `console.log`（eslint 强制；scripts/测试/入口除外）；`correlationId` 贯穿决策链路。
- 密钥只经环境变量/配置文件注入，**绝不硬编码、绝不入日志**；日志自动脱敏。
- 面向用户的字符串走 i18n（`t()`），不硬编码中英文文案（日志除外）。

## 5. 测试约定

- 框架 vitest；测试放各包 `test/**/*.test.ts`；跨包集成测试放根 `test/`。
- 业务测试用假实现：`mc-adapter` 的 `FakeAdapter`、`model-gateway` 的 `FakeProvider`、`persistence` 的 InMemory 仓储。
- **连接真实 MC 服务器 / 真实模型端点的测试**必须检查环境变量（`TEST_MC_HOST` / `VOXMIND_E2E_LLM=1`），未设置时 `describe.skip`，绝不能在离线 CI 里失败。
- 测试不得依赖执行顺序与真实时间（用 ManualClock / 注入 sleeper）。

## 6. 当前实现状态与偏差记录

- 存储：使用 **Node 内置 `node:sqlite`**（已在本机 Node 24.18.0 实测 FTS5 可用），非 better-sqlite3——零原生依赖，利于一键包（docs/12 选型原则允许）。
- 中文分词：`Intl.Segmenter('zh')` 已实测可用（docs/07.4.1 首选方案成立）。
- 构建：开发期无编译产物，tsx 直跑源码；tsc 仅做类型检查。生产打包（tsc+bundler）推迟到 M8，见 `docs/adr/0001-source-run-toolchain.md`。
- 发布：`v0.1.19` 只提供 M1 源码预发布。`pnpm run release:check` 验证源码元数据、类型、测试、代码规范、依赖方向与 Web 构建，但不替代真实 Minecraft、Docker/PostgreSQL、备份恢复流程、便携包或 72 小时长稳验收。
- TypeScript 锁 5.9.3（7.0 为原生新编译器首版，暂不冒险）。

## 7. 文档与变更记录

- 根目录 [`CHANGELOG.md`](./CHANGELOG.md) 采用 Keep a Changelog 风格。每次合入修改都在文件顶部新增一个带日期的语义化版本章节；既有版本记录只能保留和补充，不能覆盖或替换。
- 新增或修改用户可见行为时，必须同时更新根 README、所属 `docs/` 章节、相关包 README 和 `CHANGELOG.md`；不允许只改代码或只改设计稿。
- 新增环境变量时，同步更新 `.env.example`、配置 Schema、加载映射和 `docs/12-persistence-config.md`。涉及重启或热更边界时必须明确写出。
- 版本号与发布日期必须对应实际提交状态；不得提前虚构发布日期、版本标签或发布状态。
