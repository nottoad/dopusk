---
title: "dopusk 文档"
---

[English](../index.md) · [Русский](../ru/index.md) · 简体中文 · [日本語](../ja/index.md)

# dopusk 文档索引

按读者角色整理的文档导航：普通用户与资源负责人、管理员与运维人员、以及开发贡献者。英文文档为单一事实来源；简体中文译本正在逐步补充，暂无中文译本的文档在下方标注“（英文）”。完整英文索引见 [docs/index.md](../index.md)；项目总览见 [README.zh.md](https://github.com/nottoad/dopusk/blob/main/README.zh.md)。

---

## 普通用户与资源负责人

| 文档 | 内容 |
|---|---|
| [USER.md](./USER.md) | 登录、界面语言与主题、**My access**（有效期、延期、主动放弃权限）、权限申请、申请跟踪与撤回、**People** 以及资源负责人审批 |

---

## 管理员与运维人员

| 文档 | 内容 |
|---|---|
| [ADMIN.md](./ADMIN.md) | 角色与访问控制、初始设置向导、注册模式、管理员设置、权限目录管理、导入、入职配置、离职回收、权限对账与漂移、连接器密钥轮换与备份 |
| [ADOPTION.md](../ADOPTION.md)（英文） | 基础设施即代码边界（Terraform `removed` 代码块）与 `import` → `observe` → `enforce` 渐进上线 |
| [INSTALL.md](./INSTALL.md) | Helm 与 Compose 安装、连接器配置、密钥、通知、使用统计、连接器校验与应急 CLI |
| [SECURITY-HARDENING.md](./SECURITY-HARDENING.md) | PostgreSQL、Ingress、Keycloak 与 SMTP 中继的混合 TLS 1.3 密钥交换、逐端点校验与上游依赖说明 |
| [MCP.md](../MCP.md)（英文） | MCP 传输协议、委托凭据、可用工具与审计归属 |
| [TELEMETRY.md](../TELEMETRY.md)（英文） | 匿名使用统计、上报字段、预览与关闭方式 |
| [运维手册](../runbooks/index.md)（英文） | 故障处置、数据库恢复、连接器凭据与 SSH CA 泄露应急及服务恢复流程 |
| [本地体验环境](https://github.com/nottoad/dopusk/blob/main/deploy/compose/README.md)（英文） | 用于本地测试的 Docker Compose 环境、测试账号、Mailpit 与时间快进；单机 [minimal compose](https://github.com/nottoad/dopusk/blob/main/deploy/compose/minimal/README.md) 与 [full 演示栈](https://github.com/nottoad/dopusk/blob/main/deploy/compose/full/README.md) |

---

## 开发与贡献者

| 文档 | 内容 |
|---|---|
| [GLOSSARY.md](./GLOSSARY.md) | 简体中文规范术语表与排版约定 |
| [ARCHITECTURE.md](../ARCHITECTURE.md)（英文） | 进程模型、信任边界、包分层、数据模型、状态机、可靠性保证、连接器、容量默认值与残余风险 |
| [adr/](../adr/)（英文） | [认证与事务型发件箱](../adr/0001-better-auth-and-pg-boss.md)、[Keycloak 服务客户端](../adr/0002-keycloak-service-client.md)、[GitLab 管理员令牌](../adr/0003-gitlab-admin-token.md)、[PostgreSQL 目标库](../adr/0004-database-access.md)、[Google Workspace](../adr/0005-google-workspace-service-account.md)、[GitHub App](../adr/0006-github-app.md)、[Kubernetes RBAC](../adr/0007-kubernetes-rbac.md)、[SSH 证书颁发机构](../adr/0008-ssh-certificate-authority.md)、[VPN 模块与配置文件分发](../adr/0009-vpn-module.md)、[Tailscale 与 Headscale](../adr/0010-tailscale-connector.md)、[网关上的 VPN 代理](../adr/0011-vpn-agent-on-gateway.md)、[静态 Astro 官网](../adr/0012-static-landing-page.md)、[OIDC 提供方列表](../adr/0013-oidc-provider-list.md)、[OIDC 邮箱信任与账号关联](../adr/0014-oidc-email-trust-and-linking.md) |
| [API.md](../API.md)（英文） | 规范 HTTP 路由表、访问控制规则、跨源请求校验与错误响应结构 |
| [STACK.md](../STACK.md)（英文） | 锁定的运行时、数据库与依赖库版本，以及“一项任务一个库”原则 |
| [TESTING.md](../TESTING.md)（英文） | 规范的“Tests — minimum”测试策略、测试分层、本地检查命令与非目标说明 |
| [UI.md](../UI.md)（英文） | Web 面板颜色令牌、界面层级、排版、`@dopusk/ui` 组件、页面模板、交互规则与 `dopusk-art` 图形规范 |
| [apps/site/](https://github.com/nottoad/dopusk/blob/main/apps/site/README.md)（英文） | 官网 `dopusk.dev`（英文、俄文、简体中文与日文）：构建、文案、`@dopusk/ui` 样式及链接校验 |
| [apps/telemetry/](https://github.com/nottoad/dopusk/blob/main/apps/telemetry/README.md)（英文） | 使用统计接收器、数据保留、本地测试与部署 |
| [WRITING.md](../WRITING.md)（英文） | 界面文案原则、模板、系统原因目录与 RU → EN 术语表 |
| [design/logo/](../design/logo/index.md)（英文） | 品牌字标、图形徽标 SVG、应用图标与 PNG 导出 |
| [screens/](https://github.com/nottoad/dopusk/tree/main/docs/screens) | 文档引用的 Web 面板参考截图 |
| [RELEASING.md](../RELEASING.md)（英文） | CalVer 版本号、**Release** 工作流、发布说明、历史版本修复、官网发布、Mintlify（`docs.dopusk.dev`）配置与发布校验 |

文档站点 `https://docs.dopusk.dev` 通过 [`docs/docs.json`](https://github.com/nottoad/dopusk/blob/main/docs/docs.json) 配置（以 `docs/` 为 Mintlify 根目录，直接从 `main` 分支发布，不保留带版本号的 Markdown 副本；连接 Mintlify GitHub App 与配置 `docs` DNS 记录属于 `maintainer-only`，详见 [RELEASING.md](../RELEASING.md#documentation-site-docs-dopusk-dev)）。仓库的贡献流程与智能体规范位于仓库根目录的 [CONTRIBUTING.md](https://github.com/nottoad/dopusk/blob/main/CONTRIBUTING.md) 与 [AGENTS.md](https://github.com/nottoad/dopusk/blob/main/AGENTS.md)（英文）。

[//]: # (dopusk-en-source: 6f0776334f33f3713e4db12a3567a152e153bec92b7b435756080d40fad9cec1)
