# 13 · 部署

> 本章同时记录当前源码运行方式与后续部署目标。`v0.1.18` 只交付 Windows 本地源码预发布；
> **一键整合包**、**Docker/Compose** 与远程 **Web 部署**仍是 M8 目标，以下设计不能提前当作已发布制品。

---

## 13.1 部署形态总览

| 形态 | 目标用户 | 特征 |
|------|----------|------|
| **一键整合包** | 单机玩家/尝鲜 | 自带 Node 运行时，双击/一条命令起；本地 SQLite；只连接外部 MC 服务器 |
| **Docker / Compose** | 服务器主/进阶 | 独立 Web 前端、控制面、runtime-host 与必需 PostgreSQL；不使用 Redis |
| **Web 部署** | 单部署者远程管理 | Docker 形态增加登录、HTTPS、反向代理与备份；首期不宣称多租户/K8s |

| 当前可用形态 | 状态 | 说明 |
|---|---|---|
| Windows 本地源码运行 | 已实现、M1 源码预发布 | 由 `start-voxmind.example.bat` 复制出的本机脚本，或 pnpm 构建并启动控制面 |
| 便携一键整合包 | 未交付 | 尚未自带 Node 运行时、首启向导或升级/回滚器 |
| Docker / PostgreSQL | 未验收 | 当前仓库不能据设计章节宣称 Compose 已可用 |
| 远程 Web 部署 | 部分实现 | 单管理员登录与游客只读已实现并自动化验证；HTTPS 反代、备份恢复和公网长稳仍待交付验收 |

**统一原则 `[必须]`：**
- **同一制品、不同拼装**：核心包不因部署形态分叉；差异只在「打包 + 启动 + 配置」。
- **配置外置**（12）：连接、密钥、路由、预算全走配置/环境变量，镜像不含密钥。
- **状态可恢复**（09/12）：持久状态在 SQLite/PostgreSQL；进程重启后重新连接并核验，不能承诺所有在途世界动作“无损”。
- **服务器边界**：任何发布物都不得包含 Minecraft 服务端下载、启动、停止、配置或管理能力。

### 13.1.1 当前本地源码运行

1. 安装 Node.js 24 与 pnpm 11，在仓库根执行 `pnpm install --frozen-lockfile`。
2. 复制 `config/global.example.json` 为被 Git 忽略的 `config/local.json`；也可设置
   `VOXMIND_CONFIG` 指向另一份 JSON。
3. 复制 `.env.example` 为 `.env`，设置 12–256 位 `VOXMIND_WEB_PASSWORD`，并写入
   `apiKeyEnv` 对应的真实模型密钥。不得把密码或密钥写入 JSON、日志或仓库。`.env.example`
   同时列出管理员会话时长、反代信任、模型小时 Token、主 Agent 往返/工具轮/整轮超时、
   输入预算和研究 Agent 上限；默认值偏保守，可按实测延迟与成本调整。
4. Windows 可将根 `start-voxmind.example.bat` 复制为被 Git 忽略的 `start-voxmind.bat` 后双击。脚本会按锁文件检查依赖、构建 Web UI，再启动控制面；命令行入口是：

   ```powershell
   pnpm start
   ```

   `pnpm start` 会先执行 `pnpm run build:web`。停止时按 `Ctrl+C` 并等待优雅退出；不要直接关闭窗口来替代正常退出。
5. 控制面会 fork `runtime-host`，后者再 fork 各 `player-runtime`。`player-runtime` 需要父进程
   注入玩家 ID、玩家目录和配置，不支持作为用户 CLI 单独运行。
6. `control.dataDir` 下的 `control/control.db` 保存控制面数据，每玩家目录保存 SQLite、检查点、
   工作记忆、长期记忆、统计与 Microsoft 登录缓存。升级、重启或迁移时必须保留整个数据目录；
   不要只复制数据库主文件而漏掉 WAL/相关目录。

模型 API Key 只由控制面 Model Gateway 读取，不下发 Player Runtime。`offline` 登录无令牌；
Microsoft 登录凭据缓存在每玩家隔离的 `mc-profiles` 目录，必须与普通运行数据同等保护。
Web 管理员密码由 `.env` 持久化；控制面启动后只持有 scrypt 摘要。管理员会话只存在控制面
内存，默认 12 小时且控制面重启后失效，部署迁移无需也不应复制会话。

---

## 13.2 一键整合包

**目标**：非技术用户也能起。「解压 → 运行 → 浏览器打开 → 创建玩家」。

- **打包基线**：便携 Node.js 运行时 + 已构建应用 + 启动器。首期不押注已停止维护的单文件工具；Node SEA 只有在 SQLite 原生依赖、动态资源和跨平台签名全部通过测试后才可作为后续优化。
- **内容**：可执行/启动脚本、随应用打包的 `packages/knowledge/corpus` 策展语料与知识代码、默认配置、i18n 资源、示例。
- **启动**：一条命令/双击 → 起控制面 → 本地回环开 Web UI（默认
  `127.0.0.1:PORT`）→ 输入管理员密码或以游客只读进入 → 进入首启向导（见下）。
- **首启向导 `[必须]`**：引导填「服务器地址 + 至少一个模型 Provider 的 Key（或指向本地模型）」，并逐项执行预检，全部通过后才允许创建玩家：
  - **Node 版本**：校验运行时版本满足 `engines` 要求（13.7）；
  - **MC 服务器可达性与版本**：ping + 版本探测，非 1.21.1 时给出明确的不兼容提示（00.4）；
  - **模型端点连通性**：对已填 Provider Key/本地端点做一次试调用（与 08.11 的 F09 预部署探针使用同一能力契约）；
  - **知识库可加载**：初始化锁定版本的 game-data 与包内策展语料，确认版本匹配且文档数量大于零（07.9）；
  - **端口占用**：Web UI 端口被占用时提示更换端口并重试。
  每项失败都必须输出面向非技术用户的诊断文案（出错原因 + 建议动作 + 重试/跳过路径）；进服阶段的 offline 用户名冲突、被踢等失败，向导原样展示服务器返回的原始原因并给出建议动作（沿用 09/10 的原因保留机制）。
- **用户手册**：《用户手册》（安装、首次配置、常见故障 FAQ）列为 M5 正式交付物（17）；首启向导的各诊断文案与手册条目一一对应。
- **数据**：`./data/`（每玩家子目录 + 控制面库 + 检查点 + 日志）。便于整包备份/迁移。
- **无公网模式**：若模型端点和知识库都在本地，可在无公网条件下运行，但仍需能访问用户提供的局域网 Minecraft 服务器。
- **更新**：替换应用制品并保留 `./data/`；当前知识代码和策展语料随应用版本一起更新（07.9）。
- **跨平台**：Windows/macOS/Linux（Node 跨平台；注意路径与文件锁差异，16）。

---

## 13.3 Docker / Compose

**服务拆分（示意 `compose`）：**
```yaml
services:
  web-ui:               # 独立构建的静态前端
    image: voxmind/web-ui:<tag>
    ports: [ "8080:8080" ]
    depends_on: [ control-plane ]
  control-plane:        # API + Orchestrator + 集中 Model Gateway
    image: voxmind/control-plane:<tag>
    environment: [ VOXMIND_*, DATABASE_URL ]
    depends_on: [ postgres ]
    healthcheck: { test: ["CMD","node","healthcheck.js"], ... }
  runtime-host:         # 在容器内为每名 AI fork 独立子进程
    image: voxmind/runtime-host:<tag>
    environment: [ VOXMIND_* ]
    depends_on: [ control-plane, postgres ]
  postgres:             # Docker 模式必需；不使用 Redis
    image: postgres:<verified-tag>
    volumes: [ "postgres-data:/var/lib/postgresql/data" ]
    healthcheck: { test: ["CMD-SHELL","pg_isready"], ... }
  reverse-proxy:        # 可选：TLS 终止/路由(Web 部署)
    image: caddy/traefik/nginx
    profiles: [ "web" ]
volumes: { postgres-data: {} }
```
- **Runtime 编排**：`runtime-host` 是固定服务，在自身容器内为每名 AI `fork` 独立子进程，并通过内部 WebSocket 接收控制面命令。首期不挂载 Docker Socket、不动态创建容器、不接 K8s API。
- **知识加载**：策展语料随应用镜像只读分发，各 Runtime 启动时构建自己的小型内存索引；当前不需要独立共享 KB 卷或检索服务（07.9）。
- **健康探针**：`/health`(liveness) `/ready`(readiness)（11/09）接入容器编排，异常自动重启。
- **资源限额**：父进程监控每个子进程 RSS、事件循环心跳和重启次数；容器再设置整体 CPU/内存限额。单玩家硬内存限制需通过子进程启动参数和监督策略实现。
- **扩展边界**：首期单个 runtime-host；达到容量上限后拒绝创建并明确告警。容量上限默认值按 13.7 的容量测量计划导出（宿主可用内存 × 0.7 ÷ 单 Runtime 基线 RSS），部署者可按宿主配置显式覆盖。多 host 调度属于未来 ADR，不在首期用模糊的 `--scale` 承诺掩盖。

---

## 13.4 Web 部署（远程管理）

在 Docker 基础上强化：
- **接入层**：反向代理（Caddy/Traefik/nginx）做 **TLS（HTTPS/WSS）** 终止、路由、限流。
- **认证/授权**：必须设置 `.env` 管理员密码；游客只有安全方法和只读 WS，所有写 API 由
  控制面校验会话与 CSRF。登录失败按来源 IP 限速；多租户/RBAC 不在首期范围（11.6）。
- **代理信任**：只有反向代理来源受网络策略限制、控制面无法被客户端直接访问时，才设置
  `VOXMIND_WEB_TRUST_PROXY=true`，以便根据 `X-Forwarded-Proto: https` 添加 Secure Cookie。
  直接暴露控制面时信任任意转发头会破坏来源 IP 限速与协议判断，禁止开启。
- **密钥**：模型密钥只注入 control-plane 内的 Model Gateway；Runtime 不接收模型密钥（12.5）。
- **可观测**：指标导出（Prometheus 友好）、集中日志、告警（13.6）。
- **数据库**：沿用 Compose 中必需的 PostgreSQL；上线前必须完成迁移、备份与恢复演练。
- **网络**：Runtime→MC 服务器可能跨网，注意出网策略与延迟。

---

## 13.5 构建与发布（CI/CD 概要，详见 16）

- **Monorepo 构建**：pnpm workspaces + TypeScript project references；只有实测构建时间需要时再引入 Turbo 缓存。
- **镜像**：多阶段构建，优先使用与原生 Node 模块兼容性更稳的 Debian slim 基线，非 root 运行、只读根文件系统。首期不选 Alpine/musl 作为默认，避免 SQLite 原生二进制兼容问题。
- **版本**：语义化版本 + 镜像 tag；制品包含 `support-matrix`、锁定的 game-data 版本与随代码维护的策展语料（07/10）。
- **当前源码门禁**：在 Node.js 24 上执行 `pnpm run release:check`，覆盖发布元数据、根与 Web 类型检查、全量自动化测试、ESLint、依赖方向和 Web 生产构建。
- **后续制品门禁**：便携包、镜像或稳定发布还必须补相应平台的真实 E2E 冒烟、安装/升级/回滚和运行环境验收；源码门禁通过不能替代这些证据。
- **知识验证**：发布流水线运行 game-data 真值、策展文档数量、全文检索黄金集与科技图校验；当前没有独立 KB 构建流水线（07.9）。

---

## 13.6 可观测性与运维 `[必须]`

无人值守的前提是「看得见、报得出」：
- **健康**：`/health` `/ready` + 每 Runtime 心跳（09/11）。
- **指标**：存活时长、恢复/重启次数与分级、MTBF、每玩家/小时 Token 与 $、LLM 失败率/延迟、内存/事件循环延迟（09/08）。Prometheus 可抓。
- **日志**：结构化 JSON + correlationId（16），可集中收集（Loki/ELK 等），按玩家/级别/追踪过滤。
- **告警**：重启风暴熔断(L4，09.5)、成本超预算(08.7)、连续掉线、鉴权失败、磁盘将满 → 告警渠道（Webhook/邮件/IM，可配）。
- **备份目标**：定期备份各玩家 `data/` 与控制面库并演练恢复（12.6）。当前只有 SQLite 一致快照底层能力，尚无面向用户的完整备份/恢复 CLI、Runbook 或恢复演练，不能作为已交付能力宣传。
- **运维手册（Runbook）`[建议]`**：常见故障（掉线/被踢/账号失效/Provider 宕机/KB 缺失/磁盘满）的标准处置写入 `docs` 运维附录。

---

## 13.7 环境需求与约束

- **运行时**：`v0.1.18` 的 `package.json` 将支持范围锁定为 Node.js `>=24 <25`；本地源码运行与 CI 都使用 Node.js 24，不把依赖自身较低的最低版本等同于项目支持范围。
- **原生依赖**：向量/SQLite 若含原生模块，镜像需相应构建链；一键包需预编译对应平台二进制（12 选型时优先纯 JS 或提供预编译）。
- **网络**：默认需可达 MC 服务器 + LLM Provider；纯离线形态用本地模型 + 离线 KB（13.2）。
- **资源建议**：单 Runtime 基线内存（含世界模型 + 记忆缓存，可配上限）由容量测量计划实测固化；控制面轻量。多玩家叠加是否线性由实测曲线验证（共享 Model Gateway 限流与宿主 CPU 争抢可能导致次线性），不预先断言。
- **容量测量计划 `[必须]`**：M1 在参考宿主上实测单 Runtime 基线 RSS/CPU 并随发布记录（17）；**默认容量上限 = 宿主可用内存 × 0.7 ÷ 单 Runtime 基线 RSS**（向下取整），部署者可配置覆盖；该上限即 13.3「扩展边界」拒绝创建的判定依据。
- **当前环境限制**：本地 SQLite、Node.js 24 质量门禁和历史真实 Minecraft 探针已有证据；Docker/PostgreSQL、Microsoft 登录、四类模型协议全量金丝雀、用户级备份恢复与 72 小时长稳仍需在对应环境执行，不能跳过后宣称已支持。

---

## 13.8 对接清单
| 交互 | 对端 | 章节 |
|------|------|------|
| 生命周期/健康/心跳/重启 | 稳定性/Orchestrator | 09/11 |
| 密钥/配置外置 | 配置 | 12 |
| 包内策展语料加载与运行时索引 | 知识库 | 07 |
| 模型 Provider/Gateway/本地模型 | 模型层 | 08 |
| 构建/门禁/镜像 | 工程规范 | 16 |
| 反代/鉴权/TLS | Web UI | 11 |
