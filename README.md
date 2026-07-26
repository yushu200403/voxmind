# VoxMind（灵匠）

> 一个生产级、可无人值守运行的《我的世界》Java 版 1.21.1 自主 **AI 玩家**系统。
> 纯 Node.js/TypeScript：符号化感知 → 三级判定省算力 → 大模型工具循环决策 → 知识库反幻觉接地 → 技能执行 → 长期记忆，进程被杀也能带着记忆恢复。

## 快速开始（Windows）

1. 开一个 Minecraft Java 1.21.1 服务器（`online-mode=false`，默认 `127.0.0.1:25565`）。
2. **双击 `start-voxmind.bat`** —— 自动启动整套系统并打开管理网页 http://127.0.0.1:7860。
3. 网页上「创建玩家」→「启动」，AI 就会连入你的世界开始自主生存。

管理界面能看到：实时状态（生命/坐标/维度/当前目标）、每一条决策的完整思考记录、统计面板（死亡/成就/在线时长/移动距离/物品）、指令与聊天下发、暂停/断开世界等控制。

## 项目状态

- ✅ 全部核心代码完成：15 个功能包 + 4 个应用进程，**660+ 自动化测试全绿**
- ✅ 真机 M0 可行性闸门通过（连接/动作/寻路/模型协议/进程监督，`packages/mc-adapter/support-matrix.json` 已 verified）
- ✅ AI 真机闭环实证：感知 → 真实大模型决策 → 接地目标 → 技能执行 → 世界内行动
- ⏭ 路线图见 `docs/17-roadmap.md`（M2 知识接地强化 → M3 记忆 → M4 无人值守 72h → M7 通关末影龙）

## 文档地图

| 文件 | 内容 |
|---|---|
| `INIT.md` | **当前进度快照与运行手册**（最先读这个） |
| `ENGINEERING.md` | 工程基线：工具链、规范、架构铁律 |
| `docs/` | 19 份权威设计文档（README 有导航与决策速查表） |
| `AUDIT-2026-07-26.md` | 设计定稿前的全量审计记录 |

## 常用命令（开发者）

工具链使用绝对路径 Node 24（详见 `ENGINEERING.md` §1）：

```powershell
$node = "D:\MainProgram\NodeJS\node.exe"
$pnpm = "C:\Users\yushu\voxmind\.tools\node_modules\pnpm\bin\pnpm.cjs"
& $node $pnpm typecheck      # 全仓类型检查
& $node $pnpm test           # 全部测试
# M0 真机探针（需要测试服务器）：
# $env:TEST_MC_HOST="127.0.0.1"; & $node node_modules/tsx/dist/cli.mjs scripts/test-mc-client/src/main.ts --probe all
```
