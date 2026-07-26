# @voxmind/test-mc-client

M0 可行性闸门探针脚本：对 docs/00 · 0.4 的 F-01~F-10 逐项做真实探测，输出
PASS/FAIL/SKIP + 结构化证据，并生成 support-matrix 更新建议（全部相关项 PASS
才建议 candidate→verified）。VoxMind 只连接外部预配置的 1.21.1 测试服务器，
不启动、不管理服务器。

`@doc docs/00-feasibility-audit.md#04-实施前可行性闸门`

## 运行

```powershell
$node = "D:\MainProgram\NodeJS\node.exe"
# 全部探针（未配置 TEST_MC_HOST 时连服类探针 SKIP；F-08/F-10 离线可跑）
& $node "C:\Users\yushu\voxmind\node_modules\tsx\dist\cli.mjs" scripts/test-mc-client/src/main.ts
# 单个探针 / 完整轮次（F-01 20 次循环、F-10 3 次强杀）
& $node "C:\Users\yushu\voxmind\node_modules\tsx\dist\cli.mjs" scripts/test-mc-client/src/main.ts --probe F-08
& $node "C:\Users\yushu\voxmind\node_modules\tsx\dist\cli.mjs" scripts/test-mc-client/src/main.ts --full
```

## 环境变量

| 变量 | 含义 |
|------|------|
| `TEST_MC_HOST` | 测试服务器地址；未设置 → F-01~F-07 全 SKIP |
| `TEST_MC_PORT` | 端口（默认 25565） |
| `TEST_MC_USERNAME` | 探针用户名（默认 VoxProbe） |
| `TEST_MC_OP=1` | 测试账户有 OP：F-03 追加 `/time set day` 并采集反馈 |
| `TEST_MS_AUTH=1` | 显式开启 F-02 Microsoft 设备码登录 |
| `VOXMIND_E2E_LLM=1` | 显式开启 F-09 真实模型端点调用（密钥经 `VOXMIND_KEY_*`） |

结果落盘：`scripts/test-mc-client/last-run.json`（含全部结构化证据）。

## 已知阻塞（连服探针，2026-07-26 本机实测）

`packages/mc-adapter/src/mineflayer-adapter.ts` 第 22 行的
`import { goals } from "mineflayer-pathfinder"` 在真实 Node ESM（tsx 直跑）下抛
`SyntaxError: does not provide an export named 'goals'`——该包是 CJS，
cjs-module-lexer 探不到 `goals: require('./lib/goals')` 形态的导出
（`Movements`/`pathfinder` 可探到；vitest 走 Vite interop 所以测试不受影响）。
探针注册表已做实现模块惰性加载：离线探针（F-08/F-09/F-10）不受牵连；
配置了 TEST_MC_HOST 时 F-01~F-07 会以清晰 FAIL 证据显示该错误而不崩脚本。
修复需在 mc-adapter 内改为 default import/`createRequire` 取值 + `import type` 取
`goals.Goal` 类型（属 Wave B 包，按纪律未在本任务内修改）。

## 测试

```powershell
& $node $pnpm exec vitest run --config scripts/test-mc-client/vitest.config.ts
```
