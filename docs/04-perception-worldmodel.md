# 04 · 感知与世界模型（符号化）

> 决策已确认为**纯符号化**（不引入截图/多模态）。本章定义：如何把 Mineflayer 的原始状态流转化为进程内共享的 **World Model（黑板）**，如何降采样避免事件风暴，以及如何为不同 Agent 生成 **Token 友好的裁剪快照**。

对应架构层：`02-architecture.md` 的 **L4 感知与世界模型**。上游是 L1 MC Adapter（10），下游服务 L7 认知（03）与 L5 记忆（06）。

---

## 4.1 职责与边界

| 做 | 不做 |
|----|------|
| 消费 Adapter 归一化的状态流，维护**一致的世界信念（belief）** | 不直接依赖 `mineflayer`（只依赖 `IWorldSource` 接口，见 10） |
| 把低层高频信号**聚合/降采样**为**语义事件** | 不做决策（决策在 03） |
| 提供**只读查询**（`perception.query`）与**裁剪快照**（`SnapshotProjector`） | 不执行动作（动作在 05） |
| 维护**空间记忆的短时缓冲**（近期地标/资源点，长期沉淀交 06） | 不做像素/视觉识别（本期非目标） |

**核心原则：世界模型是「信念」，不是「真相」。** MC 客户端只能感知**已加载区块**内、**视距/可见**范围的信息；模型须显式区分「已知 / 过期 / 未知」，决策据此谨慎行事（例如「上次见到的箱子可能已被破坏」）。

---

## 4.2 World Model（黑板）数据结构

进程内单例，被所有 Agent 只读共享（写入仅由感知层进行，保证一致性）。分区组织：

```ts
interface WorldModel {
  self: SelfState;            // 自身
  spatial: SpatialIndex;      // 空间：方块/实体的空间索引
  inventory: InventoryState;  // 背包/装备/光标
  environment: EnvState;      // 时间/天气/维度/难度
  social: SocialState;        // 附近玩家/队友/对话上下文
  landmarks: LandmarkStore;   // 短时地标缓冲(营地/箱子/矿点/工作站)
  meta: BeliefMeta;           // 每类信息的新鲜度/来源/置信
}
```

### 4.2.1 SelfState（自身）
```ts
interface SelfState {
  position: Vec3; velocity: Vec3; yaw: number; pitch: number;
  health: number; food: number; saturation: number; air: number;   // 氧气 0–300，300 为满氧
  xpLevel: number; onGround: boolean; inWater: boolean; inLava: boolean;
  effects: StatusEffect[];         // 药水/负面效果
  gameMode: 'survival'|'creative'|'adventure'|'spectator';
  isSleeping: boolean; isEating: boolean;
  dimension: 'overworld'|'the_nether'|'the_end';
}
```

### 4.2.2 SpatialIndex（空间索引）
- **实体**：直接基于 Mineflayer 当前实体表建立有界派生视图（类型、位置、距离、朝向、可见装备等）。敌对性、目标对象和“是否瞄准自己”只有在数据足够时才推断，并附 `unknown/inferred` 标记。
- **方块**：**不缓存整个世界**（内存爆炸）。按需查询 + 维护**兴趣点缓存**：
  - 最近可见的资源方块（矿石、树、水源、作物成熟度）；
  - 危险方块（岩浆、仙人掌、火、下界传送门框、掉落缺口）；
  - 交互方块（工作台、熔炉、箱子、床、酿造台、附魔台、铁砧）。
- 不复制 Mineflayer 的完整区块缓存，也不首期自建八叉树。使用 Mineflayer 的区块/方块查询作为事实源，只维护有容量上限的兴趣点索引与 LRU；索引命中后仍用实时 `blockAt` 复核。
- **局部空间可供性**：按需在脚边 1–4 格内有限采样，报告立足方块、脚/头净空、东南西北一步范围内的平移/上一步/下一步通行性，以及岩浆、火、仙人掌等确定的近邻伤害方块。未加载格使结果标为不完整，不猜测未知地形；这只是即时局部事实，不替代寻路器。
- **指定目标检查**：把目标存在性、视线、距离与当前交互距离分别返回。方块目标使用 Mineflayer 真实碰撞盒与视线检查，实体目标优先按实时 `entityId` 解析位置；路径是否可达仍由单独的 `pathProbe` 回答。

### 4.2.3 EnvState（环境）
时间（tick→白天/黄昏/夜晚/黎明）、天气、维度、生物群系和可读取的局部光照。月相、区域难度等无法稳定取得的字段必须允许 `unknown`，不得用默认值伪装成观测事实。

### 4.2.4 LandmarkStore（地标短时缓冲）
运行中发现的关键位置（出生点、床、主营地、各类工作站、已探明矿脉、村庄、结构、传送门）。**短时**保存在世界模型，**周期性沉淀**为长期**语义记忆**（06），即使区块卸载/重启也不遗忘「我家在哪」。

### 4.2.5 BeliefMeta（信念元数据）`[必须]`
每个关键条目附带：
```ts
interface Belief<T> { value: T; observedAt: number; source: 'live'|'cached'|'inferred'|'memory'; staleAfterMs: number; }
```
决策层据此知道信息**多旧、多可信**，避免「用过期信念行动」。

---

## 4.3 从原始流到语义事件：降采样与聚合

Mineflayer 会高频触发底层事件（`physicsTick`、`move`、`entityMoved`…）。**绝不**把这些直接灌进 Event Bus，否则事件风暴淹没决策、烧掉算力。感知层充当**过滤与升维器**：

```
原始高频信号(每 tick, ~20Hz) ──▶ [感知聚合器] ──▶ 低频语义事件(按需)
  · move/position         ──更新黑板；到达/受阻由导航技能按移动意图判定
  · health 变化           ──阈值/去抖──▶ 'health.drop' / 'health.criticalDrop'
  · inWater + air         ──阈值沿────▶ 'danger.drowning'
  · entity spawn/move     ──距离分级──▶ 'mob.hostileNear'(进入/跨级) / 'mob.leftArea'
  · time tick             ──跨阈值──▶ 'time.nightFalling' / 'time.dawn'
  · self.gameMode         ──变化沿────▶ 'self.gameMode.changed'
  · inventory change      ──节流──▶ 'inventory.full' / 'inventory.itemGained'(合并)
  · chat packet           ──直通(低频)──▶ 'chat.message'
```

**聚合规则 `[必须]`：**
- **距离分级与滞回**：默认 32 格开始观测、20 格危险、12 格紧急、超过 40 格解除，跨级使用 3 格滞回；同一实体在同一距离等级内移动不重复发语义事件。
- **溺水沿**：仅在水中氧气从安全区进入默认 `<180/300` 时发一次 `perception.danger.drowning`；氧气恢复到阈值后重新武装。阈值可配为 `1–299`，持续低氧不逐批刷事件。
- **阈值化（threshold）**：连续量（生命/饥饿/光照）跨越阈值才发事件，而非每次微变。
- **状态跃迁（edge-triggered）**：只在状态**变化沿**发事件（白天→夜晚、survival→adventure），首次观测只建立基线，不在持续态反复发。
- **空间进出（enter/leave）**：实体进入观测范围、跨越危险等级或离开解除半径时发事件。
- **背压保护**：聚合器有速率上限；超限时合并为「摘要事件」（如「周围出现 5 个敌对生物」）。

聚合后事件才进 Event Bus → Gatekeeper → 态势调度器（03）。感知层只处理实体级距离沿与全局背压；
3/6 只敌对数量阈值、整波威胁归并、P1/P2/P3 时间窗与调用额度由认知层负责，避免两层重复节流。
**这是控制 LLM 调用频率的第一道物理闸**，与 Gatekeeper 和态势调度共同构成成本护栏。

---

## 4.4 快照投影（Snapshot Projector）——Token 友好

不同 Agent 需要世界的不同**切片**。投影器把庞大的世界模型裁剪成**紧凑、结构化、Token 可控**的快照。

### 4.4.1 投影原则
- **相关性裁剪**：只投影与「当前目标 + 当前事件」相关的信息（如战斗决策不需要作物成熟度）。
- **预算感知**：快照有 Token 预算；超预算时按优先级丢弃（威胁 > 自身状态 > 局部空间 > 目标相关资源 > 背包 > 地标 > 环境 > 远处细节）。
- **人类可读的紧凑表达**：用自然语言化的结构（LLM 友好）而非原始坐标海洋。
- **显式新鲜度**：过期信息标注「(可能已过期)」。
- **确定性**：同一世界状态 + 同一投影配置 → 同一快照（可测试、可缓存）。

### 4.4.2 快照示例（主决策用）
```jsonc
{
  "self": { "hp": "14/20", "food": "9/20", "pos": "[124, 63, -88]", "dim": "overworld",
            "effects": [], "light": 7, "status": "站在草地上" },
  "spatialContext": { "stance": "grounded", "supportBlock": { "name": "grass_block" },
                      "bodyClearance": "yes", "exits": [ { "direction": "north", "step": "level", "safe": "yes" } ],
                      "hazards": [ { "kind": "lava", "distance": 2, "block": { "position": "[126,63,-88]" } } ], "complete": true },
  "time": "傍晚(将入夜, 约 1.5 分钟)", "weather": "晴",
  "threats": [ { "what": "僵尸", "dist": 11, "note": "正靠近", "aimingAtMe": false } ],
  "nearby": { "resources": [ { "what": "铁矿", "dist": 6, "pos": "[126,61,-90]" },
                             { "what": "橡木", "dist": 4, "count": "3 棵" } ],
              "stations": [ { "what": "工作台", "dist": 2 } ] },
  "inventory": { "summary": "圆石x23, 木镐x1(耐久 60%), 熟牛肉x2, 火把x4",
                 "hotbar": ["木镐","火把","熟牛肉","圆石"], "freeSlots": 12,
                 "armor": "无" },
  "landmarks": [ { "what": "主营地", "dist": 40, "dir": "西北" },
                 { "what": "床", "dist": 40 } ],
  "beliefsNote": "箱子内容为 3 分钟前记录, 可能已变。"
}
```

### 4.4.3 投影档位（Projection Profiles）
预置若干投影档，Agent/场景按需选择：

| 档位 | 用途 | 侧重 |
|------|------|------|
| `survival-decision` | 主决策通用 | 威胁 + 自身 + 脚边空间 + 目标相关资源 + 地标 + 时间 |
| `combat` | 战斗/撤退 | 威胁细节（血量、装备、朝向）+ 脚边可退方向与近邻危险 |
| `navigation` | 寻路/探索 | 脚边地形/障碍、地标、坐标、维度 |
| `crafting` | 合成/建造 | 背包、工作站、材料齐备度 |
| `gatekeeper-brief` | 预留的轻量投影 | 极简威胁摘要；当前 Tier2 未注入世界快照，只接收事件类型、截断载荷与当前任务 |
| `chat` | 对话 | 社交上下文 + 近期动作摘要（不含冗余空间数据） |

---

## 4.5 感知查询接口（`perception.query`）

主决策等 Agent 可在 Agent Loop 中**主动**追问细节（而非一次性塞爆上下文）：

```ts
interface IPerceptionQuery {
  self(): SelfState | null;
  env(): EnvState | null;
  blockAt(pos: Vec3): BlockRef | null;
  nearestBlock(filter: BlockFilter, maxDist?: number): BlockRef | null;
  blocksInRadius(filter: BlockFilter, r: number, limit?: number): BlockRef[];
  nearestEntity(filter: EntityFilter & { ids?: number[] }): EntityRef | null;
  hostilesNear(r: number): EntityRef[];
  pathProbe(to: Vec3, budgetMs: number): Promise<'reachable'|'unreachable'|'unknown'>;
  inventory(): InventoryState | null;
  hasItems(req: ItemReq[]): { ok: boolean; missing: ItemReq[] };
  landmark(kind: LandmarkKind): LandmarkRef | null;
  spatialContext(radius?: number): SpatialContext | null; // 半径强制 1–4
  inspectTarget(target: TargetQuery): TargetInspection | null;
  snapshot(profile: ProjectionProfile, tokenBudget?: number): Snapshot;
}
```
- 查询本身无游戏副作用；`blockAt` 与实体 `ids` 过滤只用于精确确认新鲜目标，不生成行动建议。`spatialContext` 只做有界方块采样，`inspectTarget` 分别返回 `targetExists`、`withinReach`、`lineOfSight` 与 `interactableNow`，三值字段允许 `unknown`，不得把信息不足伪装成否。
- 路径探测必须异步、带严格计算预算，并允许返回 `unknown`。禁止为了填一个快照而计算完整长距离路径。计算预算机制（pathfinder 分帧参数与阻塞控制，超预算立即返回 `unknown`）见 10.3.1。
- `hasItems` / `spatialContext` / `inspectTarget` / `pathProbe` 是互补的接地工具：分别回答材料、脚边几何、即时交互可供性和路线可达性，任何一个都不能替代另外三个。

### 4.5.1 查询与执行预检边界

感知查询只返回世界事实，不再额外包装通用动作建议。睡眠、采掘、放置、合成等固定前置条件由
对应技能的 `preconditions` 与执行后核验负责；生命危急、岩浆和溺水由认知层的本地反射处理，
其中有效水肺策略只可抑制高于硬紧急线的普通低氧沿。主决策仅在新鲜快照缺少必要字段、技能参数不明确或最近执行失败需要复核时调用
`perception.query` / `skills.precheck`，避免对同一事实产生重复工具往返。

---

## 4.6 世界模型的一致性与更新

- **单写者**：只有感知层写世界模型；Agent 只读。杜绝并发写竞态。
- **版本化批次更新**：感知层在单一事件循环中应用一个状态批次，并递增快照版本。这里不是数据库事务；跨多个 Mineflayer 事件无法承诺绝对原子，只能保证读者取得同一已提交版本。
- **区块加载感知**：显式跟踪哪些区块已加载；查询未加载区域返回「未知」而非 0/空。
- **死亡/重生/换维度**：这些跃迁会**重置**大部分空间信念（保留长期记忆中的地标坐标），并发对应语义事件。
- **掉线**：世界模型冻结并标记「stale」；重连后重建（10）。掉线期间认知循环被挂起，不用陈旧或空快照继续决策；重连由 Adapter 短周期退避与 Runtime 长周期监督器两层负责（09.2.1）。

---

## 4.7 性能与内存约束 `[必须]`

- 世界模型**内存上限**可配；空间索引与实体列表有容量上界（近处优先，远处淘汰）。
- 兴趣点/地标用 LRU；沉淀策略把重要地标写入长期记忆后可从内存淘汰。
- 快照生成走缓存：同一 tick 内、同一 profile 的快照复用。
- 聚合器与投影器均**无阻塞**：绝不在感知路径做重 I/O 或 LLM 调用。

---

## 4.8 测试策略

- **确定性回放**：录制 Adapter 状态流 → 回放 → 断言产生的语义事件与快照（快照测试）。
- **合成场景**：构造「僵尸从 32 格外逼近并跨越 20/12 格，再退到 40 格外」等脚本，验证进入、跨级、滞回和离开事件；另构造 3/6 只敌对生物验证认知层态势升级。
- **溺水场景**：构造氧气跨过默认/自定义阈值、持续低氧、恢复后再次下降的状态流，断言只在进入危险沿产生事件；认知层分别覆盖无策略上浮、水肺余量充足时抑制普通警报、到达硬紧急线仍上浮。
- **预算测试**：给定超大世界状态，验证快照仍在 Token 预算内且优先级正确。
- **空间测试**：构造平路、一步上坡、栅栏等高碰撞障碍、脚边火焰、视线遮挡、超距和实体消失，验证局部摘要与目标检查不混淆“被挡 / 超距 / 不存在 / 未知”。
- 与 09 的契约测试联动：Adapter 升级后回放同一录制流，确保语义层不回归。

---

## 4.9 对接清单

| 上游/下游 | 接口 | 章节 |
|-----------|------|------|
| 上游 Adapter | `IWorldSource`（状态流/事件） | 10 |
| 下游 认知 | `perception.query` / `snapshot()` / 语义事件 | 03 |
| 下游 记忆 | 地标/情节素材沉淀 | 06 |
| 下游 技能 | 执行前可行性校验（`pathProbe`/`hasItems`） | 05 |
