# @voxmind/test-mc-client

M0 可行性闸门探针脚本：对 docs/00 · 0.4 的 F-01~F-10 逐项做真实探测，输出
PASS/FAIL/SKIP + 结构化证据，并生成 support-matrix 更新建议（全部相关项 PASS
才建议 candidate→verified）。VoxMind 只连接外部预配置的 1.21.1 测试服务器，
不启动、不管理服务器。

`@doc docs/00-feasibility-audit.md#04-实施前可行性闸门`

## 运行

```powershell
# 全部探针（未配置 TEST_MC_HOST 时连服类探针 SKIP；F-08/F-10 离线可跑）
node --import tsx scripts/test-mc-client/src/main.ts
# 单个探针 / 完整轮次（F-01 20 次循环、F-10 3 次强杀）
node --import tsx scripts/test-mc-client/src/main.ts --probe F-08
node --import tsx scripts/test-mc-client/src/main.ts --full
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

## 最近一次真机边界（2026-08-10）

早期 `mineflayer-pathfinder` 的 Node ESM 导入阻塞已修复，F-01 能正常装载 Adapter 并进入网络连接流程。该轮外部测试服务器三次循环均未完成登录，记录一次连接超时与两次登录前 `socketClosed`；状态探测也判为离线。测试服务器可用后须重新执行 F-01，再继续 F-03 至 F-07，不能把该轮失败归因于旧导入问题或视作真机能力已通过。`v0.1.18` 源码预发布不新增真机验收结论。

## 测试

```powershell
pnpm exec vitest run --config scripts/test-mc-client/vitest.config.ts
```
