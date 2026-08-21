# 10 · 库对接与适配（防腐层 · 抗上游更新）

> 你的明确要求：完善的库对接与适配，**确保机器人库（Mineflayer 等）更新后我们的代码不出问题**。本章定义防腐层（ACL）、稳定内部接口、版本矩阵与锁定、能力探测、契约测试守护，以及升级流程。

对应架构层：`02-architecture.md` 的 **L1 · MC Adapter (ACL)**。它是**唯一**允许 `import mineflayer` 及其插件的地方。

---

## 10.1 问题与策略

**问题**：Mineflayer / `minecraft-data` / pathfinder 等是活跃演进的第三方库，API 会变、行为会漂移、对 MC 版本的支持会更替。若业务代码直接依赖它们，一次升级可能引发大面积返工。

**策略（Anti-Corruption Layer + 契约测试 + 版本矩阵）：**
```
┌───────────────────────────────────────────────────────────┐
│  VoxMind 业务代码（perception/skills/cognition/...）        │
│    只依赖 → 稳定内部接口（IWorldSource/IActuator/...）       │
└───────────────────────────┬───────────────────────────────┘
                            │  (依赖倒置：业务依赖接口，不依赖实现)
┌───────────────────────────▼───────────────────────────────┐
│  L1 MC Adapter (ACL)  —— 唯一 import mineflayer 的边界      │
│   · 把上游易变 API 翻译为我们稳定的接口                     │
│   · 收敛版本差异、事件差异、行为差异                        │
│   · 重连、错误归一化、能力探测                              │
└───────────────────────────┬───────────────────────────────┘
                            │  import
┌───────────────────────────▼───────────────────────────────┐
│  mineflayer + plugins + minecraft-data（被锁定的具体版本）  │
└───────────────────────────────────────────────────────────┘
```
**可兑现承诺 `[必须]`：生产依赖保持精确锁定，未经契约与真实服务器测试的升级不能进入生产；升级影响优先收敛在 Adapter。** 若内部契约不足以表达新行为，允许走版本化契约变更与迁移，禁止承诺永远“业务零改动”。

---

## 10.2 稳定内部接口（Adapter 对上暴露的契约）

业务层只见这些**我们拥有、我们定义、我们承诺稳定**的接口：

```ts
// 只读世界状态流（喂给感知层 04）
interface IWorldSource {
  onState(cb: (batch: WorldStateBatch) => void): Unsub;   // 归一化状态批(位置/生命/背包/实体/方块…)
  onEvent(cb: (e: NormalizedMcEvent) => void): Unsub;     // 归一化事件(掉血/聊天/死亡/掉线…)
  view(): WorldSourceView;                                // 供 perception.query 的底层只读视图
}

interface WorldSourceView {
  self(): SelfState | null;
  inventory(): InventoryState | null;
  env(): EnvState | null;
  entities(): EntityObs[];
  blockAt(pos: Vec3): BlockObs | null;
  findBlocks(names: string[], opts: { maxDist: number; count: number }): BlockObs[];
  isChunkLoaded(pos: Vec3): boolean;
  pathProbe(to: Vec3, budgetMs: number): Promise<'reachable'|'unreachable'|'unknown'>;
  spatialContext(radius?: number): SpatialContext | null;
  inspectTarget(target: Vec3, kind: 'block'|'entity'|'position', entityId?: number): TargetInspection | null;
}

// 动作执行（供技能层 05）
interface IActuator {
  moveTo(goal: NavGoal, opts?): Promise<ActResult>;       // 封装 pathfinder
  surface(opts?): Promise<ActResult>;                     // 原生跳跃控制上浮，不经过 pathfinder
  collectBlock(pos: Vec3, opts?): Promise<ActResult>;     // 高阶采集单个方块；不可用时返回 unsupported
  dig(pos: Vec3, opts?): Promise<ActResult>;
  placeBlock(ref: PlaceRef): Promise<ActResult>;
  attack(entityId: number): Promise<ActResult>;
  activateEntity(entityId: number): Promise<ActResult>;
  useItem(opts?): Promise<ActResult>;
  equip(item: ItemSel, dest: EquipDest): Promise<ActResult>;
  craft(itemName: string, crafts: number, opts?: { craftingTable?: Vec3 }): Promise<ActResult>;
  smelt(...): Promise<ActResult>;
  openContainer(pos: Vec3): Promise<ContainerHandle>;
  dropItem(item: ItemSel, count?): Promise<ActResult>;
  activateBlock(pos: Vec3): Promise<ActResult>;
  stopAll(): Promise<void>;                                // 中断/急停（抢占用，05/03）
  // …覆盖技能所需的全部原语
}

interface IChatIO {
  say(text: string): Promise<ChatSendResult>;
  command(text: `/${string}`): Promise<ChatSendResult>;
  onMessage(cb): Unsub;
}

interface ILifecycle {
  connect(cfg: ServerConfig): Promise<void>;
  disconnect(): Promise<void>;
  onConnected(cb): Unsub; onKicked(cb): Unsub; onEnd(cb): Unsub; onError(cb): Unsub;
  status(): ConnStatus;
}

interface ICapabilities { has(feature: McFeature): boolean; mcVersion(): string; libVersions(): LibVersions; }
```

- **归一化类型（`WorldStateBatch`/`NormalizedMcEvent`/`ActResult`/`Vec3`…）由我们在 `core` 定义**，不复用 mineflayer 的类型（避免类型层面的耦合）。
- **连接可见性顺序**：spawn 就绪后先发布包含自身、背包和环境的首个完整
  `WorldStateBatch`，再通知 `onConnected`；后续才转入固定周期采样。恢复决策因此不会把
  “尚未采样”误作空背包或缺失世界事实。
- **`ActResult` 用 05 的结构化失败模型**（`server-rejected`/`unreachable`/`blocked`…），把上游异常翻译成业务语义。
- **合成次数语义**：`IActuator.craft` 的 `crafts` 是配方执行次数，单次产量由真实配方决定；面向 Agent 的 `craft.item(item, count)` 在技能层把目标产物数换算为 `ceil(count / 单次产量)`。
- **急停 `stopAll`**：支撑 03 的抢占与 05 的中断，必须可靠。
- **专用上浮 `surface`**：持续设置 `jump` 控制状态，观测到氧气恢复后成功返回；超时、取消、断线或异常退出时必须在 `finally` 路径释放控制键。该动作不调用 pathfinder，避免把溺水错误映射为水平撤离。
- **原子交互**：`activateBlock` / `activateEntity` 直接封装 Mineflayer 原生交互，只负责指定目标的一次动作。目标选择、靠近和后续计划留给 Agent；目标消失与超距等条件以结构化失败回报。

---

## 10.3 插件封装（收敛在 Adapter 内）

pathfinder、pvp、collectblock、tool、auto-eat、armor-manager 等均按**独立候选能力**管理，维护者和发布节奏不同。它们只能在 Adapter 内加载与封装，业务层通过 `IActuator` 间接使用（05.4）：

- 插件的**注入、配置、事件**都在 Adapter；插件升级/替换只影响 Adapter 内部实现。
- 若插件停止维护或不兼容 → 优先回退 Mineflayer 原生 API，再评估自研或替代插件；能力不可用时明确返回 `unsupported`。
- Adapter 为动作提供超时、尽力取消、执行后核验与错误归一化。第三方库不支持真正取消时，不能谎称 `AbortSignal` 已撤销服务器副作用。

`mineflayer-collectblock 1.6.0` 已作为精确依赖接入，`mineflayer-tool 1.2.0` 随其进入锁图。Adapter 仅在 collectblock、tool 与 pathfinder 均成功加载后暴露 `collect-block` 能力；`collectBlock(pos)` 每次只采集一个方块，取消时调用 `cancelTask()`，并把缺失依赖、缺少工具和背包已满分别归一为 `unsupported`、工具前置失败和 `inventory-full`。上游独立 Movements 被禁用，统一复用 Adapter 的安全 pathfinder 配置。技能层只在非创造模式且合格工具唯一时采用该路径，避免上游按速度改用高价值工具；`unsupported` 自动回退 `moveTo + dig`，Promise 完成仍须背包增量核验。

上述接入已通过离线类型检查和契约测试。2026-08-20 的真实 1.21.1 服务器 F-07 仍只通过 F-06 背书 pathfinder，collectblock/tool 因缺少独立真服场景保持 SKIP；因此包含它们的组合仍登记为 `candidate`，生产验证状态没有提升。后续优先补齐复杂地形、背包满、工具损坏、抢占取消与事件循环延迟，再评估 armor-manager；PVP 与远程弹道最后处理。

其中 pathfinder 与保命通路共享单线程事件循环，是插件中唯一直接威胁主线程实时性的，其计算预算与阻塞控制单列为强制约束（10.3.1）。

### 10.3.1 寻路计算预算与阻塞控制 `[必须]`

pathfinder 的路径生成器可能在单次 tick 内阻塞事件循环（00 章 F-06），仅靠「必须实测」不构成工程对策，故明确以下机制：

- **分帧/预算参数 `[必须]`**：Adapter 注入 pathfinder 时必须配置其分帧参数（`thinkTimeout`/`tickTimeout` 一类的单 tick 计算预算），默认上限：**单 tick 寻路计算 ≤ 40ms、单次规划总预算 ≤ 5s**；该值由 2026-08-20 ARM 真机 F-06 从 2s 校准到 5s，32 格可达目标耗时 27.5s、事件循环 p99=13.4ms，仍低于 100ms 验收线。后续变更必须继续把实测结果写入版本矩阵备注（10.4）。
- **`pathProbe` 的落地机制**：04.5 的 `pathProbe(to, budgetMs)` 按 `tickTimeout` 逐片推进 `getPathFromTo` 生成器，并在片间让出事件循环；成功/无路返回确定结果，总预算耗尽或目标区块尚未加载时返回 `unknown`。禁止用只取首片的 `getPathTo` 把长于单片预算的可达路径误报为未知，也禁止为了填一个快照同步计算完整长距离路径。会改变持久测试玩家位置的探针必须在结束前复位，并把复位结果计入判定，避免多轮测试互相污染。
- **局部观察预算**：`spatialContext` 把半径强制裁剪到 1–4 格，只采样脚边有限方块；`inspectTarget` 的视线检查限制在 64 格内。两者都不启动寻路、不复制区块，也不等待模型。真实方块碰撞与视线优先使用 Mineflayer 的状态化 `shapes` / `canSeeBlock`，实体/位置射线不足时返回 `unknown`。
- **worker_threads 离线寻路 `[可选]`**：登记为候选方案；需先评估世界/区块数据传入 worker 的序列化成本，仅当分帧参数实测仍无法满足 F-06「事件循环延迟达标」时启用。
- **F-06 不达标的降级路径 `[必须]`**：限制单次 `nav.goto` 目标距离；长途导航拆为短距分段（每段重算路径、段间让出事件循环）；必要时关闭挖掘/搭路等高成本寻路特性。00 章插件政策的回退清单中 pathfinder 条目即指向本节的分段/限距降级。
- **与卡死检测的关系**：09.4 「事件循环延迟」信号是事后兜底，事前预防依赖本节的预算机制；两者共同保障反射通路的实时性（02.8）。

---

## 10.4 版本矩阵与锁定 `[必须]`

维护一张**受支持版本矩阵**，作为「哪些版本组合经过验证」的单一事实来源：

```jsonc
// support-matrix.json（示意）
{
  "target": { "mcVersion": "1.21.1" },
  "verified": [
    { "mineflayer": "x.y.z", "minecraft-data": "a.b.c",
      "pathfinder": "…", "pvp": "…", "collectblock": "…",
      "status": "verified", "verifiedAt": "2026-…", "notes": "契约测试全绿" }
  ],
  "candidate": [ /* 待验证的升级组合 */ ],
  "blocked":   [ /* 已知不兼容组合 + 原因 */ ]
}
```
- **锁定**：`package.json` 用**精确版本**（非 `^`/`~`）+ lockfile 提交；生产只用矩阵中 `verified` 组合。
- **单一入口**：所有上游库版本经 Adapter 包声明，业务包**不得**直接依赖它们（CI 用依赖检查强制，见 16）。
- **MC 版本对齐**：`minecraft-data` 必须与目标 MC 1.21.1 匹配；KB 的 `mcVersion`（07）与此对齐。

> 注：Mineflayer 对具体 MC 版本的支持随其发布演进；**以实现阶段实测为准**，并把通过契约测试的组合登记为 `verified`。矩阵即「我们敢用的组合」。

### 10.4.1 2026-07-26 观察基线

- Mineflayer npm `4.37.1`，要求 Node.js `>=22`；官方 README 声明覆盖 1.21.1。
- `minecraft-data` npm `3.111.0`。
- pathfinder、collectblock、pvp、tool、auto-eat、armor-manager 的观察版本与维护状态见 00 章。
- 当前 `mineflayer 4.37.1 + minecraft-data 3.111.0 + mineflayer-pathfinder 2.4.5` 已由真实 1.21.1 服务器探针登记为 `verified`；collectblock/tool 组合已接入但仍为 `candidate`，其他插件保持未引入。详情、证据与日期以 `packages/mc-adapter/support-matrix.json` 为唯一事实源。
- lockfile 可以固定第三方包的传递依赖；`package.json` 不必复制锁定所有传递依赖，但顶层生产依赖禁止使用无界范围。

---

## 10.5 能力探测（Capability Detection）

不同库/版本/服务器能力有差异，用**特性探测**而非**版本号硬判断**来适配：
```ts
capabilities.has('offhand');        // 副手
capabilities.has('collect-block');  // collectblock/tool/pathfinder 均已加载
capabilities.has('recipe-book');    // 配方书合成
capabilities.has('villager-trade'); // 交易
capabilities.mcVersion();           // 运行时实际版本
```
- Adapter 在连接后探测服务器/协议能力，暴露 `ICapabilities`；技能/决策据此走可用路径或降级（如无某 API 则用替代原语）。
- 探测结果进世界模型 meta 与日志，便于诊断「为何某能力不可用」。

---

## 10.6 契约测试：守护「升级不破坏」的核心机制 `[必须]`

这是你的要求能否兑现的**关键工程保障**。分两层：

### 10.6.1 Adapter 契约测试（对上：接口不变）
- 针对 `IWorldSource/IActuator/IChatIO/ILifecycle` 编写**契约测试套件**：给定操作，断言**我们承诺的行为**（返回结构、失败分类、超时、可中断、事件语义）。
- 升级上游后跑这套测试：**全绿 = 对业务无破坏**；有红 = 只在 Adapter 内修复，直至绿。业务代码始终不动。

### 10.6.2 端到端冒烟（对下：真的能玩）
- CI 或开发者提供 `TEST_MC_HOST/PORT` 指向一台预配置的真实 1.21.1 测试服务器，Adapter 只负责连接并跑关键路径冒烟：
  - 连接/重连/断开；移动到点；安全水域上浮并恢复氧气；挖一个方块；合成一件物品；攻击一个实体；聊天收发；开箱存取；在栅栏/开放栅栏门等状态化碰撞场景复核 `spatialContext`；在有/无遮挡和范围内/外目标上复核 `inspectTarget`。
- 断言这些**真实交互**成功。这能抓到「契约没变但上游行为漂移」的隐蔽回归。
- `surface` 的 Fake/单元/契约路径已覆盖；真实服务器必须等待安全自然场景复验，不得为验收故意制造溺水，也不得在完成前标记为真服通过。
- 录制真实状态流用于 04 的回放测试（离线回归，省去每次起服务器）。

### 10.6.3 假实现（对业务：可离线测）
- Adapter 提供 **FakeAdapter**（可编排世界状态/事件/失败），让 perception/skills/cognition 的测试**无需真实 MC**即可跑，快且稳定。
- 三者结合：业务用 Fake 快测；Adapter 用契约测真；升级用 E2E 冒烟守护。

---

## 10.7 升级流程（Runbook）`[必须]`

上游发新版时的标准动作，保证「可控升级、随时回退」：
```
1. 在 candidate 分支把某库升到候选版本（只动 mc-adapter 的依赖）
2. 跑 Adapter 契约测试(10.6.1) + E2E 冒烟(10.6.2)
   · 全绿 → 记入 support-matrix.verified，合并；业务零改动
   · 有红 → 仅在 Adapter 内适配修复；反复直至全绿；若无法兼容 → 记 blocked + 原因，暂不升级
3. 自动化依赖 PR（Renovate/Dependabot）默认**只对 mc-adapter** 开 PR，且**必须通过契约+冒烟**才允许合并（CI 门禁，16）
4. 发布：仅发布 verified 组合；lockfile 固化
5. 回退：矩阵保留上一 verified 组合，一键回退
```
- **门禁**：契约测试 + E2E 冒烟是**合并的硬门槛**；未过不得升级（防止「升级即事故」）。
- **变更记录**：每次升级在矩阵与 CHANGELOG 记录版本、结果、适配点，可追溯。

---

## 10.8 重连与连接韧性（Adapter 侧）

> 本节只覆盖 Adapter 这一层的**短周期**重连。它耗尽后由 Runtime 的连接监督器接管长周期重试
> （固定 30/60/120/300 秒阶梯、不放弃、掉线期间挂起认知），见 09.2.1。两层职责不重叠：
> Adapter 负责「抖动立刻接回」，Runtime 负责「服务器长时间不在也能等到它回来」。

- **自动重连**：掉线/被踢/超时 → 指数退避重连（上限、抖动）；重连成功后重建会话，通知感知层重建世界模型（04），发 `connection.restored` 事件。当前默认策略：最多 6 次尝试、基础延迟 1 秒、单次延迟上限 30 秒，可经 `reconnect` 选项关闭或调整；手动 `disconnect` 不重连。
- **鉴权**：默认 `offline`；可选 Microsoft 设备码登录。令牌缓存使用每玩家隔离且权限受限的 `profilesFolder`，鉴权失败归一化并告警，不无限重试。
- **协议错误归一化**：底层协议/序列化错误 → `adapter-error`，交 09 恢复阶梯（严重则重启 Runtime）。
- **心跳与 keep-alive**：维持连接活性；异常静默 → 判定掉线走重连。
- **聊天与命令**：普通消息经 `IChatIO` 发送；以 `/` 开头的服务器命令还必须通过认知层 `allowServerCommands` 总闸门（默认关闭）。开启后 VoxMind 不增加逐命令白名单，命令成功与否由服务器权限、反馈消息和后续世界状态共同判定并审计。

---

## 10.9 面向未来：多后端可能性

抽象刻意不与 Mineflayer 绑死：
- `IWorldSource/IActuator` 是**面向能力**的，理论上可由其他实现满足（如未来换用别的客户端库，或接入不同接入方式）。首期只实现 Mineflayer 后端，但架构不排斥替换。
- 这进一步降低「押注单一上游库」的长期风险。

## 10.10 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 状态流/事件 → 世界模型 | 感知 | 04 |
| 动作原语 ← 技能 | 技能 | 05 |
| `minecraft-data`/KB 版本对齐 | 知识库 | 07 |
| 重连/协议错误 → 恢复阶梯 | 稳定性 | 09 |
| 依赖锁定/契约门禁/CI | 工程规范 | 16 |
| 鉴权配置 | 配置/部署 | 12/13 |
