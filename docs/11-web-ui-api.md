# 11 · Web UI 与后端 API

> 通过 Web UI 管理玩家：创建多名玩家、启停、实时监控、查看最近 200 条决策追踪/目标树/记忆、下发指令、配置模型路由与行为、切换语言。本章定义前后端分离边界与通信协议。

对应架构层：`02-architecture.md` 的 **Control Plane**（API Gateway + Orchestrator）与 **web-ui**。

---

## 11.1 控制面组成

```
┌──────────────────────── Control Plane ────────────────────────┐
│  Web UI (SPA, TS)  ──HTTPS/WSS──▶  API Gateway (REST + WS)      │
│                                        │                        │
│                                        ▼                        │
│                                   Orchestrator/Supervisor       │
│                                   · 玩家生命周期 spawn/stop/restart
│                                   · 心跳/健康/重启风暴熔断(09)   │
│                                   · 控制通道: 指令下发/遥测收集   │
│                                   · Control DB(players/users/audit/costs/decision_traces)
│                                        │                        │
│                    IPC(本机) / WS(分布式)                       │
│                                        ▼                        │
│                        Player Runtime #1..N（数据面）           │
└────────────────────────────────────────────────────────────────┘
```
- **UI 只连 API Gateway**，不直连 Runtime（安全 + 简化）。
- **Orchestrator** 既管生命周期（09），又是 UI 指令到 Runtime 的**中继**与 Runtime 遥测的**聚合**。
- **技术基线**：后端 Fastify + TypeScript，实时通道 WebSocket；前端 React + Vite + TypeScript + i18next。前后端代码、构建和部署边界分离；一键包可以由控制面托管已构建静态文件，但前端仍只访问公开 API/WS，不 import 后端模块。

---

## 11.2 后端 API（REST）

版本化前缀 `/api/v1`。资源化设计，全部 schema 校验（zod）。核心端点：

### 访问权限
| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/auth/session` | 返回当前 `admin/guest` 身份；管理员同时得到仅驻留页面内存的 CSRF Token |
| `POST` | `/auth/login` | 校验 `.env` 管理员密码，成功后设置 HttpOnly/SameSite 会话 Cookie |
| `POST` | `/auth/logout` | 使当前管理员会话立即失效并清理 Cookie；自身也要求会话与 CSRF |

游客可使用 `GET/HEAD/OPTIONS` 与只读 WebSocket。除登录外，所有 `POST/PUT/PATCH/DELETE`
都在业务路由之前由控制面统一校验管理员会话和 `X-VOXMIND-CSRF`，不能通过直接调用 API
绕过前端按钮状态。`kb/search` 虽不修改玩家，也使用 `POST`，因此归入管理员权限，避免公开
站点被当作资源代理滥用。

### 玩家管理
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/players` | 创建玩家（名称、目标模式=自主/帮手、服务器连接、人设、语言、模型路由覆盖…） |
| `GET` | `/players` | 列表（状态、当前目标摘要、健康、成本） |
| `GET` | `/players/:id` | 详情（控制面持有的最新状态摘要；不代表完整世界） |
| `PATCH` | `/players/:id` | 停止态更新服务器地址、owners、语言或人设风格；保留玩家 ID、目录与历史，下次启动生效 |
| `DELETE` | `/players/:id` | 删除（含数据清理策略选项） |
| `POST` | `/players/:id/start` `/stop` `/pause` `/resume` `/restart` | 生命周期控制（09） |

### 交互与观测
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/players/:id/command` | 下发自然语言指令/任务（→ `control.command` 事件，03） |
| `POST` | `/players/:id/chat` | 以「玩家」身份对其说话（进游戏内/直连对话） |
| `GET` | `/players/:id/goals` | 目标/任务栈（树，03.7） |
| `GET` | `/players/:id/traces` | 即决策追踪（每玩家最近 200 条，见 03.13/12.3）；默认返回摘要，可按 id 读取完整可观察详情 |
| `GET` | `/players/:id/stats` | Runtime 最近上报的累计游戏统计；尚未上报时返回 `null` |
| `GET` | `/players/:id/costs?windowSec=N` | 指定时间窗内的输入、缓存输入、输出 Token 与已知成本聚合 |
| `GET` | `/players/:id/token-usage` | 固定返回 1 小时、24 小时、7 天和总计的缓存命中输入、缓存未命中输入与输出 Token |
| `GET` | `/players/:id/memory` | 记忆浏览（检索/分类/时间线，06） |
| `POST` | `/players/:id/memory/search` | 记忆检索 |
| `GET` | `/players/:id/logs` | 日志（按 correlationId/级别过滤，16） |
| `GET` | `/players/:id/metrics` | 指标（存活时长、恢复次数、Token/成本、MTBF，09/08） |
| `GET` | `/players/:id/inventory` `/state` | 背包/世界状态快照（04 投影） |
| `GET` | `/players/:id/audit` | 审计（委派/配置变更/越权尝试，03.14） |

`pause` 只停止认知，不让 Runtime 离线。暂停、主动离线或认知尚未启动时，
`POST /players/:id/command` 仍会被接受，并在当前 Runtime 进程内最多排队 32 条；
恢复认知后按顺序回放。该队列不跨进程，进程重启期间的可靠投递仍须未来的 ack/outbox 协议。

### 知识库
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/kb/search` | 人工检索知识库（复用 07 检索，便于调试/查证） |
| `GET` | `/kb/status` | KB 版本/来源/许可信息（07.8） |

### 平台与配置
| 方法 | 路径 | 说明 |
|------|------|------|
| `GET/PATCH` | `/config` | 全局配置（默认路由、预算、节流…，12） |
| `GET` | `/model-endpoints` · `PATCH /routes` | 四协议端点、能力与路由表（08，热更） |
| `GET` | `/health` `/ready` | 控制面健康（部署探针，13） |
| `GET` | `/i18n/locales` | 可用语言与资源（14） |

> 所有写操作先经**后端管理员会话 + CSRF 校验**，再做业务 schema 校验与审计；危险操作
> 仍需自定义二次确认。前端禁用只用于可用性，不作为安全边界。

---

## 11.3 实时通信（WebSocket）

UI 订阅 Runtime 的实时流，避免轮询：

```jsonc
// 客户端订阅
{ "type": "subscribe", "channels": ["player:PID:traces", "player:PID:state",
                                     "player:PID:events", "player:PID:logs", "system:health"] }
// 服务端推送（信封）
{ "type": "event", "channel": "player:PID:traces", "ts": 0, "seq": 42,
  "payload": { "kind": "decision", "reasoningDigest": "先去挖铁…", "toolCalls": ["kb.getRecipe(iron_pickaxe)"],
               "nextAction": { "kind": "skill", "skill": "mine.vein", "args": {"block":"iron_ore","count":8} } } }
```
- **频道**：`traces`（决策追踪）、`state`（生命/背包/位置/目标概览及可选的有界 `worldView`）、`events`（里程碑/威胁/死亡/恢复）、`logs`、`cost`、`system:health`。
- **状态频率**：当前 Runtime 默认约每 5 秒上送一份 `state`，Three.js 复用该低频频道，不建立专用高频数据流。
- **可靠性**：客户端保存最后 `seq`，重连时请求补投。服务器只保证最近 200 条追踪；请求序号已被淘汰时返回 `resync_required` 和最新状态快照，不能假装无缺口续传。
- **多路复用**：一条 WS 订阅多玩家多频道；权限校验按玩家。
- **游客读取**：当前 WS 协议只有订阅、续传和服务端推送，没有写控制消息，因此游客可建立
  连接读取实时状态；改变玩家的操作始终走受保护的 REST。

### 11.3.1 有界局部世界观测

当前 `state.snapshot.worldView` 是可选的局部观测，不是完整世界副本：

- `observedAt` 与 `worldVersion` 必需；`self`、`env`、`nearbyEntities` 均可选，缺失表示该批次没有对应观测，前端不得补造默认事实。
- Runtime 默认收集玩家 48 格内的实体，按敌对、玩家、其他类别及距离排序，最多上送 32 个。
- Runtime 断线、重连准备和关闭时清除旧态势，不继续上送陈旧 `worldView`。已打开的详情页可保留本页收到的最后快照并明确显示“最后观测”；连接仍在但超过 15 秒没有新观测时显示“观测已过期”。
- 轨迹只由当前页面会话按低频状态样本生成，不是后端持久化历史；切换玩家、维度变化、断线、观测过期或采样长空档都会建立断点。
- Three.js 中的网格、坐标轴和距离环只用于空间参照，不代表真实方块、地形或已加载区块。

---

## 11.4 前端 SPA 功能

| 视图 | 内容 |
|------|------|
| **访问权限** | 首次进入显示自定义登录弹窗，可输入管理员密码或选择游客模式；顶栏持续显示当前身份，管理员会话失效时立即回到游客并重新提示登录 |
| **总览 Dashboard** | 紧凑玩家数据表：状态、连接、生命、饥饿、当前目标与操作 |
| **玩家详情** | 名称左侧显示运行状态、同一标题区右侧提供控制按钮；正文展示生命/饥饿/坐标/维度、当前技能、累计游戏统计、四时间窗 Token 消耗、指令与聊天 |
| **局部态势** | 真实坐标与朝向、本页会话轨迹、48 格内最多 32 个真实附近实体，以及环境、昼夜阶段和天气；断线或过期时明确标记 |
| **决策追踪** | 只保留最近 200 条。独立表头按时间、触发事件、决策内容、下一动作四列展示；摘要保留事件类型、技能终态、态势摘要、玩家指令或恢复说明，固定触发类型与动作类型本地化，技能、等待、委派和服务器命令使用真实参数生成易读说明。不得声称展示模型未返回的隐藏思维 |
| **目标树** | 长期目标→里程碑→任务→步骤，完成度、失败/重试标记（03.7） |
| **2D 地图/小地图** `[后续]` | 只渲染已加载/已记忆且带新鲜度的数据；不是 M1 必需项，不得为了地图复制完整世界或阻塞玩家 Runtime |
| **记忆浏览器** | 情节/语义/程序/反思分类，检索、时间线、地标坐标（06） |
| **知识检索台** | 手动 `kb.search`，查证 AI 所依据的知识（07，便于调试幻觉） |
| **控制台** | 对话/下发指令、暂停/继续、插入优先任务 |
| **配置面板** | 人设、行为参数（节流/激进度）、语言、**模型路由表**（按 Agent 选型 UI，08）、预算 |
| **可观测** | 日志（按 correlationId 追一次决策）、指标图、成本报表、恢复/重启历史（09） |
| **审计** | 配置变更、委派、越权拦截记录 |
| **语言切换** | UI 语言即时切换（14），并可设玩家默认应答语言 |
| **主题与布局** | 黑白线框为主、分层灰表面和适度增强的状态/实体分类色，严格无圆角，支持亮色/暗色/跟随系统；桌面端全屏外壳与方头自定义内部滚动条，移动端响应式单列和自然页面滚动 |
| **交互反馈** | 危险操作使用自定义确认对话框，状态与错误使用自定义 Toast，不调用浏览器 `alert` / `confirm` |

**设计要点**：首期优先 Dashboard、玩家详情、局部态势、决策追踪、目标树、控制台和健康告警。局部态势不是地图；2D 地图与高级记忆浏览仍在核心闭环稳定后交付。出问题可沿 correlationId 从追踪定位到日志。

---

## 11.5 通信协议（`protocol` 包）`[必须]`

Runtime↔控制面↔UI 的消息是**跨进程契约**，集中在 `protocol` 包，schema 校验 + 版本协商：

```ts
// 统一信封
interface Envelope<T> {
  v: number;                 // 协议版本(协商)
  id: string; ts: number;
  kind: 'handshake'|'command'|'telemetry'|'event'|'ack'|'error'|'request'|'response';
  correlationId?: string;
  payload: T;                // 按 kind 的具体 schema
}
// 控制面→Runtime
type ControlCommand =
  | { op: 'lifecycle'; action: 'stop'|'pause'|'resume' }
  | { op: 'command'; nl: string }               // 玩家自然语言指令
  | { op: 'chat'; text: string }
  | { op: 'config.update'; patch: ConfigPatch }
  | { op: 'route.update'; routes: RouteTable };
// Runtime→控制面
type Telemetry =
  | { op: 'heartbeat'; health: HealthStatus }
  | { op: 'state'; snapshot: StateSummary }
  | { op: 'trace'; item: DecisionTrace }
  | { op: 'event'; milestone: Milestone }
  | { op: 'cost'; usage: CostDelta }
  | { op: 'log'; entry: LogEntry };
// Runtime→控制面模型代理；取消消息不等待响应
type ModelProxyMessage =
  | { op: 'model.chat'; routeKey: string; playerId: string; chatReq: ChatRequest }
  | { op: 'model.chat.cancel'; forId: string }
  | { op: 'model.chat.result'; forId: string; ok: boolean; outcome?: ChatOutcome; error?: ModelError };
```
- **版本协商 `[必须]`**：Runtime 与控制面握手时协商 `v`；不兼容则拒绝并告警（防止新旧混部错乱）。这是分布式部署（13）稳定的前提。
- **schema 校验**：收发两端都校验，非法消息拒绝 + 审计。
- **模型取消**：控制面按外层玩家 id 与 `forId` 共同定位在途请求，避免不同玩家间误取消；主动取消不回送迟到结果。
- **传输无关**：本机 IPC 或 WS(分布式) 承载同一套 `Envelope`（02.9，首期不引入 MQ/Redis），便于从一键包平滑扩展到分布式；MQ 属未来扩展选项，引入需另行评审。

---

## 11.6 安全 `[必须]`

- **认证/授权**：所有部署形态均要求 `VOXMIND_WEB_PASSWORD`（12–256 位）；无密码时控制面
  在数据库和 Runtime Host 启动前失败关闭。游客只读，管理员使用随机高熵
  HttpOnly/SameSite=Strict Cookie 与 CSRF 双校验；会话固定 TTL、数量有界，控制面重启后
  失效。多租户 RBAC 不在首期范围。
- **密码与会话存储**：密码明文只存在部署者 `.env`，启动后仅保留随机盐 scrypt 摘要，不进入
  通用配置、日志或 API。会话 Token 服务端只存 SHA-256 哈希，CSRF 只在页面内存；不使用
  localStorage。密码通过 `.env` 持久化，会话故意不持久化。
- **防暴力尝试**：错误密码按来源 IP 在 15 分钟窗口内累计，5 次后阻断 15 分钟；来源表和
  会话表都有上限。同一来源最多同时进行 1 次、全局最多同时进行 4 次 scrypt 校验，超出
  立即返回 429，避免并发请求挤满密码派生线程池。反向代理部署只有在代理来源可信且无法绕过时才启用
  `VOXMIND_WEB_TRUST_PROXY=true`。
- **密钥不外泄**：LLM API Key 只在控制面/Model Gateway，**绝不下发到 UI**；UI 只看用量与成本，不看密钥（12）。
- **传输加密**：Web 部署强制 HTTPS/WSS；可信反向代理终止 TLS 后，控制面依据代理协议为
  会话 Cookie 添加 `Secure`（13）。
- **审计**：所有敏感操作留痕。
- **速率限制**：API 限流，防误操作风暴。
- **单租户边界**：当前版本是单部署者管理多个 AI，不宣称多租户隔离。未来多租户必须另做租户键、授权矩阵和数据隔离审计。

### 11.6.1 追踪详情与脱敏

完整可观察详情包括触发事件、上下文块及其来源、实际发送给模型的 API 可见内容、模型返回内容、工具调用/结果、最终动作、技能终态、错误、用量和耗时。认证头、API Key、Microsoft token、Cookie 和配置密钥必须在写入前脱敏。原始 HTTP 载荷若无法安全脱敏则不落盘；可保存规范化等价结构。每名玩家插入第 201 条时在同一事务删除最旧记录。

---

## 11.7 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 指令→决策入口（`control.command`） | 认知 | 03 |
| 状态/决策追踪/目标/记忆来源 | 感知/认知/记忆 | 04/03/06 |
| 生命周期/健康/重启/告警 | 稳定性/Orchestrator | 09 |
| 模型路由/成本可视化与热配 | 模型层 | 08 |
| 跨进程协议 | protocol 包 | 15 |
| 配置读写/密钥边界 | 配置 | 12 |
| UI/内容多语言 | i18n | 14 |
| 部署形态/探针/反代 | 部署 | 13 |
