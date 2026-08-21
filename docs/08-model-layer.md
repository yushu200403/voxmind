# 08 · 模型层（多云 · 按 Agent 路由）

> 模型层由控制面中的集中 Model Gateway 承载。必须实现四种明确协议；“多云”不是一个可以掩盖协议差异的抽象。默认协议为 OpenAI Chat Completions。

对应架构层：`02-architecture.md` 的 **L5 · Model Layer**。服务对象是 03 的全部 Agent 与 06 的记忆压缩、07 的检索扩展。

---

## 8.1 设计目标

| 目标 | 手段 |
|------|------|
| **四协议明确适配** | OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini `generateContent` 各自实现，不伪装成完全等价 |
| **按 Agent 选型** | 路由键 = Agent 角色/任务类型 → `{adapter, endpointId, model, params, fallbacks}`，配置驱动可热切 |
| **工具调用统一** | 各家 function/tool calling 差异在适配器内归一化 |
| **结构化可靠** | JSON Schema/工具强约束 + 校验 + 失败重试（03/07 的结构化输出依赖此） |
| **生产级健壮** | 集中超时、429 退避、熔断、全局限流和并发控制；模型调用不宣称严格幂等 |
| **成本可控** | Token 计量、预算、Prompt 缓存、路由降档 |
| **可观测** | 每次调用记录用量/延迟/成本/失败原因，贯穿 correlationId |

---

## 8.2 统一抽象（IModelProvider）

### 8.2.1 必须实现的协议适配器

| adapter id | 远端接口 | 关键差异 |
|------------|----------|----------|
| `openai-chat-completions` | OpenAI `/v1/chat/completions` 及兼容端点 | 项目默认；消息为 `messages`，工具调用和结果按 Chat Completions 语义映射 |
| `openai-responses` | OpenAI `/v1/responses` | `input/output` item 模型；可用 `previous_response_id`，但默认由 VoxMind 自行保存标准化历史并禁用远端状态依赖 |
| `anthropic-messages` | Anthropic `/v1/messages` | API 无状态；系统提示、content blocks、`tool_use/tool_result` 独立映射 |
| `gemini-generate-content` | Gemini `models.generateContent/streamGenerateContent` | 使用 `contents/parts`、函数声明、函数调用和函数响应结构 |

每个路由必须引用 adapter、base URL、model 和显式能力配置。不能仅凭厂商名推断某个模型支持 JSON Schema、并行工具、Prompt Cache 或特定参数。配置加载时只做 schema、引用与静态能力校验；Gateway 惰性创建 Provider，不会在控制面启动时逐端点联网。部署前须显式运行 F09 真调用探针验证文本、工具与结构化路径；运行时只有 `provider-unavailable` 或超时、限流、服务端、网络等可重试错误会进入声明的 fallback，`bad-request` 等不可重试错误立即失败。

官方依据见 00 章的模型接口来源。OpenAI 官方虽推荐新项目考虑 Responses，但 Chat Completions 仍受支持；本项目按用户决定以 Chat Completions 为默认，不影响 Responses 独立接入。

**面向能力而非厂商**。所有上层只依赖此接口，不 import 任何厂商 SDK：

```ts
interface ChatRequest {
  system?: string;
  messages: Msg[];                       // 归一化的多轮消息(含工具结果)
  tools?: ToolDef[];                     // 归一化工具定义；最终世界动作与委派不在工具循环中执行
  toolChoice?: 'auto'|'required'|{name:string};
  responseSchema?: JsonSchema;           // 结构化输出约束(可用工具/JSON模式实现)
  maxTokens?: number; thinkingLevel?: 'minimal'|'low'|'medium'|'high';
  temperature?: number; stop?: string[];
  stream?: boolean;
  cacheHints?: CacheHint[];              // 可缓存前缀标注(见8.7)
  metadata?: { agentId: string; correlationId: string; playerId: string };
}

interface ChatResponse {
  text?: string;
  toolCalls?: ToolCall[];                // 归一化: [{id, name, args}]
  finishReason: 'stop'|'tool_use'|'length'|'content_filter'|'error';
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; reasoningTokens?: number };
  raw?: unknown;                         // 仅网关内短暂持有；落追踪前必须脱敏/规范化
}

interface IModelProvider {
  readonly id: string;                   // 四类 adapter id；同类兼容端点用实例 id 区分
  capabilities: ProviderCaps;            // tools/streaming/jsonMode/forcedToolChoice/promptCache 等显式能力
  chat(req: ChatRequest, model: string, signal?: AbortSignal): Promise<Result<ChatResponse, ModelError>>;
  stream?(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatChunk>;
  countTokens?(req: ChatRequest): Promise<number>;   // 估算(用于预算/裁剪)
}
```

**适配器职责 `[必须]`：** 把归一化请求/响应翻译成四类远端协议。优先使用 Node 内置 `fetch`/稳定 SSE 解析器，避免业务绑定厂商 SDK；若采用 SDK，也只能存在于该适配器内。适配器必须处理：
- 消息/角色映射、系统提示位置差异；
- **工具定义与工具调用**的格式互转（见 8.4）；
- 结构化输出的实现路径差异（原生 JSON、具名 `emit`、自动 `emit`，见 8.5）；
- Prompt 缓存标注的落地（见 8.7）；
- 错误码归一化为统一 `ModelError`（见 8.8）。

> **模型 ID 与能力**：均由配置决定，经加载期静态校验与部署前 F09 金丝雀真调用验证，不写死“某厂商一定支持某功能”。配置中的未知参数必须报错，不能静默丢弃。

### 8.2.2 嵌入提供者（IEmbeddingProvider）`[可选]`

向量检索增强（06.3.3、07.4.1、12 的 `IVectorStore`）所需的嵌入向量，唯一生产来源是本契约：

```ts
interface IEmbeddingProvider {
  readonly id: string;                          // 嵌入 adapter id；兼容端点用实例 id 区分
  embed(texts: string[]): Promise<number[][]>;  // 批量文本 → 向量(维度由 model 决定)
}
```

| adapter id | 远端接口 | 说明 |
|------------|----------|------|
| `openai-embeddings` | OpenAI `/v1/embeddings` 及兼容端点 | 默认嵌入协议；自建本地兼容推理服务同样走此适配器 |
| `gemini-embed-content` | Gemini `models.embedContent` | 按其批量嵌入语义映射 |

- **anthropic-messages 不可路由**：Anthropic Messages 无嵌入端点，`"embedding"` 路由指向 `anthropic-messages` 属配置错误，启动校验（8.2.1）必须拒绝。
- **路由方式**：经 8.3 路由表的可选 `"embedding"` 路由键选型；该键的 `adapter` 取本表嵌入适配器 id，而非 8.2.1 的四类聊天适配器；其余治理（超时/重试/熔断/计量，8.6）同样适用。
- **未配置即降级 `[必须]`**：未配置 `"embedding"` 路由时，向量路径自动禁用（`IVectorStore` 不启用，见 12），记忆召回与知识检索静默退回 FTS+结构化基线（06.3.3、07.4.1），不报错、不阻塞决策。向量增强的启用前提 = embedding 路由已配置**且**对应后端通过 06.3.3 的跨平台与恢复测试。

---

## 8.3 路由（IModelRouter）——按 Agent 选型的核心

```ts
type RouteKey = string;   // 通常 = agentId，或更细: `${agentId}:${taskKind}`

interface RouteEntry {
  adapter: 'openai-chat-completions'|'openai-responses'|'anthropic-messages'|'gemini-generate-content';
  endpointId: string;               // 指向 baseUrl + credential 的配置引用
  model: string;                    // 主模型
  params?: Partial<ChatRequest>;    // 温度/maxTokens/thinkingLevel 等默认
  timeoutMs?: number; retries?: number; // 按路由覆盖 defaults 的治理参数（gatekeeper 必须覆盖，见下）
  fallbacks?: { adapter: string; endpointId: string; model: string }[];
  budget?: { perCallTokens?: number; perHourTokens?: number; perHourUsd?: number };
}

interface IModelRouter {
  resolve(key: RouteKey, ctx: RouteCtx): RouteEntry;   // 选出 Provider+模型
  chat(key: RouteKey, req: ChatRequest): Promise<ChatResponse>; // 解析路由并调用(含治理)
}
```

**路由表（配置，热更）示例：**
```jsonc
{
  "routes": {
    "gatekeeper":  { "adapter": "openai-chat-completions", "endpointId": "openai", "model": "cheap-mini",
                     "timeoutMs": 2500, "retries": 0,
                     "fallbacks": [{ "adapter": "gemini-generate-content", "endpointId": "gemini", "model": "small-fast" }] },
    "main-brain":  { "adapter": "anthropic-messages", "endpointId": "anthropic", "model": "reasoning-strong",
                     "fallbacks": [{ "adapter": "openai-responses", "endpointId": "openai", "model": "reasoning-alt" }],
                     "budget": { "perHourUsd": 3.0 } },
    "research":    { "adapter": "gemini-generate-content", "endpointId": "gemini", "model": "long-context" },
    "reflex-policy":{ "adapter": "openai-chat-completions", "endpointId": "openai", "model": "cheap-mini",
                      "timeoutMs": 15000, "retries": 0 },
    "reflection":  { "adapter": "openai-chat-completions", "endpointId": "openai", "model": "mid" },
    "memory-extract":{ "adapter":"openai-chat-completions", "endpointId":"openai", "model":"cheap-mini",
                     "fallbacks": [{ "adapter": "gemini-generate-content", "endpointId": "gemini", "model": "small-fast" }] },
    "chat-persona":{ "adapter": "anthropic-messages", "endpointId": "anthropic", "model": "mid" },
    // 自建本地推理(8.9)时，可将 gatekeeper/memory-extract 的主端点覆盖为:
    // { "adapter": "openai-chat-completions", "endpointId": "local", "model": "small-fast" }
    // 可选 "embedding" 路由键(8.2.2)；未配置即向量路径禁用、退回 FTS+结构化基线:
    // "embedding": { "adapter": "openai-embeddings", "endpointId": "openai", "model": "embed-small" }
  },
  "defaults": { "timeoutMs": 60000, "retries": 2 }
}
```
- **这就是「多云、按 Agent 选型」**：Gatekeeper/记忆抽取走**廉价**模型（默认云端廉价档，自建本地推理可下沉，见 8.9）；主决策走**强推理**模型；研究走**长上下文**模型——各取所长、成本最优。
- **反射策略路由**：`reflex-policy` 只在启动、装备/效果/维度变化、短时战斗失败或 TTL 到期时低频调用。未配置该键时复用 `research`；两者都不可用或调用失败时，本地危险热路径不等待模型，直接采用保守反射。
- **判定低延迟 `[必须]`**：`gatekeeper` 路由必须显式覆盖 defaults，默认目标为 `timeoutMs ≤ 1500`、`retries: 0`；若部署实测首包延迟稳定超过 1.5 秒，可采用经记录和验收确认的 `2500ms` 部署档位，仍必须保持 `retries: 0`。降级链尝试计入同一总预算；Tier2 超时统一降级为 `BUFFER` 并短缓存 5 秒，已知威胁事件由 Tier1 提前保守升级，不进入 Tier2 超时分支（03.4）。
- **默认自足 `[必须]`**：发行的默认路由表（12.4.2 以 `/* 08.3 */` 引用本示例）不得把任何主端点指向需用户自建的端点（如 `local`）；`local` 只能作为部署者显式覆盖的可选项（8.9）。`memory-extract` 有独立备用端点时配置 `fallbacks`；只有一个端点时由记忆层确定性摘要兜底，禁止配置同端点同模型的伪回退（06.2.2）。
- **热切换**：路由表由 Config Agent / 控制面修改即生效（03.9 的 `ModelSelector` 只是路由键），**无需改代码、无需重启**。
- **降级链**：主 Provider 出现可重试错误或过载 → 自动切 `fallbacks`（8.8）；预算超限直接返回
  `budget-exceeded`，不继续调用其他模型。
- **工具循环路由亲和**：同一 Agent 决策中，某个 fallback 已成功返回工具调用后，下一轮携带仅对当前已配置候选有效的 `routeAffinity`，从该候选继续并只向后降级；不再重新等待本轮已超时的主候选。提示在路由热更后无法匹配时自动失效，且不会发送给上游 Provider。
- **A/B 与灰度 `[可选]`**：按 `playerId`/比例路由到不同模型做效果对比。

兼容端点的能力必须显式覆盖：`endpoint.capabilities.jsonMode=false` 会让结构化输出改走 `emit`
工具；`forcedToolChoice=true` 时使用具名强制调用，`forcedToolChoice=false` 时只提供一个 `emit` 工具并
采用 `tool_choice:auto`，同时用提示词要求输出该工具参数或合法 JSON。只有
`endpoint.capabilities.reasoningEffort=true` 时，Chat Completions 适配器才会把
`params.thinkingLevel` 映射为 `reasoning_effort`。未声明的兼容参数不会发送，避免一次普通聊天成功就误判全部能力可用。
普通工具请求若声明 `required` 或具名选择，而端点的 `forcedToolChoice=false`，网关会改为
`tool_choice:auto` 并追加约束提示；具名请求只保留目标工具。目标工具不存在或没有可用工具时，该候选按能力不可用进入 fallback，不把已知不支持的强制参数发送给上游。
结构化能力协商在**每个候选 Provider 执行前**进行，而不是只检查主路由：路由内部以 `responseSchema`
保存结构化意图，支持 JSON 模式的候选接收原生 schema，不支持 JSON 但支持工具的候选按其强制工具
能力选择具名或自动 `emit`；因此主端点与 fallback 能力不同也不会把不兼容参数透传给备用端点。JSON
模式和工具能力都不具备的候选
视为不可用并继续合规 fallback；整条链都不支持时明确返回失败。

### 8.3.1 集中 Model Gateway

本地与 Docker 形态都由控制面集中代理模型请求。Player Runtime 只通过内部协议提交标准化请求，不能读取 API Key。这样多玩家共享一套 RPM/TPM/并发预算和熔断状态，避免每个子进程各自限流仍共同触发 429。Runtime 取消在途调用时发送带原请求 id 的 `model.chat.cancel`；控制面按玩家与请求 id 定位 `AbortController`，中断网关排队、重试和 HTTP 等待，并丢弃迟到结果。Gateway 故障时 Runtime 保持保守状态并缓冲事件，不绕过 Gateway 直连供应商。

---

## 8.4 工具调用归一化

感知、知识、记忆、技能契约查询及专职 Agent 的受限工具（03/04/05/06/07）以统一 `ToolDef` 定义，适配器负责与各家 tool-calling 互转；世界动作与委派由最终 `nextAction` 声明，不进入本节工具集：

```ts
interface ToolDef { name: string; description: string; parameters: JsonSchema; }
interface ToolCall { id: string; name: string; args: unknown; }   // args 经 schema 校验
```
- **上层无感**：Agent 只按归一化格式发工具定义、收工具调用；厂商差异全在适配器。
- **参数校验**：`args` 收到后按 `parameters` schema 校验；不合法 → 视为工具调用失败，回灌错误让模型自我纠正（有限次，见 8.5）。
- **并行工具调用**：只有适配器与具体模型都声明支持、且工具全部只读时才并行。游戏动作、配置写入和记忆写入始终串行。

---

## 8.5 结构化输出（可靠性关键）

03（判定/决策 schema）、06（记忆抽取）、07（检索判断）大量依赖**可机读结构化输出**。策略：
- **优先已验证能力**：Provider 配置确认支持 JSON 模式/`responseSchema` 时才使用；兼容端点可显式关闭。
- **具名工具方案**：不支持 JSON、但支持强制工具选择时，强制调用一个 `emit` 工具（参数即目标 schema）。
- **自动工具方案**：模型不支持具名强制工具时，只提供一个 `emit` 工具并使用自动选择；网关接受 `emit` 参数或文本 JSON，随后执行同一 schema 校验与有限重试。
- **逐候选转换**：主路由与每个 fallback 都按自身能力转换请求，不能复用主端点的能力判断。
- **校验—重试环**：输出用 schema 校验；失败则带**校验错误**重试（上限 `N` 次，指数退避）；仍失败 → 抛 `ModelError(structured)`，交上层降级（如 Gatekeeper 结构化失败 → 保守按 `BUFFER` 处理）。
- **参数能力协商**：低随机性只作为目标，不能假定每个模型接受 `temperature=0`。适配器仅发送能力表允许的参数，不支持时必须显式报错或使用已评测默认值。

---

## 8.6 调用治理（生产级）`[必须]`

每次 `router.chat` 都经统一治理管线：

```
resolve route → guard(budget) → withTimeout → withRetry(backoff+jitter)
   → circuitBreaker(endpoint+route) → rateLimit/concurrency(endpoint)
   → adapter.chat → normalize → meter(usage/cost) → validate(schema) → return
```

| 机制 | 说明 |
|------|------|
| **超时** | 每次尝试可按角色配置；并发闸排队与真实 Provider 请求共享同一个超时窗口，超时即中断（联动 09） |
| **重试** | 对**可重试错误**（429/5xx/网络/超时）指数退避 + 抖动；不可重试（鉴权/参数/内容策略）直接失败 |
| **熔断** | 按“端点 + 路由键”隔离：连续失败达阈值 → 只打开该 Agent 路由的断路器，一段时间内直接走 fallback；同端点的 Gatekeeper 超时不会连带熔断主 Agent |
| **限流/并发** | 当前按端点共享并发闸，不因路由隔离而放宽供应商总并发；排队响应取消和超时。RPM/TPM 令牌桶待有真实配额数据后校准 |
| **预算护栏** | 单次、按 Agent/路由每小时、每玩家每小时的 Token 预算，以及有单价时的美元预算；当前超预算直接拒绝并告警 |
| **重复请求控制** | 只对尚未得到响应、且尚未提交游戏副作用的同一请求做有限重试。模型调用可能重复计费，不宣称幂等；完成响应按 request id 去重消费 |
| **随机性来源** | 退避抖动等需要的随机性由平台 `Rng`（注入种子）提供，禁止裸 `Math.random`（可复现/可测，见 16） |

---

## 8.7 成本治理

多 Agent + 事件驱动若不治理，Token 会失控。分层手段（与 03/06 协同）：
1. **物理闸**：感知降采样（04）+ Gatekeeper 分层判定（03.4）→ 大幅减少大模型唤醒次数。
2. **模型分层**：判定/抽取/对话与低频反射策略用廉价或本地模型，仅决策/研究用强模型（本章路由）。
3. **上下文压缩**：短期记忆预算裁剪 + 滚动摘要（06）。
4. **Prompt 缓存**：只有具体 adapter/model 能力表确认支持时才发送缓存提示；未确认时仅保持稳定前缀，不能在预算中预先假定一定命中缓存。
5. **预算与告警**：每玩家/每小时成本上限，超限暂停模型路线并通知（11 Web UI 可视化成本；量级估算与预算硬顶见 8.7.2）。
6. **思考与输出治理**：路由分别设置思考档、最大输出、重试和模型往返上限；可降级的润色、判定、抽取使用小输出与最低思考档，主决策保留独立配置。
7. **计量**：优先记录供应商返回的 usage，包括缓存输入和隐藏推理明细。`reasoningTokens` 已包含在 `outputTokens` 中，不重复计费；美元成本依赖部署者维护的版本化单价表，没有匹配单价时显示 Token 和“费用未知”，不得猜测金额。

### 8.7.1 会话状态与本地追踪

- Gateway 维护供应商无关的标准化历史，便于跨协议回退与本地审计。
- Responses 的 `previous_response_id` 是显式可选优化，默认关闭；默认请求不依赖供应商保存会话状态，并显式采用项目配置的远端存储策略。
- Anthropic Messages 按其无状态语义发送必要历史；Gemini 与 Chat Completions 分别映射自身会话结构。
- 每玩家只持久保存最近 200 条完整可观察决策追踪。追踪区分本轮新组装文本字符数、模型调用次数、累计请求字符数和供应商 usage，避免把工具循环重发误判为单份快照膨胀。HTTP 认证头和密钥永不入追踪；供应商返回隐藏推理计量时记录数量，未返回时不猜测内容或数量。

### 8.7.2 成本数量级估算 `[必须]`

**估算公式**（设计估算，非计费承诺）：

```
每玩家每小时成本 ≈ 主决策唤醒次数 × (未缓存输入 tokens × 输入单价 + 输出 tokens × 输出单价)
                + Tier2 判定次数 × 小模型单次成本
                + 反射策略刷新次数 × 小模型单次成本
                + 记忆抽取/压缩调用成本(06)
```

**保守假设示例**（稳态生存巡航档；均为假设值，须实测校准）：

| 项 | 假设 | 每小时 token 量级 |
|------|------|------------------|
| 主决策（强模型） | 30 次/时，每次 8k 输入（70% 命中 Prompt 缓存）+ 600 输出 | 未缓存输入 ≈72k、缓存输入 ≈168k、输出 ≈18k |
| Tier2 判定（小模型） | 60 次/时 × 1k 输入 | 输入 ≈60k（小模型价位） |
| 反射策略（小模型） | 稳态以 5 分钟 TTL 刷新，状态变化时受 60 秒最小间隔限制 | 低频小模型量级，按实际装备/效果变化校准 |
| 记忆抽取（小模型） | 异步抽取与 Resolve 比对（06.3.2），调用量计入本预算 | 计入小模型量级 |

- **单价**：由部署者维护的版本化单价表决定（本节第 6 条）；无单价时只显示 Token 与「费用未知」。上表是数量级设计估算，不是对任何供应商价格的承诺，也不用于运行时计费显示。
- **硬顶 `[必须]`**：`budgets.perPlayerPerHourTokens` 默认 `2400000`，不依赖价格表即可拦截；`budgets.perPlayerPerHourUsd` 默认 2.0，仅在单价已知时执行。路由还可配置 `perCallTokens`、`perHourTokens` 和 `perHourUsd`。Token 护栏在请求前把输入估算、最大输出和同玩家在途预留一起计入，避免并发请求共同越线；当前超限返回 `budget-exceeded`，由上层维持保守状态，不会假装已经自动选择了更便宜模型。小时护栏由控制面进程内窗口计算，控制面整体重启会重置该窗口；成本记录仍通过 `meterSink` 落库，不随重启丢失。
- **实测校准 `[必须]`**：以上假设值在 M1 以真实运行数据校准（17）；校准结果是 18 章成本相关验收（18.3）的前提。

---

## 8.8 错误模型（ModelError）

```ts
type ModelError =
  | { kind: 'timeout' }
  | { kind: 'rate-limited'; retryAfterMs?: number }
  | { kind: 'server'; status: number }            // 5xx，可重试
  | { kind: 'auth' }                               // 鉴权，不可重试→告警
  | { kind: 'bad-request'; detail: string }        // 参数/schema，不可重试→修正
  | { kind: 'content-filtered'; detail: string }   // 内容策略
  | { kind: 'structured-invalid'; attempts: number}// 结构化重试耗尽
  | { kind: 'budget-exceeded' }
  | { kind: 'provider-unavailable' }               // 熔断/宕机→走 fallback
  | { kind: 'network'; detail: string };
```
- 归一化后统一处置：可重试类走重试/熔断/fallback；不可重试类快速失败并按 Agent 语义降级（如判定失败→保守缓冲；决策失败→维持现状 + 稍后重试，见 09）。

---

## 8.9 本地模型支持（可选路径）

虽然本项目模型策略为「多云按 Agent 选型」，但抽象天然支持本地：
- 本地推理服务若兼容 Chat Completions，则配置为 `adapter: openai-chat-completions` 与独立 `endpointId`。兼容声明仍须通过文本、工具、流式和错误契约测试，不能只测试一次普通聊天。
- 适合**判定/抽取**等高频廉价任务下沉本地，进一步降本；主决策仍可用云端强模型。
- 与「一键包/离线部署」（13）协同：可组合「本地判定 + 云端决策」或「全本地（能力受限）」。

---

## 8.10 关键接口与对接
```ts
interface IModelProvider { /* 8.2 */ }
interface IEmbeddingProvider { /* 8.2.2, 可选 */ }
interface IModelRouter   { /* 8.3 */ }
interface IModelMeter { record(usage, route, cost): void; report(window): CostReport; }
```
| 交互 | 对端 | 章节 |
|------|------|------|
| 各 Agent 按角色调用 | 认知 | 03 |
| 工具定义来源 | 感知、知识、记忆与技能契约查询；世界动作经最终 nextAction | 03/04/05/06/07 |
| 记忆抽取/压缩用小模型 | 记忆 | 06 |
| 成本/用量可视化、路由热配 | Web UI/控制面 | 11 |
| 超时/熔断/降级与卡死联动 | 稳定性 | 09 |
| 密钥注入 | 配置/部署 | 12/13 |

## 8.11 测试策略
- **契约测试**：用**假 Provider**（可编排返回 tool_call/结构化/错误/超时）验证归一化、重试、熔断、降级、预算、结构化重试环。
- **F09 金丝雀真调用**：部署前对接入的真实 Provider 显式运行 F09，覆盖文本、工具与结构化路径；它不是控制面启动钩子，部署门禁应根据失败结果阻止发布或切换路由，不能虚构“启动已验证”。
- **成本回归**：固定场景回放，断言 Token/调用次数不异常上涨（防 Prompt 膨胀）。
