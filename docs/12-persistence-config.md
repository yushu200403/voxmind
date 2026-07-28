# 12 · 持久化与配置

> Runtime 是可重建进程而非严格无状态服务。本章定义本地 SQLite、Docker PostgreSQL、数据 Schema、配置与密钥边界；项目明确不使用 Redis。

对应架构层：`02-architecture.md` 的 **L0 · Persistence / Config**。

---

## 12.1 存储选型原则

| 需求 | 选型 `[建议]` | 理由 |
|------|--------------|------|
| 每玩家数据（所有部署形态） | **SQLite**（WAL 模式，含 FTS5） | 零额外服务、适合单机；随玩家数据目录/卷隔离与迁移（12.1.1） |
| 控制面共享数据 | 本地=**SQLite**；Docker=**PostgreSQL（必需）** | Compose 同步部署；共享表强制 `player_id` 隔离 |
| 长期记忆检索 | FTS + 结构化过滤为默认；向量为可选增强（启用前提 = embedding 路由已配置且通过 6.3.3 测试，08） | 避免把跨平台原生向量扩展变成基础运行前提 |
| 全文检索（07 KB） | **SQLite FTS5** 或纯 JS 倒排（MiniSearch；不用 lunr——已约 6 年未发布） | 本地、无服务依赖；中文须构建期预分词（07.4.1） |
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
- **KB 为只读产物**：知识库是只读 SQLite FTS5 产物，随发行包/镜像分发（07），不参与上述引擎选择。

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
- 具体实现：SQLite 使用成熟同步驱动，包装在异步接口之后，并由持久化工作线程串行访问，避免同步磁盘 I/O 阻塞玩家事件循环；PostgreSQL 使用异步驱动直连（连接池）。接口必须异步的理由：工作线程与连接池都只能异步对外提供服务，同步驱动可包装为异步，反向不可能。两者共享仓储契约与迁移语义，测试另有 InMemory/Fake 实现。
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
goal_nodes(id, parent_id, kind, desc, success_criteria, status, attempts, last_error, ord, ts)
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
1. 代码内置默认（defaults.ts，全项）
2. 全局配置文件（config/global.{json,yaml}）
3. 环境变量（VOXMIND_*，含密钥，容器友好）
4. 每玩家配置（players/:id/config，DB）
5. 运行时热更（控制面 PATCH，08 路由/12 参数）
```
- **单一 schema（zod）**：全部配置有类型 schema，启动/热更时校验；非法配置**拒绝**并保留旧值 + 告警（不让坏配置搞垮 Runtime）。
- **强类型访问**：`config.get('model.routes')` 返回类型化值；禁止散落的 `process.env` 直读（集中在 `config` 包）。

### 12.4.2 关键配置项（节选）
```jsonc
{
  "server": { "host": "…", "port": 25565, "auth": "offline", "username": "…", "version": "1.21.1" },
  "player": { "mode": "autonomous|assistant", "owners": ["Steve"],   // 可指挥该 AI 的玩家名单(3.12.1)
              "persona": {...}, "lang": "zh-CN",
              "serverPolicy": { "attackHz": null, "chatIntervalMs": null },
              "aggressiveness": 0.4, "nightPolicy": "return-home" },
  "model": { "routes": { /* 08.3 */ }, "budgets": { "perPlayerPerHourUsd": 2.0 }, "timeoutMs": 60000 },
  "gatekeeper": { "bufferMaxEvents": 8, "bufferMaxSec": 45, "tier2Enabled": true, "sameTypeCooldownMs": 1500 },
  "memory": { "reflectEverySec": 600, "maxLongTermMB": 512, "persistPlayerChat": false },
  "knowledge": { "onlineFallback": true, "offlineOnly": false },
  "reliability": { "checkpointEverySec": 60, "healthRestartHours": null, "maxRestartsPer10min": 5 },
  "telemetry": { "logLevel": "info", "retentionDays": 7, "decisionTraceLimitPerPlayer": 200 }
}
```
- `decisionTraceLimitPerPlayer` 在当前产品要求中固定为 200，配置 schema 拒绝其他值，避免不同部署产生不可预测行为。
- `serverPolicy` 的频率限制默认关闭；部署者可按目标服务器规则显式填写。
- **热更范围**：路由、预算、节流、语言、人设、`player.owners`、gatekeeper 阈值等可热更；连接/存储类需重启生效（明确标注）。
- **每玩家覆盖**：任意项可在玩家级覆盖全局。

---

## 12.5 密钥管理 `[必须]`

- **来源**：LLM API Key、MC 正版账号凭据、Web 部署的会话密钥——**只经环境变量/密钥文件/密钥管理服务**注入，**绝不入库明文、绝不进 UI、绝不进日志**（08/11 呼应）。
- **模型密钥边界**：LLM Key 仅由控制面的 Model Gateway 读取，绝不下发 Player Runtime。Runtime 只使用内部模型协议。
- **Minecraft 凭据边界**：默认 offline 无令牌；Microsoft 模式由对应 Runtime 使用每玩家隔离的 `profilesFolder` 缓存。缓存目录必须限制文件权限、支持删除/重新授权，并且不经 UI 返回令牌内容。
- **脱敏**：日志/审计/遥测对密钥与敏感字段自动脱敏（16 日志规范）。
- **轮换**：支持密钥轮换（改配置/重启相关组件）；正版 token 自动刷新（10.8）。
- **多端点凭据**：按 `endpointId` 分别配置并绑定四类 adapter（08）。

---

## 12.6 数据边界与隐私

- **玩家对话**：是否持久化可配（`persistPlayerChat`，默认关或脱敏），遵循部署者隐私要求。
- **知识来源许可**：KB 产物携带来源/许可元数据（07.8），不代分发受限内容。
- **删除权**：删除玩家可选「保留/清除」其数据（记忆/日志/检查点）；提供导出（06.7 `export()`）便于迁移与备份。
- **备份**：SQLite 使用在线备份 API 生成一致快照；Docker PostgreSQL 使用 `pg_dump`/托管备份与恢复演练。不能在 WAL 写入期间直接复制数据库主文件并宣称备份有效。

---

## 12.7 一致性与故障

- **SQLite WAL + 事务**：并发读 + 串行写；崩溃后自动恢复到一致点。
- **事务写**：检查点、目标/journal 游标和追踪淘汰使用数据库事务；配置文件快照才使用临时文件 + 原子替换。
- **多版本回滚**：检查点保留最近 N 份；schema 迁移前自动备份。
- **写队列不阻塞主线**：记忆/日志写异步批量（06.6/09），有背压与上限。

## 12.8 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 长期记忆/向量/检查点存取 | 记忆 | 06 |
| KB 索引/缓存产物 | 知识库 | 07 |
| 配置热更/路由 | 认知/模型层/Web | 03/08/11 |
| 迁移/schema 版本 | 工程规范 | 16 |
| 密钥注入/探针 | 部署 | 13 |
