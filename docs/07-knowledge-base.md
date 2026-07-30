# 07 · 原版知识库与反幻觉接地

> 你的核心痛点：某些项目让 AI 去「造发电机」——而原版《我的世界》根本没有电。VoxMind 用**内置离线知识库 + 结构化事实 + 主动关键词检索 + 强制接地校验**根治此类幻觉。检索方式**由 AI 主动输入关键词查询获取结果**（非纯向量 RAG），并具备**联网兜底**。

对应架构层：`02-architecture.md` 的 **L5 · Knowledge Base**。服务对象是 03 的决策/研究 Agent 与 05 的技能。

---

## 7.1 设计目标

| 目标 | 手段 |
|------|------|
| **AI 知道原版有什么、没什么** | `minecraft-data` 作为版本化结构数据基线，并用目标服实测与策展数据补足；不把它夸大为完整玩法真值 |
| **AI 知道怎么做、按什么顺序** | Wiki/攻略语料的**离线全文索引** + 策展的**科技树/进程图** |
| **主动检索而非被动 RAG** | 提供 `kb.search(keywords)` 等**工具**，AI 自行发起查询、读结果、再决策 |
| **杜绝幻觉目标/配方** | 目标入栈、技能执行前的**强制接地校验（Grounding Guard）** |
| **可离线** | 全部内置本地；联网只作**兜底**，且结果回填缓存 |
| **可更新、可扩展** | 版本化数据管道；新增来源实现导入器即可 |

---

## 7.2 知识分层：结构化真值 + 非结构化攻略

VoxMind 的知识库刻意**双轨**：

```
┌───────────────────────────────────────────────┐
│  A. 结构化事实层（Versioned Facts）—— 可判定、可追溯│
│     来源: minecraft-data (1.21.1)               │
│     内容: items/blocks/entities/recipes/        │
│           foods/enchantments/biomes/effects...  │
│     （熔炼/燃料/标签等缺口由策展数据补充）        │
│     形态: 结构化表, 直接 API 查询, 无歧义         │
├───────────────────────────────────────────────┤
│  B. 非结构化攻略层（How-to / Strategy） —— 丰富   │
│     来源: Minecraft Wiki 语料(合规) + 策展文档   │
│     内容: 机制说明、流程攻略、刷怪/农场/通关策略  │
│     形态: 文档→分块→全文倒排索引(BM25), 关键词检索│
├───────────────────────────────────────────────┤
│  C. 派生层（Curated / Derived）                  │
│     · 科技树/进程图(Tech-Tree Graph)             │
│     · 目标→前置依赖→所需物品/装备 的可达性图     │
│     由 A(真值) + 策展规则 构建, 供规划接地         │
└───────────────────────────────────────────────┘
        ▲ 本地内置(离线)              ▲ 联网兜底(可选)
```

**为什么这么分：**
- 「X 是否存在 / X 怎么合成 / X 有多少耐久」先走 A 层。名称先解析为版本化 canonical id；无法解析时返回 `unknown/not-found`，而不是让模型自行补全。“发电机”在原版 id、别名和策展能力图中均不存在时，接地闸拒绝该目标。
- 「怎么找到下界要塞 / 怎么打末影龙 / 怎么造刷铁机」——这类**策略**走 B（全文检索攻略），供 AI 阅读理解。
- 「要通关需先做什么」——走 C（科技树），把攻略沉淀为**可机读的依赖图**，供规划器接地。

---

## 7.3 结构化事实层（A）：`minecraft-data`

- **数据源**：`minecraft-data`（prismarine 生态，Mineflayer 同源），锁定 1.21.1 对应版本（版本矩阵见 10）。**许可宽松**，可内置分发。
- **当前提供的真值**：物品、方块、实体分类/血量、合成配方（shaped/shapeless）、食物回复、工具挖掘（`harvestTools`）和生物群系；熔炼、燃料与中文名由版本化策展数据补齐。附魔和药水事实尚未暴露为知识工具。
- **实测缺口 `[必须]`**（minecraft-data 3.111.0 @ 1.21.1 实测）：**不含**熔炼/燃料（smelting/fuel）数据与方块标签（tags）；`recipes` 仅覆盖合成配方；`language` 仅含 `en_us`（无中文译名，见 14.4.3）。这些缺口由**版本化策展数据**（随 KB 产物分发、按 F-08 与目标服实测核验）补齐，不得假定上游提供。
- **查询工具（对 AI 暴露）**：
```ts
interface IStructuredKB {
  exists(name: string): { exists: boolean; canonical?: string; kind?: 'item'|'block'|'entity' };
  getItem(name: string): ItemFact | null;
  getBlock(name: string): BlockFact | null;           // 硬度/采集工具/掉落物/可挖掘性
  getRecipe(item: string): Recipe[] | null;          // 真实配方（供 craft.item 接地）
  getSmelting(item: string): SmeltFact | null;       // 数据来自策展补充层（minecraft-data 无此数据）
  whatCanCraftFrom(items: string[]): string[];       // 现有材料能合成什么
  requirementsFor(item: string, count?: number): MaterialTree; // 递归展开原料需求
  getMob(name: string): MobFact | null;              // 实体分类/血量
  getFood(name: string): FoodFact | null;
  getBiome(name: string): BiomeFact | null;
}
```
- `requirementsFor` 必须返回可选配方分支、工作站、数量、循环检测与未知项，不能假定所有配方只有一条路径。它为 `craft.toolchain` 提供候选物料图，最终仍由实时背包和工作站状态核验。

---

## 7.4 非结构化攻略层（B）：离线全文检索

**关键约束（你的要求）**：**AI 主动输入关键词查询 → 得到结果**，而非系统在背后做向量相似度自动召回。因此**主检索 = 关键词全文检索（BM25/FTS）**。

### 7.4.1 数据管道（构建期，离线，Node 实现）
```
原始来源(Wiki 导出/合规语料/策展 md)
  → 清洗(去模板/导航/许可样板) → 规范化(每主题一文档: 物品/机制/流程)
  → 分块(chunk, 语义边界: 小节/步骤) → 抽取元数据(标题/别名/标签/维度/进程阶段)
  → 建立倒排索引(BM25) + 关键词/别名词典(中英同义: “末影珍珠/ender pearl”)
  → 打包为只读产物 data/kb/*(索引 + 文档存储)
```
- **引擎**：本地全文检索（如 SQLite **FTS5**，或 MiniSearch 类纯 JS 倒排索引）。**纯 Node，无外部服务**，契合「可离线 + 一键包」。**不采用 lunr**（约 6 年未发布，其中文方案依赖原生编译分词器）。
- **中文分词 `[必须]`**：FTS5 默认 unicode61 分词器与 MiniSearch 默认分词均不切分中文，中文语料不分词则 BM25 检索整体失效。构建期与查询侧统一预分词：首选 Node ≥ 22 内置 `Intl.Segmenter('zh')`（纯 Node、零依赖），备选 FTS5 trigram（需评估索引体积）；07.11 黄金集必须含中文整句查询回归用例。
- **中英同义词典**：支持 AI 用中文或英文关键词命中（配合 14 i18n）。
- **可选向量增强 `[可选]`**：在关键词检索之上，**额外**提供一个「语义近义扩展」——但**默认主路径是关键词检索**，向量仅作为可选的「查得不好时的补充建议」，不喧宾夺主（尊重你「非纯向量 RAG」的定位）。

### 7.4.2 检索工具（对 AI 暴露）
```ts
interface IDocKB {
  search(keywords: string, opts?: { topK?: number; tags?: string[]; lang?: 'zh'|'en'|'auto' }): SearchHit[];
  // SearchHit = { docId, title, snippet, score, tags, source, updatedAt }
  read(docId: string, section?: string): DocContent;   // 读全文/某小节
  suggestKeywords(topic: string): string[];            // 关键词建议(帮 AI 换更好的词再查)
}
```
- **AI 的用法（Agent Loop 内）**：`search("下界要塞 定位")` → 看命中标题与摘要 → `read(docId)` 读细节 → 据此决策。这就是「像人一样查 Wiki」。
- **迭代检索**：查不到 → `suggestKeywords` 换词重查（研究 Agent 擅长此多步检索，见 03）。`suggestKeywords` 为**确定性实现**（同义词典 + 索引词项频率 + 前缀/编辑距离匹配，纯代码不走模型）。**终止条件 `[必须]`**：换词重查一次后仍无结果即返回「本地无资料」，转由联网兜底（7.7）或放弃，不得循环重查耗尽步数预算。

---

## 7.5 派生层（C）：科技树 / 进程图

把「通关」变成 AI 可规划的**目标依赖图**，从根上防止「臆造不存在的目标/走不通的路径」。

### 7.5.1 结构
```ts
interface TechNode {
  id: string;                       // 'iron_pickaxe' | 'nether_access' | 'defeat_dragon'
  kind: 'item'|'capability'|'milestone';
  requires: string[];               // 前置节点
  needsItems?: ItemReq[];           // 直接所需物品(来自 A 真值)
  gatedBy?: string[];               // 环境门槛(维度/结构/装备)
  hint?: string;                    // 指向 B 层攻略 docId(语料未覆盖时允许为空)
}
```
- `hint` 是**可选弱引用**：B 层语料未覆盖该主题时允许为空；指向的 docId 不存在时按无 hint 处理（跳过），不影响科技树本身的可用性。默认内置语料的覆盖承诺见 7.8.1。
- 科技图是**人工维护、机器校验**的版本化资产，不由模型或 Wiki 抓取结果自动生成。物品/方块节点可对照 `game-data` 校验；“进入下界”“击杀末影龙”等能力节点没有对应物品 id，必须由专门的可机读成功判据和真实服务器测试验证。
- **通关主干（默认目标）**：`木/石工具 → 铁装备+食物 → 钻石装备+附魔 → 下界通道 → 烈焰棒+末影珍珠 → 末影之眼 → 定位要塞 → 末地门户 → 击杀末影龙`。可扩展下界合金、信标等分支。

### 7.5.2 规划接地工具
```ts
interface ITechTree {
  pathTo(goal: string): TechNode[];              // 到目标的拓扑有序前置链
  nextAchievable(inventory, capabilities): TechNode[]; // 当前可推进的下一步(可达性)
  validateGoal(goal: string): { valid: boolean; reason?: string }; // 目标合法性
}
```
- 主决策设定/推进目标时，`pathTo`/`nextAchievable` 给出**已验证的**下一步，替代自由臆想（03.7 目标栈的来源）。

### 7.5.3 科技树资产规模与维护 `[必须]`
- **规模估算**：通关主干（7.5.1）节点约 **40–60 个**（item/capability/milestone 分列统计）；下界合金、信标等分支按需扩展，不计入主干承诺。
- **capability 节点交付三件套**：每个能力节点（如 `nether_access`、`defeat_dragon`）的交付物 =（TechNode 定义）+（可机读成功判据代码）+（真实测试服测试用例），判据实测通过后方可进入 KB 产物。排期见 17.2：M2 单列交付「科技树 v1（至铁器时代）」，M7 前置「科技树主干全量 + 判据实测」。
- **capabilities 进度态**：`nextAchievable(inventory, capabilities)` 的第二参数是**每玩家已达成能力节点的集合**，由目标栈 milestone 节点的完成态派生，随检查点持久化（03.7 / 6.5.1 / 12）；与 10.5 适配器特性探测 `capabilities.has(...)` 同名不同义，互不相干。
- **维护流程**：科技图随 `scripts/build-kb` 版本化（7.9）；变更走 PR 评审 + CI 机器校验——item/方块节点对照 A 层真值自动校验，capability 节点跑判据用例回归。

---

## 7.6 反幻觉接地闸（Grounding Guard）`[必须]`

**这是根治「造发电机」的强制机制**，横跨认知（03）、技能（05）、知识（07）：

```
决策产出目标/配方/物品名
        │
        ▼   guard(接地校验) —— 确定性代码，非 LLM
   ┌────────────────────────────────────────────┐
   │ 1. exists(name)? 物品/方块/实体是否真实存在  │─ 否 ─▶ 否决 + 反馈“X 在原版不存在，请改用已验证目标”
   │ 2. getRecipe/requirements 可得?              │─ 否 ─▶ 否决/降级
   │ 3. techTree.validateGoal / 可达性?           │─ 否 ─▶ 否决 + 给出 nextAchievable 建议
   │ 4. 前置资源/装备 preconditions(05) 满足?      │─ 否 ─▶ 回溯需求(requirementsFor)自动补子任务
   └────────────────────────────────────────────┘
        │ 通过
        ▼  允许进入目标栈 / 允许技能执行
```

- **闸在执行前**：目标入栈前、`craft/build` 技能启动前都过闸（03.14 / 05.8）。
- **反馈可学习**：被否决的幻觉连同「正确替代」写入短期上下文（甚至反思记忆），减少重犯。
- **系统提示强化**：各 Agent 系统提示明确「凡涉及存在性/配方/流程，先用 `kb.*` 核实，禁止凭记忆断言」（03.5）。三管齐下（提示约束 + 工具真值 + 执行前闸）。

---

## 7.7 联网兜底（Online Fallback）

本地不足时的**兜底**，非主路径（尊重「内置离线为主」）：

```ts
interface IWebResearch {
  search(query: string, opts?): WebHit[];   // 经受控搜索(可配置 Provider/自建)
  fetch(url: string): CleanText;            // 抓取并正文化
}
```
- **触发**：本地 `kb.search` 无满意结果，且 Agent 判断需要外部信息时，由**研究 Agent**（非主决策）调用（最小权限，03.2）。
- **隔离缓存**：抓取结果只进入带来源、抓取时间、目标版本和低置信标记的隔离缓存，不能直接进入权威事实层或科技图。只有通过来源许可、版本一致性和人工/规则校验后才能晋升。
- **合规护栏**：遵守 robots.txt、速率限制、超时；结果标注来源与置信度；可**全局关闭**（纯离线部署，见 13）。
- **降级**：无网/被限流 → 返回「无外部结论」，决策回退到本地已知，绝不卡死。

---

## 7.8 数据来源与合规 `[必须]`

| 来源 | 用途 | 许可/合规处理 |
|------|------|---------------|
| `minecraft-data` | A 层真值 | 开源、许可宽松，可内置分发 |
| Minecraft Wiki | B 层攻略 | 构建时重新核验具体站点、具体页面与当时许可；保留来源、作者、许可和版本元数据；未核验不得内置分发 |
| mcmod.cn | 原版条目的可选在线查询来源 | 仅查询明确属于原版 1.21.1 的内容；默认不抓取、不镜像、不内置模组资料 |
| 用户自备语料 | 可替换/补充 | 由部署者负责其合规 |

**合规策略：**
- **默认内置**仅打包**许可明确允许再分发**的内容（`minecraft-data` + 自研策展 + 明确授权语料）。
- Wiki 内容不能靠文档中的概括性许可判断直接分发。导入器必须保存 `source`、`retrievedAt`、`license` 与归属信息；许可未核验时只提供用户自备导入通道。
- 抓取/导入器尊重 robots.txt 与速率；提供**离线数据构建脚本**（`scripts/build-kb`，纯 Node），来源可插拔。
- 文档与 UI 明示知识来源与许可，避免误用（14 也会本地化这些声明）。

> 合规细节最终以实际采用来源的最新条款为准；本项目在工程上保证「来源可追溯、许可可标注、受限内容不代分发」。

### 7.8.1 默认发行包 B 层内容承诺 `[必须]`
- **默认内置自研策展攻略语料**（版权自有、可再分发），并立项为量化交付物：覆盖通关主干的**中英双语文档 ≥60 篇**，含定位要塞、末地与龙战、下界通道、刷怪/食物/挖矿策略等 M7 依赖主题；**M2 交付第一批 ≥30 篇**（至铁器时代 + 下界入门），其余在 M7 前补齐（排期见 17.2）。检索质量按 7.11 黄金集验收。
- **保留用户自备导入通道**：Wiki 导出等外部语料仍可经导入器导入（来源表见 7.8），合规责任归部署者；导入语料与内置语料同库同索引，对 AI 检索透明。
- 因此默认开箱即有 B 层攻略知识，联网兜底（7.7）仍仅是兜底而非补位；`TechNode.hint`（7.5.1）优先指向内置语料，未覆盖主题允许为空。

---

## 7.9 知识库的产物与加载

- **构建**：`scripts/build-kb`（离线）→ 产出 `data/kb/`（FTS 索引 + 文档存储 + 同义词典 + 科技树 JSON + `minecraft-data` 版本指针）。
- **加载**：Runtime 启动时**只读**打开；多 Runtime 可**共享同一份**（02.2 Shared Services；Docker 只读卷，13）。
- **版本化**：KB 产物带 `mcVersion` + `buildId`；与代码版本矩阵对齐（10）。更新 = 重跑构建脚本、替换只读产物，无需改代码。

---

## 7.10 对 AI 暴露的知识工具汇总（供 03 注册）

| 工具 | 层 | 谁可用 | 读/写 |
|------|----|--------|-------|
| `kb.exists / getItem / getBlock / getRecipe / getSmelting / requirementsFor / getMob / getFood / getBiome / whatCanCraftFrom` | A | 主决策、研究；技能使用其中受限结构化视图 | 只读 |
| `kb.search / read / suggestKeywords` | B | 主决策、研究、反省（Reflection，仅 search 对照用） | 只读 |
| `kb.techPathTo / nextAchievable / validateGoal` | C | 主决策、研究 | 只读 |
| `web.search / web.fetch` | 兜底规划项 | 当前未注册；未来仅研究 Agent | 联网只读→回填 |
| `grounding.check(goalOrItem)` | 闸 | 编排器内部（guard） | 只读判定 |

> 本表是知识工具**命名与授权的单一事实源**：03 的 Agent 工具注册（03.2 / 03.5.2）以本表为准；C 层工具实名为 `kb.techPathTo / nextAchievable / validateGoal`，不设 `kb.progression` 等别名。

---

## 7.11 测试策略
- **真值断言**：`exists('generator')===false`、`getRecipe('diamond_pickaxe')` 与官方一致（回归测试锁定 1.21.1）。
- **接地闸测试**：喂入幻觉目标（发电机/电路），断言被否决且给出合理替代。
- **检索质量**：一组「问题→期望命中文档」黄金集，评估关键词检索召回（中英双语）。
- **科技树可达性**：从零背包 `pathTo('defeat_dragon')` 拓扑有序、每节点真值存在。
- **离线自足**：断网下全部本地工具可用；联网兜底关闭时决策不崩。

## 7.12 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 接地闸 / 目标来源 | 认知 | 03 |
| 真实配方 / 材料树 | 技能 | 05 |
| `minecraft-data` 版本 | 版本矩阵 | 10 |
| 检索用小模型（可选语义扩展/研究 Agent） | 模型层 | 08 |
| 索引/缓存存储 | 持久化 | 12 |
| 中英同义 / 来源许可本地化 | i18n | 14 |
