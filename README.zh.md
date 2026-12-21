<div align="center">

<img alt="dopusk" src="docs/design/logo/wordmark.svg#gh-light-mode-only" width="190">
<img alt="dopusk" src="docs/design/logo/wordmark-dark.svg#gh-dark-mode-only" width="190">

**按时授予权限，按时回收权限。**

面向工程团队的自托管权限生命周期管理平台：
申请 → 审批 → 自动授予 → 到期或延期 → 回收 → 离职回收，并配备只追加的哈希链审计日志。

<img alt="以表盘展示的 dopusk 权限生命周期：申请、审批、授予、按时到期与对账" src="docs/screens/readme/dial-en-light.svg#gh-light-mode-only" width="560">
<img alt="以表盘展示的 dopusk 权限生命周期：申请、审批、授予、按时到期与对账" src="docs/screens/readme/dial-en-dark.svg#gh-dark-mode-only" width="560">

[English](README.md) · [Русский](README.ru.md) · 简体中文 · [日本語](README.ja.md)

[![CI](https://github.com/nottoad/dopusk/actions/workflows/ci.yml/badge.svg)](https://github.com/nottoad/dopusk/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/nottoad/dopusk/badge)](https://scorecard.dev/viewer/?uri=github.com/nottoad/dopusk)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18195/badge)](https://www.bestpractices.dev/projects/18195)
[![Release](https://img.shields.io/github/v/release/nottoad/dopusk)](https://github.com/nottoad/dopusk/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![DCO](https://img.shields.io/badge/DCO-required-brightgreen.svg)](https://developercertificate.org/)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg?logo=conventionalcommits&logoColor=white)](https://www.conventionalcommits.org/)
<br>
[![Bun](https://img.shields.io/badge/Bun-000000.svg?logo=bun&logoColor=white)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169e1.svg?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![React](https://img.shields.io/badge/React-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)

[功能特性](#功能特性) · [连接器](#连接器) · [架构](#架构) · [快速开始](#快速开始) · [文档](#文档) · [参与贡献](#参与贡献)

[![试用在线演示](https://img.shields.io/badge/Try_the_live_demo-dopusk.dev%2Fdemo-0969da?style=for-the-badge)](https://dopusk.dev/demo/)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/nottoad/dopusk?quickstart=1)

<img alt="dopusk Web 面板：等待审批的权限申请、权限目录与对账报告" src="docs/screens/readme/hero-light.png#gh-light-mode-only" width="100%">
<img alt="dopusk Web 面板：等待审批的权限申请、权限目录与对账报告" src="docs/screens/readme/hero-dark.png#gh-dark-mode-only" width="100%">

<sub>查看 <a href="docs/screens/en/light/">英文浅色</a>、<a href="docs/screens/en/dark/">英文深色</a>、<a href="docs/screens/ru/light/">俄文浅色</a> 与 <a href="docs/screens/ru/dark/">俄文深色</a> 界面截图。使用 <code>bun run screens:readme</code> 重新生成面板截图，使用 <code>bun run --cwd apps/site readme-dial</code> 重新生成表盘图。</sub>

</div>

---

## 为什么选择 dopusk

在几十人规模的团队中，权限往往靠人工分发：聊天消息里说一声、在身份提供方（IdP）里手动加个组、把成员拉进项目——但往往没人记得及时回收。dopusk 维护单一事实来源，记录谁应当拥有哪些权限、有效期至何时以及由谁审批，并通过连接器将目标系统同步至目标状态。

dopusk 不在工具的登录认证路径中：即使 dopusk 暂时不可用，已授予的权限依然正常生效。

## 功能特性

- **首页** — 从已生效且带链接的授权记录中一键打开常用工作工具，在浏览器中置顶常用磁贴，并从 **当前待办** 快速跳转至待审批申请或即将到期的权限。
- **权限目录与申请** — 集中维护目标系统、负责人、应用、访问包、标签、审批类别、包含关系与有效期规则；可在单条申请中添加多个权限项，或一步申请组合访问包，为本人或他人申请。
- **审批与自动审批** — 支持单步或双步审批及职责分离，配备邮件或即时通讯通知；可选开启当负责人为他人申请自己负责的标准权限项时自动批准第一步。
- **有效期与回收** — 提供续期提醒、持有人主动放弃权限与权限级别变更；到期后在有效 `enforce`（强制执行）模式下排队执行外部系统回收，在 `observe`（仅观察）或 `off` 模式下仅在本地关闭授权记录；入职配置与离职回收均以单一流程执行。
- **权限漂移对账** — 以 dopusk 为事实来源；定时检查会发现多余权限、缺失权限以及 Keycloak 群组设置偏差，在 `observe` 模式下仅记录漂移，在 `enforce` 模式下自动修正。
- **权限复核** — 负责人在复核活动中确认或撤销权限，范围可以是全部权限、单个系统或单个目录项；可在设置中开启针对全部权限的定期复核。
- **目录与成员导入** — 从目标系统快照将现有群组、团队与角色导入为权限目录草稿，并将现有成员记录为有效授权记录而不中断线上权限，随后可平滑地从 `observe` 过渡到 `enforce`。
- **哈希链审计日志** — 每次申请、审批决定、授予与回收都在同一数据库事务中写入审计记录；通过数据库角色与触发器强制实现只追加存储，并可使用 `dopusk audit verify` 校验哈希链完整性。
- **服务身份与智能体密钥** — 为流水线和机器人创建有负责人的非人类身份，适用常规审批、有效期、停用与审计流程；还可在个人资料中为智能体签发一次性限定作用域的 MCP 密钥。
- **MCP 端点** — 面板地址上的 `POST /mcp`，使用限定作用域凭据供智能体在相同规则与审计约束下读取授权记录、查找人员、提交申请、审批标准权限项、处理权限漂移，以及代表管理员在预览后执行离职回收（[MCP 端点](docs/MCP.md)）。
- **独立于 SSO 登录链路** — 若 dopusk 不可用，已授予的权限仍继续工作；连接器凭据严格隔离在 `worker` 进程中，绝不写入数据库。

## 连接器

连接器具备幂等性并隔离运行在 `worker` 内，可通过连接器开发套件（connector kit）接入新的目标系统，而无需修改申请、审批或审计逻辑。登录支持可配置的身份提供方列表：Keycloak、Google Workspace 或其他 OIDC 服务，以及通过 OAuth 登录的 GitHub（[ADR-0013](docs/adr/0013-oidc-provider-list.md)、[ADR-0014](docs/adr/0014-oidc-email-trust-and-linking.md)、[安装指南](docs/zh/INSTALL.md)）。用户可在个人资料中关联更多登录方式；最后一种登录方式不能被取消关联。

- **Keycloak** — 群组、Realm 与 Client 角色映射、成员关系、账号管理、群组设置漂移检测与 OIDC 登录。
- **GitHub** — 通过 GitHub App 管理限定范围的团队成员与可选的组织直属成员，支持团队权限级别与目录导入；面向团队以 GitHub 为中心的场景，另支持 OAuth 登录。
- **GitLab** — 限定范围的群组与项目成员管理，支持按授权设置权限级别与有效期、群组树导入及可选账号配置。
- **Kubernetes** — 按配置的 `ClusterRole` 权限阶梯为 OIDC 用户管理限定命名空间内的 `RoleBinding` 授权，并受 RBAC 与 `ValidatingAdmissionPolicy` 边界保护。
- **Tailscale** — 通过 OAuth 管理已有 tailnet 策略组中的受限成员，支持 ETag 并发校验与已关联用户导入。
- **Headscale** — 通过 API 密钥管理自托管 Headscale 策略组中的受限成员，支持版本检查与已关联用户导入。
- **PostgreSQL** — 管理已配置分组角色的 SQL 成员关系，支持无密码个人账号或 JIT 账号；JIT 账号在最后一个受管授权被回收后自动禁用登录并终止会话。配合 Keycloak SAML 联邦，dopusk 还可管理人员的 Yandex Cloud 账号，用于临时访问 Managed PostgreSQL，并在 **My access** 中向每位持有人显示 **How to connect** 按钮，点击后打开包含主机、TLS、数据库和 `yc` 命令的对话框。对于 Yandex Managed PostgreSQL，`yandex_mdb` 系统还可以使用密码方式：dopusk 将集群用户创建为 `dopusk_<lowercased login>`，按请求在浏览器中一次性交付生成的密码（领取期限为五分钟），并在访问结束时替换密码并禁用登录，因此人员无需 Yandex Cloud 账号或 IAM 绑定。
- **SSH 证书** — 由仅运行在 `worker` 中的 Ed25519 CA 为有效主机组授权签发短期 OpenSSH 用户证书。
- **WireGuard / AmneziaWG** — 通过独立网关代理管理对等节点（peer）；支持通过邮件发送 `.conf` 配置文件与二维码，或由持有人在浏览器中一次性领取下载 `.conf` 或查看二维码。
- **Google Workspace** — 支持 Google OIDC 登录以及通过 Directory API 管理限定范围的 Google Groups 直接成员。
- **Sentry** — 通过内部集成管理组织角色与团队成员关系，支持邀请成员并在离职回收时移除；适用于自托管 Sentry 24.10 及以上版本或 sentry.io。
- **连接器开发套件** — 可扩展的统一接口（`packages/connector-kit`），用于接入更多目标系统。

## 与其他方案的对比

dopusk 面向中小型工程团队：在自有工具中统一处理权限申请、限时授权、权限复核与离职回收，并以单个镜像加 PostgreSQL 的方式自托管。其他产品的信息均来自其官方页面（截至 2026 年 12 月），欢迎指正。

| 产品 | 许可证 | 自托管 | 带审批的申请 | 限时、自动回收 | 权限复核 | 离职回收 |
|---|---|---|---|---|---|---|
| **dopusk**<br><sub>权限生命周期</sub> | Apache-2.0 | ✅ 单个镜像 + PostgreSQL | ✅ | ✅ | ✅ | ✅ |
| midPoint<br><sub>开源 IGA</sub> | EUPL-1.2 | ✅ | ✅ | ✅ 通过有效期 | ✅ | ✅ |
| Teleport Community<br><sub>基础设施访问</sub> | AGPL-3.0 ⚠️ 免费二进制限小公司 | ✅ | ⚠️ CLI，管理员审核 | ➖ 未说明 | ❌ | ❌ 无 SCIM |
| Teleport Enterprise<br><sub>基础设施访问</sub> | 商业许可 | ✅ 或云端 | ✅ | ✅ | ✅ | ✅ |
| Opal<br><sub>SaaS 权限管理</sub> | ➖ 未说明 | ✅ 凭许可或云端 | ✅ | ✅ | ✅ | ✅ |
| C1 (ConductorOne)<br><sub>SaaS 权限管理</sub> | ➖ 未说明，SDK Apache-2.0 | ⚠️ 仅连接器 | ✅ | ✅ | ✅ | ✅ |
| 工单或聊天<br><sub>手工</sub> | — | — | ⚠️ 消息形式 | ❌ 靠人记住 | ⚠️ 手工 | ⚠️ 按检查清单 |
| Terraform 或 Git + PR 审阅<br><sub>代码化</sub> | — | ✅ | ⚠️ PR 审阅 | ⚠️ 单独定时变更 | ⚠️ Git 历史 | ⚠️ 每个系统各改一次 |

## 架构

单个容器镜像、一个 PostgreSQL 数据库、统一入口 `dopusk <command>`：

| 进程 | 职责 |
|---|---|
| `dopusk api` | HTTP API、OIDC 与 GitHub 登录、提供 Web 面板 |
| `dopusk worker` | 任务队列、定时调度、权限对账、通知发送、连接器调用 |
| `dopusk migrate` | 数据库迁移、队列初始化、首个管理员创建 |
| `dopusk admin` | 应急维护命令 |

```
 browser ──HTTPS──> api ──SQL──> PostgreSQL <──SQL── worker ──> target systems (via connectors)
                     │                                 └──────> notifications (email, messenger)
                     └─sign-in──> IdP, GitHub (sign-in only)
```

- `api` 与 `worker` 仅通过数据库通信。
- 只有 `worker` 会访问外部系统并持有连接器凭据；数据库不保存任何密钥。
- 状态变更、审计记录与后台任务在同一个事务中写入（基于 pg-boss 的事务型发件箱）。

详细信息：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

在管理员于初始设置向导中选择发送之前，匿名使用统计保持关闭（见 [TELEMETRY.md](docs/TELEMETRY.md)，英文）。

## 技术栈

| 层级 | 选型 |
|---|---|
| 运行时 | Bun、TypeScript、Bun workspaces |
| API | Elysia + Eden Treaty、zod |
| 数据存储 | PostgreSQL、Kysely、pg-boss |
| 认证 | better-auth（OIDC 与 GitHub OAuth、admin 插件） |
| 前端 | React、Vite、TanStack Router / Query / Form / Table、Base UI、Tailwind CSS |
| 可观测性 | LogTape、OpenTelemetry、Prometheus 指标 |
| 交付 | GHCR 容器镜像、Helm chart、Docker Compose |

精确版本锁定：[docs/STACK.md](docs/STACK.md)。

## 发布状态

dopusk 已可供中小型工程团队用于生产环境，已有一套部署在生产环境中运行。dopusk 定期发布 CalVer 版本（`YYYY.M.MICRO`）。可在 [GitHub Releases](https://github.com/nottoad/dopusk/releases) 查看已发布版本与更新说明。

- **升级。** 可以跳过版本：`migrate` 会按顺序执行所有待执行的数据库迁移。请阅读每个被跳过版本的更新说明，并在每次升级前备份数据库（[升级](docs/zh/INSTALL.md#升级)）。
- **支持。** 修复（包括安全修复）只发布在最新版本中。
- **维护。** 由一位维护者审阅并合并每一项变更。

## 快速开始

可以先在浏览器中试用[在线演示](https://dopusk.dev/demo/)：使用虚构数据的面板，无需安装，也不会保存任何内容。点击 [在 Codespaces 中打开](https://codespaces.new/nottoad/dopusk?quickstart=1) 即可使用示例数据运行最新版本。面板启动后，按[转发地址说明](docs/zh/INSTALL.md#在-github-codespaces-中体验)执行下方的登录与申请体验步骤。

本地体验环境通过 Docker Compose 启动 PostgreSQL、Keycloak 测试 realm、Mailpit、GitLab 模拟服务、`api` 与 `worker`。以下步骤将带您从克隆仓库到完成一次由 dopusk 申请、审批并授予权限的全流程。

**准备工作**

- 已安装 Bun 与 Docker Compose（`docker compose version`），且 Docker 守护进程正在运行。
- `127.0.0.1` 上的空闲端口（本地体验环境不对外网暴露）：`3000` 面板、`8080` Keycloak、`8025` Mailpit、`1025` SMTP、`5432` PostgreSQL、`8089` GitLab 模拟服务、`9464` 指标端点。若端口冲突，可设置对应的 `DOPUSK_STAND_*_PORT` 变量（[变量列表](deploy/compose/README.md#urls)）。
- 支持无痕/隐私窗口的浏览器。

```sh
git clone https://github.com/nottoad/dopusk.git && cd dopusk
bun install
bun run stand:up     # 构建镜像、启动服务、配置 Keycloak，完成后打印访问地址与测试账号
bun run stand:seed   # 写入示例权限目录、系统负责人以及 @example.com 自助注册规则
```

首次执行 `stand:up` 会构建镜像，耗时较长。请务必同时运行 `stand:seed`：在此之前仅管理员可以登录。

### 试用：`carol` 获取 Dev Team 权限

所有测试账号的密码均为 `test-user-password`。退出 dopusk 时不会自动注销 Keycloak 会话，且同一浏览器配置文件下的隐私窗口通常会共享 Cookie，导致第二个窗口仍以 `carol` 身份登录。请为每个账号使用独立的会话：不同的浏览器、独立的浏览器配置文件，或在切换账号时访问 <http://localhost:8080/realms/dopusk-test/protocol/openid-connect/logout> 退出 Keycloak 会话（需确认注销）。以下地址使用默认端口；如果您修改过端口，请以 `stand:up` 输出的地址为准。

1. 在第一个浏览器的隐私窗口打开 <http://localhost:3000>，点击 **Sign in with SSO** 并以 `carol` 身份登录。
2. 打开 **Catalog**，在 *Dev Team* 行点击 **Request**，选择有效期、填写申请理由并点击 **Send request**。
3. 在第二个浏览器（或独立配置文件）中以系统负责人 `alice` 身份登录。打开 **Approvals**（*Awaiting me*）并批准该申请。
4. 回到 `carol` 的窗口，打开 **My access**：当 `worker` 完成授予后，*Dev Team* 会显示为生效状态。可在 <http://localhost:8025> 的 Mailpit 中查看 dopusk 在流程中发送的所有邮件。
5. 打开 Keycloak 控制台 <http://localhost:8080/admin/master/console/#/dopusk-test/groups>，使用 `admin` 和密码 `test-bootstrap-admin-password` 登录（这是测试环境的 Keycloak 管理员，而非 dopusk 账号）。此时 **dev-team** → **Members** 中已经包含 `carol`（初始时她仅属于 `/qa-team`）。

使用 `bun run stand:down` 停止本地体验环境；`bun run stand:reset` 可从初始配置重建环境。端口、账号、Mailpit 与时间快进说明见 [deploy/compose/README.md](deploy/compose/README.md)。面板使用说明见 [用户指南](docs/zh/USER.md)。

运行依赖：Bun 与 Docker。部署文档请参考 [docs/zh/INSTALL.md](docs/zh/INSTALL.md)（Kubernetes、Helm chart）、[deploy/compose/minimal/README.md](deploy/compose/minimal/README.md)（单机 Docker Compose）或 [deploy/compose/full/README.md](deploy/compose/full/README.md)（单机完整演示栈，包含 Keycloak、Mailpit、Prometheus 与 Grafana，仅用于演示，不用于生产）。

## 文档

按读者角色划分的完整文档索引：[docs/index.md](docs/index.md)（英文）与 [docs/zh/index.md](docs/zh/index.md)（简体中文索引）。暂无中文译本的文档在下方标注“（英文）”。

**使用与运维**

| 文档 | 适用内容 |
|---|---|
| [用户指南](docs/zh/USER.md) | 申请、延期与审批权限；我的权限；人员列表 |
| [管理员指南](docs/zh/ADMIN.md) | 角色、设置、权限目录、导入、权限漂移、密钥轮换 |
| [接入迁移](docs/ADOPTION.md)（英文） | Terraform `removed` 代码块、导入以及从 `observe` 到 `enforce` 的渐进上线 |
| [安装指南](docs/zh/INSTALL.md) | Kubernetes、Helm values、密钥、连接器校验；[单机 Docker Compose](deploy/compose/minimal/README.md)；[单机完整演示栈](deploy/compose/full/README.md) |
| [运维手册](docs/runbooks/index.md)（英文） | 服务故障、连接器异常、凭据泄露与恢复流程 |
| [本地体验环境](deploy/compose/README.md)（英文） | Docker Compose 体验环境、测试账号、时间快进 |

**开发与贡献**

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md)（英文） | 系统架构、数据模型、状态机、可靠性保证、连接器与风险分析 |
| [adr/](docs/adr/)（英文） | 架构决策记录（ADR） |
| [API.md](docs/API.md)（英文） | 规范 HTTP 路由表与错误响应结构 |
| [MCP.md](docs/MCP.md)（英文） | `/mcp` 处的 MCP 端点、限定作用域凭据与工具列表 |
| [STACK.md](docs/STACK.md)（英文） | 技术栈与锁定版本 |
| [TESTING.md](docs/TESTING.md)（英文） | 测试策略与最小自动化测试范围 |
| [UI.md](docs/UI.md)（英文） | Web 面板设计令牌、界面层级、组件、页面模板、交互规则与图形规范 |
| [apps/site/](apps/site/README.md)（英文） | 官网 `dopusk.dev`：基于面板样式的英文、俄文、简体中文与日文静态页面 |
| [apps/telemetry/](apps/telemetry/README.md)（英文） | 使用统计接收器、数据保留、本地测试与部署 |
| [WRITING.md](docs/WRITING.md)（英文） | 界面文案规范、模板、系统原因目录与 RU → EN 术语表 |
| [GLOSSARY.md](docs/zh/GLOSSARY.md) | 简体中文规范术语表与排版约定 |
| [design/logo/](docs/design/logo/index.md)（英文） | dopusk 标志与图形资产 |

**本地体验环境：** [快速开始](#快速开始) · **参与贡献：** [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md)

## 参与贡献

欢迎提交 Issue 与 Pull Request；维护者会审阅并合并每一项变更。
提问与分享想法请前往 [GitHub Discussions](https://github.com/nottoad/dopusk/discussions)。
请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)：了解项目规范、本地检查命令、Conventional Commits 以及
DCO 签署要求（`git commit -s`，无需签署 CLA）。如需搭建开发环境，请参照 [快速开始](#快速开始)。
面向人类贡献者与 AI 智能体的规则见 [AGENTS.md](AGENTS.md)。

项目参与受 [行为准则](CODE_OF_CONDUCT.md) 约束。如发现安全漏洞，请按照 [SECURITY.md](SECURITY.md) 的说明通过 GitHub 私有漏洞报告渠道提交，切勿在公开 Issue 中披露。

[![Repobeats 分析：提交、拉取请求、议题和主要贡献者](https://repobeats.axiom.co/api/embed/d7613c73c35ed3085cf35b680bf7a6579d380e44.svg "Repobeats analytics image")](https://github.com/nottoad/dopusk/graphs/contributors)

## 许可证

[Apache License 2.0](LICENSE)。

[//]: # (dopusk-en-source: 83a9673e1333a5e7d7b76fe611222ed2c9dcdb0ff4b16527d0b3885c2a4d48ae)
