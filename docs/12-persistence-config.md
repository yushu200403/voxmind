# 12 · 持久化与配置

> Runtime 是可重建进程而非严格无状态服务。本章定义本地 SQLite、规划中的 Docker PostgreSQL、数据 Schema、配置与密钥边界；项目明确不使用 Redis。`v0.1.19` 源码预发布只交付本地 SQLite 路径。

对应架构层：`02-architecture.md` 的 **L0 · Persistence / Config**。

---

## 12.1 存储选型原则

| 需求 | 选型 `[建议]` | 理由 |
|------|--------------|------|
| 每玩家数据（所有部署形态） | **SQLite**（WAL 模式，含 FTS5） | 零额外服务、适合单机；随玩家数据目录/卷隔离与迁移（12.1.1） |
| 控制面共享数据 | 本地=**SQLite**；Docker=**PostgreSQL（必需）** | Compose 同步部署；共享表强制 `player_id` 隔离 |
| 长期记忆检索 | FTS + 结构化过滤为默认；向量为可选增强（启用前提 = embedding 路由已配置且通过 6.3.3 测试，08） | 避免把跨平台原生向量扩展变成基础运行前提 |
| 全文检索（07 KB） | 当前为**纯 JS BM25 内存倒排** | 各 Runtime 从包内 28 篇策展 Markdown 启动构建；不进入持久化引擎（07.4.1/07.9） |
| 检查点/大对象/日志归档 | 文件系统（原子写 + 轮转） | 简单可靠 |
| 决策追踪 | 控制面库（本地=控制面 SQLite；Docker=PostgreSQL） | 每玩家严格保留最近 200 条完整可观察记录 |

**原则 `[必须]`：**
- **两种明确部署模式**：本地全栈使用 SQLite；Docker Compose 必须同步部署 PostgreSQL 承载控制面共享数据。每玩家数据在两种模式下恒为 SQLite（12.1.1），除此之外不提供其他隐含组合。
- **不使用 Redis**：队列、限流和短时缓存使用进程内有界结构；需要跨进程持久协调的控制面状态落 PostgreSQL。
- 本地 SQLite 按控制面库 + 每玩家库/目录隔离；PostgreSQL 只承载控制面共享数据库并强制 `player_id` 过滤、外键与索引，禁止动态建“每玩家数据库”。
- **一切写操作事务化、可恢复**；schema 带版本、可迁移。

### 12.1.1 双引擎策略（收敛）`[必须]`

- **每玩家数据恒为 SQLite**：长期记忆、目标栈、检查点、`event_log`、`skill_journal`、库存快照在**所有部署形态**下都存放于该玩家数据目录/卷内的 SQLite（含 FTS5）。记忆检索基线（06.3.3）因此在本地与 Docker 下走同一 FTS5 实现，不存在 PostgreSQL 侧另建全文检索的需求。
- **PostgreSQL 只承载控制面共享数据**：`players`/`users`/`audit`/`costs`/`decision_traces`；本地形态由控制面 SQLite 承载同一套表。
- **决策追踪经遥测上报**：由 Runtime 经遥测通道上报、控制面持久化（本地=控制面 SQLite，Docker=PostgreSQL）；“插入后同一事务淘汰第 200 条以前记录”的约束不变（12.3）。
- **KB 不进入存储引擎**：当前随应用分发的是包内策展 Markdown 与知识代码，各 Runtime 构建自己的只读内存索引；没有 SQLite KB 产物、共享卷或缓存产物（07）。

---

## 12.2 存储抽象（仓储接口）

业务只依赖接口，不依赖具体引擎（依赖倒置，便于替换/测试）；全部仓储方法为异步（Promise）签名 `[必须]`，与 06.7 的 `ICheckpointStore` 对齐：

```ts
interface IKvStore { get<T>(k): Promise<T|null>; set<T>(k, v): Promise<void>; del(k): Promise<void>; }
interface IVectorStore { upsert(id, vec, meta): Promise<void>; query(vec, k, filter?): Promise<VecHit[]>; delete(id): Promise<void>; }
interface IFtsStore { index(doc): Promise<void>; search(q, opts?): Promise<FtsHit[]>; }
interface Repositories {
  players: PlayerRepo; goals: GoalRepo; memory: MemoryRepo;
  inventorySnaps: InvRepo; audit: AuditRepo; costs: CostRepo;
  checkpoints: CheckpointRepo; decisionTraces: DecisionTraceRepo;
}
```
- **当前 SQLite 实现**：使用 Node 内置 `node:sqlite` 的 `DatabaseSync`；仓储保持 Promise 契约，写操作经进程内 `WriteQueue` 串行化，读操作直接查询。当前没有持久化工作线程，Promise 契约与写队列不能消除同步 I/O 对事件循环的占用，因此查询/事务必须保持有界，并以 18 章事件循环延迟门槛验证；不达标时再把数据库句柄整体迁入 worker。
- **后续 PostgreSQL 实现**：Docker 控制面计划使用异步连接池，并复用同一仓储契约与迁移语义；当前仓库只有 SQLite 与 InMemory/Fake 实现，不能据接口预留宣称 PostgreSQL 已交付。
- **迁移器**：`migrations/` 版本化 SQL/脚本；启动时自动迁移到当前 schema 版本（16）。收敛后仅控制面共享表存在双引擎（12.1.1）：每个 schema 版本维护 SQLite/PostgreSQL 两份方言化脚本，同一版本号在两引擎下语义等价；允许的引擎差异（如 JSON 函数、UPSERT 写法）必须收敛在仓储实现层之下。
- **fault-injection 钩子**：仓储与检查点实现预留故障注入钩子（写失败/延迟/损坏），混沌测试经钩子注入（9.10）；生产配置默认关闭。

---

## 12.3 数据 Schema（核心表，示意）

```sql
-- 控制面（本地=控制面 SQLite；Docker=PostgreSQL，见 12.1.1）
players(id, name, mode, server_ref, persona_json, lang, route_overrides_json, status, created_at, ...)
users(id, name, role, ...)                 -- Web 多用户场景
audit(id, player_id, actor, action, detail_json, ts)
costs(id, player_id, agent, adapter, endpoint_id, model, in_tok, cached_tok, out_tok, usd, ts)
decision_traces(id, player_id, seq, summary_json, detail_json, corr_id, created_at) -- Runtime 经遥测上报（12.1.1）

-- 每玩家（恒为 SQLite；独立库/目录，见 12.1.1）
goal_nodes(id, parent_id, kind, desc, success_criteria, success_predicate_json, status, attempts, last_error, ord, ts)
memories(id, type, content, entities_json, x, y, z, importance, source, confidence, created_at, last_used_at, archived)
memory_vectors(memory_id, embedding)                 -- 或存于向量库
landmarks(id, kind, x, y, z, dim, label, updated_at) -- 也可并入 memories(semantic)
inventory_snaps(id, ts, items_json)                  -- 采样/关键节点
checkpoints(id, schema_version, blob_json, ts)       -- 见 06.5.1
skill_journal(id, skill, args_json, status, reason_json, corr_id, ts) -- 任务日志(恢复/复盘)
event_log(id, type, payload_json, corr_id, ts)       -- 可回放(04/09)，可轮转
```
- **索引**：memories 按 `(type, importance)`、空间 `(x,z,dim)`；goal_nodes 按 `(parent_id, status)`；costs 按 `(player_id, ts)`。
- **决策追踪保留策略 `[必须]`**：插入新追踪后，在同一事务按 `player_id, seq` 删除第 200 条以前的记录。`detail_json` 保存完整可观察详情并在写入前脱敏；不能保存凭据或伪造隐藏推理。
- `event_log`、库存快照和日志分别按容量/时间轮转；长期记忆采用证据等级与归档策略，不受 200 条追踪限制。

---

## 12.4 配置系统（分层 + 校验 + 热更）`[必须]`

### 12.4.1 分层合并
后者覆盖前者：
```
1. 配置 Schema 内置默认（packages/config/src/contracts.ts）
2. JSON 配置文件（默认 config/local.json；VOXMIND_CONFIG 可改路径）
3. 环境变量别名（VOXMIND_*；模型密钥按 apiKeyEnv 单独读取）
4. 每玩家 JSON 覆盖（控制面保存后由 runtime-host 注入 Player Runtime）
5. 运行时 update patch（只对实际按 current() 动态读取或已订阅的字段热生效）
```
- **单一 schema（zod）**：全部配置有类型 schema，启动/热更时校验；非法配置**拒绝**并保留旧值 + 告警（不让坏配置搞垮 Runtime）。
- **强类型访问**：通过 `IConfigStore.current()` 读取完整类型化配置，通过 `update()` 提交补丁；禁止业务包散落读取配置环境变量。
- **格式边界**：当前加载器只解析 JSON，不支持 YAML。Player Runtime 不支持脱离 `runtime-host` 直接启动，其配置由 IPC 父进程完整注入。

### 12.4.2 关键配置项（节选）
```jsonc
{
  "server": { "host": "…", "port": 25565, "auth": "offline", "username": "…", "version": "1.21.1" },
  "player": { "mode": "autonomous|assistant", "owners": ["Steve"],   // 可指挥该 AI 的玩家名单(3.12.1)
              "persona": {...}, "lang": "zh-CN",
              "serverPolicy": { "attackHz": null, "chatIntervalMs": null },
              "aggressiveness": 0.4, "nightPolicy": "return-home" },
  "model": { "routes": { /* 08.3 */ },
             "budgets": { "perPlayerPerHourUsd": 2.0, "perPlayerPerHourTokens": 2400000 },
             "defaults": { "timeoutMs": 60000, "retries": 2 } },
  "gatekeeper": {
    "bufferMaxEvents": 8, "bufferMaxSec": 45, "tier2Enabled": true,
    "drowningAirThreshold": 180,
    "hostileObserveRadius": 32, "hostileDangerRadius": 20, "hostileUrgentRadius": 12,
    "hostileLeaveRadius": 40, "hostileDistanceHysteresis": 3,
    "hostileDangerCount": 3, "hostileUrgentCount": 6,
    "schedulerTickMs": 100,
    "p1DebounceMs": 100, "p1MaxWaitMs": 300,
    "p2DebounceMs": 500, "p2MaxWaitMs": 1500,
    "p3DebounceMs": 3000, "p3MaxWaitMs": 30000,
    "maxSituations": 128, "situationCallsPerMinute": 12, "situationBurst": 3
  },
  "cognition": { "maxToolSteps": 3, "maxModelRounds": 4, "decisionTimeoutSec": 40,
                 "maxDecisionTokens": 24000, "decisionOutputReserveTokens": 1536,
                 "researchMaxToolSteps": 2, "researchMaxModelRounds": 3,
                 "reflexPolicyEnabled": true, "reflexPolicyDebounceMs": 5000,
                 "reflexPolicyMinIntervalSec": 60, "reflexPolicyTtlSec": 300,
                 "reflexPolicyWaterBreathingSafetyTicks": 200,
                 "reflexPolicyEmergencyAir": 60,
                 "reflexPolicyHardMinHealth": 10, "reflexPolicyHardMaxHostiles": 2,
                 "reflexPolicyCombatMaxAttacks": 6, "reflexPolicyCombatTimeoutSec": 10,
                 "unconditionalWaitBackoffStartCount": 2,
                 "unconditionalWaitBackoffMultiplier": 2,
                 "unconditionalWaitBackoffMaxSec": 120,
                 "allowServerCommands": false },
  "memory": { "reflectEverySec": 600, "maxLongTermMB": 512, "persistPlayerChat": false,
              "recentHistoryLimit": 32 },
  "reliability": { "checkpointEverySec": 60, "healthRestartHours": null, "maxRestartsPer10min": 5 },
  "telemetry": { "logLevel": "info", "retentionDays": 7, "decisionTraceLimitPerPlayer": 200 }
}
```
- `decisionTraceLimitPerPlayer` 在当前产品要求中固定为 200，配置 schema 拒绝其他值，避免不同部署产生不可预测行为。
- `serverPolicy` 的频率限制默认关闭；部署者可按目标服务器规则显式填写。
- **热更范围**：路由、预算、语言、人设、Tier2 开关、调度 tick、态势时间窗/容量/额度、反射策略开关/刷新治理/本地硬安全线、连续等待退避和 `allowServerCommands` 按当前配置动态读取；敌对数量阈值与反射安全线在下一次威胁事件时重新参与判定，策略内容在下一次计划刷新时更新。
- **重启范围**：溺水空气阈值、敌对距离/滞回、`player.owners` 与 `memory.recentHistoryLimit` 在组件创建时注入，连接、存储配置同样在装配期读取；这些字段修改后需重启对应 Runtime。
- **每玩家覆盖**：Schema 中的配置可在玩家级覆盖全局，但是否立即生效仍遵守上述动态读取/静态装配边界。

态势相关环境变量由 `config` 包集中映射，禁止业务包散落读取：

- 敌对距离与数量：`VOXMIND_HOSTILE_OBSERVE_RADIUS`、`VOXMIND_HOSTILE_DANGER_RADIUS`、`VOXMIND_HOSTILE_URGENT_RADIUS`、`VOXMIND_HOSTILE_LEAVE_RADIUS`、`VOXMIND_HOSTILE_DISTANCE_HYSTERESIS`、`VOXMIND_HOSTILE_DANGER_COUNT`、`VOXMIND_HOSTILE_URGENT_COUNT`。
- 溺水阈值：`VOXMIND_DROWNING_AIR_THRESHOLD`，核心氧气量纲为 `0–300`，默认 `180`。
- 调度周期与双时间窗：`VOXMIND_TRIGGER_TICK_MS`、`VOXMIND_TRIGGER_P1_DEBOUNCE_MS`、`VOXMIND_TRIGGER_P1_MAX_WAIT_MS`，P2/P3 使用同名 `P2`/`P3` 变量。
- 容量与普通调用额度：`VOXMIND_TRIGGER_MAX_SITUATIONS`、`VOXMIND_TRIGGER_CALLS_PER_MINUTE`、`VOXMIND_TRIGGER_BURST`。
- 模型与认知成本：`VOXMIND_MODEL_TOKENS_PER_HOUR`、`VOXMIND_AGENT_MAX_TOOL_STEPS`、
  `VOXMIND_AGENT_MAX_MODEL_ROUNDS`、`VOXMIND_AGENT_DECISION_TIMEOUT_SEC`、
  `VOXMIND_AGENT_MAX_INPUT_TOKENS`、`VOXMIND_AGENT_OUTPUT_RESERVE_TOKENS`、
  `VOXMIND_RESEARCH_MAX_TOOL_STEPS`、`VOXMIND_RESEARCH_MAX_MODEL_ROUNDS`、
  `VOXMIND_AGENT_WAIT_BACKOFF_START_COUNT`、`VOXMIND_AGENT_WAIT_BACKOFF_MULTIPLIER`、
  `VOXMIND_AGENT_WAIT_BACKOFF_MAX_SEC`。
- 低频反射策略：`VOXMIND_REFLEX_POLICY_ENABLED`、`VOXMIND_REFLEX_POLICY_DEBOUNCE_MS`、
  `VOXMIND_REFLEX_POLICY_MIN_INTERVAL_SEC`、`VOXMIND_REFLEX_POLICY_TTL_SEC`、
  `VOXMIND_REFLEX_WATER_BREATHING_SAFETY_TICKS`、`VOXMIND_REFLEX_EMERGENCY_AIR`、
  `VOXMIND_REFLEX_COMBAT_HARD_MIN_HEALTH`、`VOXMIND_REFLEX_COMBAT_HARD_MAX_HOSTILES`、
  `VOXMIND_REFLEX_COMBAT_MAX_ATTACKS`、`VOXMIND_REFLEX_COMBAT_TIMEOUT_SEC`。
- 认知权限与记忆：`VOXMIND_ALLOW_SERVER_COMMANDS`、`VOXMIND_MEMORY_RECENT_HISTORY_LIMIT`。
- Web 控制台安全：`VOXMIND_WEB_PASSWORD`、`VOXMIND_WEB_SESSION_HOURS`、
  `VOXMIND_WEB_TRUST_PROXY` 由 control-plane 进程入口一次性读取，故意不进入可由
  `/config` 返回或热更的 `AppConfig`；修改后必须重启控制面。

Schema 强制溺水阈值为 `1–299` 的整数，路由单次/小时 Token 预算为正整数，连续等待退避倍率为 `1–4`、起始次数为正整数、退避上限秒数为正数，并要求 `urgent < danger ≤ observe < leave`、`urgent + hysteresis < danger`、`danger + hysteresis < leave`、危险数量阈值小于紧急数量阈值、每级 `debounce ≤ maxWait`、`schedulerTickMs ≤ p1MaxWaitMs`、反射策略 TTL 不短于最小刷新间隔，以及主/研究工具轮数必须小于各自模型往返数、输出预留必须小于输入预算；矛盾组合在启动或热更时直接拒绝。感知包被独立嵌入时也会对溺水阈值、距离与滞回组合快速失败，不依赖调用方先经过全局 Schema。

模型兼容能力按端点配置：`capabilities.jsonMode` 声明原生结构化输出，
`capabilities.forcedToolChoice` 声明是否能强制具名工具，`capabilities.reasoningEffort` 决定是否允许
发送 `params.thinkingLevel`。这些字段只记录协议能力，不包含供应商名称、地址或密钥。主路由与每个
fallback 在执行前分别读取自身能力，不能把主端点的结构化请求形状直接复用到能力不同的备用端点。

---

## 12.5 密钥管理 `[必须]`

- **来源**：LLM API Key、MC 正版账号凭据、Web 管理员密码——**只经环境变量/密钥文件/密钥管理服务**注入，**绝不入库明文、绝不进 UI、绝不进日志**（08/11 呼应）。
- **模型密钥边界**：LLM Key 仅由控制面的 Model Gateway 读取，绝不下发 Player Runtime。Runtime 只使用内部模型协议。
- **Minecraft 凭据边界**：默认 offline 无令牌；Microsoft 模式由对应 Runtime 使用每玩家隔离的 `profilesFolder` 缓存。缓存目录必须限制文件权限、支持删除/重新授权，并且不经 UI 返回令牌内容。
- **Web 凭据边界**：管理员密码保存在被 Git 忽略的 `.env`；控制面只保留随机盐 scrypt
  摘要。随机会话 Token 通过 HttpOnly Cookie 下发，服务端只存 Token 哈希；CSRF 只保存在
  页面内存。会话不入库，控制面重启或密码轮换后需要重新登录。
- **脱敏**：日志/审计/遥测对密钥与敏感字段自动脱敏（16 日志规范）。
- **轮换**：支持密钥轮换（改配置/重启相关组件）；正版 token 自动刷新（10.8）。
- **多端点凭据**：按 `endpointId` 分别配置并绑定四类 adapter（08）。

---

## 12.6 数据边界与隐私

- **玩家对话**：是否持久化可配（`persistPlayerChat`，默认关或脱敏），遵循部署者隐私要求。
- **知识来源许可**：包内策展文档以 frontmatter 携带来源/许可元数据（07.8），不代分发受限内容。
- **删除权**：删除玩家可选「保留/清除」其数据（记忆/日志/检查点）。06.7 的导出契约属于接口基础，不代表当前已有面向使用者的迁移或备份命令。
- **一致快照基础**：当前 SQLite 存储层可通过写队列执行 `VACUUM INTO` 生成一致快照；该底层能力不等于已交付备份产品流程。不能在 WAL 写入期间直接复制数据库主文件并宣称备份有效。
- **尚未闭环**：当前没有完整的用户级备份/恢复 CLI、操作手册、版本兼容校验或恢复演练证据。Docker PostgreSQL 的 `pg_dump`/托管备份也仍是规划项；在这些工作完成前不得宣称备份恢复已交付。

---

## 12.7 一致性与故障

- **SQLite WAL + 事务**：并发读 + 串行写；崩溃后自动恢复到一致点。
- **当前事务边界**：检查点插入与旧版本淘汰、决策追踪插入与 200 条淘汰分别使用事务；目标、journal 与检查点尚未跨仓储原子提交。
- **当前多版本边界**：检查点默认保留最近 5 份，但只读取最新一份；最新版本损坏或 schema 不匹配时告警并冷启动。自动尝试更早版本、检查点载荷迁移和 schema 迁移前自动备份仍待实现。
- **事件循环边界**：写队列保证写入顺序与故障隔离，不代表磁盘操作已离开主线程。当前读写都必须受容量与查询上限约束，并纳入事件循环延迟测试；不得把 Promise 返回值表述成“不会阻塞主线”。

## 12.8 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 长期记忆/向量/检查点存取 | 记忆 | 06 |
| 包内语料与运行时内存索引 | 知识库 | 07 |
| 配置热更/路由 | 认知/模型层/Web | 03/08/11 |
| 迁移/schema 版本 | 工程规范 | 16 |
| 密钥注入/探针 | 部署 | 13 |
