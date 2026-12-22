---
title: "安装 dopusk"
description: "通过 Helm 或 Compose 安装 dopusk，配置 Keycloak 与连接器、密钥和通知，并校验部署。"
---

`dopusk` 以单个容器镜像、一个 Helm chart 和一个 PostgreSQL 数据库的形式交付。实际部署方将自身的参数（`values`）保存在各自的 GitOps 仓库中，并将密钥保存在各自的密钥管理系统中：默认情况下，chart 不直接接收密钥明文，仅引用已有的 Kubernetes Secret；仅试用场景例外，可通过 `secrets.create` 生成（见[第 4 步](#4-密钥配置)）。

`deploy/examples/` 中的示例可作为配置起点：

| 文件 | 用途说明 |
|---|---|
| `values.example.yaml` | 带占位符的 Helm chart values：展示部署时需要填写的各项配置。 |
| `argocd-application.example.yaml` | Argo CD Application 示例：从 GHCR 拉取 chart，并从部署方自己的仓库读取 values。 |
| `externalsecret.example.yaml` | 三个 Kubernetes Secret（每个进程一个），由 External Secrets 从部署方的密钥管理系统同步创建。 |

CI 会将这三个示例文件与 Helm chart 一同渲染并校验；`bun run neutral:check` 确保其中不包含真实部署环境的名称、地址与密钥。

在不使用 Kubernetes 的场景下，`deploy/compose/minimal/` 可通过 Docker Compose 在单台主机上运行相同的三个进程——PostgreSQL、一次性 `migrate`、`api` 与 `worker`——公开地址与客户端 ID 配置在 `config.yaml` 中，密钥保存在 `.env` 中。如需接入 WireGuard、AmneziaWG 或 OpenVPN 网关，请使用 `deploy/compose/minimal/compose.vpn.yaml` 与 `deploy/compose/minimal/config.vpn.example.yaml`（详见[接入 VPN 网关（Compose）](#接入-vpn-网关compose)）；Helm chart 目前仍拒绝 `type: vpn`。下文第 [2 步](#2-keycloak-realm)、第 [3 步](#3-gitlab-令牌) 与第 [8 步](#8-首次登录) 同时适用于 Helm 与 Compose 部署；本页其余内容主要介绍 Helm chart 部署方式。`deploy/compose/full/README.md` 额外包含带演示 Realm 的 Keycloak、Mailpit、Prometheus 与 Grafana，便于在单机完整体验功能，但仅限演示用途，不可用于生产。

## 在 GitHub Codespaces 中体验

如需在正式安装前先体验界面与流程，可[在 GitHub Codespaces 中打开仓库](https://codespaces.new/Nottoad/dopusk?quickstart=1)（即 `README.zh.md` 中的按钮）。每次启动 codespace 时，`.devcontainer/devcontainer.json` 会拉取 `ghcr.io/nottoad/dopusk:latest`，启动本地体验环境并导入示例权限目录。该镜像标签跟随 `main` 分支的最新正式发布版本。可参照`README.zh.md`中的测试账号与操作流程进行体验。

- 首次启动需要数分钟：系统会创建 codespace、执行 `bun install`、拉取体验环境镜像并导入 Keycloak Realm。当 3000 端口就绪后，浏览器新标签页会自动打开 Web 面板；创建日志末尾会输出访问地址及测试账号。
- 在 codespace 内部，体验环境通过端口转发地址而非 `localhost` 提供服务：Web 面板为 `https://<codespace>-3000.app.github.dev`，Keycloak 为 `-8080`，Mailpit 为 `-8025`。登录回调、邮件内链接以及 `stand:seed` 均使用上述地址，您也可以在 **Ports** 标签页查看这三个地址。执行快速开始步骤时，请用它们替换 `http://localhost:<port>`。
- 这些端口默认保持私有：仅登录您本人 GitHub 账号后方可打开。由于体验环境使用固定测试密码，请勿将端口设为公开。
- codespace 运行在您的 GitHub 账号下并消耗您的 Codespaces 配额；仓库未启用 prebuilds。体验完成后请及时停止或删除 codespace。
- 若需将更新后的 `devcontainer.json` 应用到已有 codespace，请先拉取最新代码并执行一次 **Codespaces: Rebuild Container**。重启 codespace 时会自动拉取新的 `dopusk` 发布版本。
- codespace 中的 `stand:*` 命令默认使用已发布的容器镜像。如需运行您自己的本地改动，可执行 `DOPUSK_STAND_IMAGE=dopusk:stand DOPUSK_STAND_SKIP_BUILD= bun run stand:up` 构建本地镜像。

## 准备工作

- **支持强制执行 NetworkPolicy 的 Kubernetes CNI：** Helm chart 为每个进程提供独立的 NetworkPolicy 并默认启用。Web 面板通过 Ingress 或 Gateway API `HTTPRoute` 对外提供 HTTPS 访问（见[公开面板](#公开面板)）。
- **Argo CD** 或 **Helm** 命令行安装工具（chart 使用 Helm 4.3.1 进行校验）。
- **External Secrets Operator** 或其他可在命名空间中预先创建三个 Secret 的工具；试用时也可由 chart 根据 values 自动创建（第 4 步）。
- **PostgreSQL 18**（需包含 ICU 支持，官方安装包、官方镜像及 CloudNativePG 镜像均已内置）：1 个数据库与 2 个登录角色（第 1 步）。
- **登录身份提供方：** [Keycloak Realm](#2-keycloak-realm) 或 [Google Workspace](#google-workspace)。
- **GitLab**（若需接入）：一个专用的管理员账号及访问令牌（第 3 步）。
- **位于 GHCR 的镜像与 Helm chart：** `ghcr.io/nottoad/dopusk` 与 `oci://ghcr.io/nottoad/charts/dopusk`，可直接拉取或通过部署方的私有镜像缓存代理拉取（第 6 步）。镜像同时发布 `linux/amd64` 与 `linux/arm64` 架构：同一标签为多架构索引，容器运行时会自动拉取匹配节点架构的镜像。

## 进程与密钥

| 进程 | 命令 | 职责 | 所需密钥 |
|---|---|---|---|
| `api` | `dopusk api` | 提供 HTTP API、OIDC 与 GitHub 登录及 Web 面板服务 | 应用角色数据库连接串、会话密钥、登录客户端密钥 |
| `worker` | `dopusk worker` | 任务队列、定时调度、权限对账、通知发送、调用各目标系统连接器 | 应用角色数据库连接串、各连接器密钥、通知渠道 Webhook、SMTP 密码 |
| `migrate` | `dopusk migrate` | 数据库迁移、队列初始化、系统记录同步、首位管理员引导；在安装和升级前运行 | Schema 拥有者数据库连接串 |

仅有 `worker` 持有各目标系统连接器的密钥。`api` 仅在登录阶段向集群外发起请求：其 NetworkPolicy 仅允许出站访问数据库、身份提供方（IdP）与 DNS。应急命令行操作在 `api` 的 Pod 内执行。

### 匿名使用统计与出站流量

在管理员于初始设置向导（**Sign-in** 步骤）、**Settings → Usage statistics** 或管理员页面提醒中选择 **Send anonymous usage reports** 之前，匿名使用统计保持关闭；选择 **Don’t send** 不会生成实例 ID 也不会发送任何内容。已有部署经迁移 `042_telemetry_consent` 升级后，系统会重置已保存的选择并清除已存实例 ID，以重新询问管理员。经允许后，`worker` 每天一次通过 HTTPS 向 `telemetry.dopusk.dev/v1/report` 发送[匿名使用统计](../TELEMETRY.md)。该连接受 Helm chart 中 `worker` 的出站网络策略控制；若接收端不可达，`worker` 会跳过本次上报。如需在 Helm 部署中全局禁用且不再于面板中询问，请设置 `telemetry.enabled: false`；非 Helm 部署请在 `api` 与 `worker` 中设置环境变量 `DOPUSK_TELEMETRY=off`（或在配置文件中设置 `telemetry.enabled: false`）。

### Worker 云身份认证

Helm chart 会为 `worker` 创建专用的 ServiceAccount（名称与 `worker` Deployment 一致）。如需绑定云厂商身份（如 AWS IAM Role），请将身份关联到该 ServiceAccount，并在 `worker.serviceAccount.annotations` 下添加对应注解（例如 `eks.amazonaws.com/role-arn`）。若云身份提供方需要显式投射令牌，请设置 `worker.serviceAccount.projectedToken.enabled: true`，指定 `audience`，并将 `path` 设为专用目录下的绝对文件路径。该令牌默认关闭，启用时 chart 会以只读方式挂载到 `worker` 中。`api` 与 `worker` 均默认禁用自动挂载 Kubernetes API 令牌。

### 密钥清单

| Secret | 键（Key） | 所属进程 | 内容 |
|---|---|---|---|
| `dopusk-api-secrets` | `DOPUSK_DATABASE_URL` | `api` | 应用角色的数据库连接字符串 |
| | `DOPUSK_AUTH_SECRET` | `api` | 会话签名密钥：随机字符串，至少 32 个字符（`openssl rand -base64 32`） |
| | `DOPUSK_OIDC_CLIENT_SECRET` | `api` | OIDC 登录客户端的密钥 |
| | `DOPUSK_GITHUB_OAUTH_SECRET` | `api` | GitHub 登录应用的密钥；仅当 `type: github` 的提供方引用该变量时需要 |
| `dopusk-worker-secrets` | `DOPUSK_DATABASE_URL` | `worker` | 与 `api` 相同的应用角色数据库连接字符串 |
| | `DOPUSK_KEYCLOAK_CLIENT_SECRET` | `worker` | Keycloak 服务客户端密钥 |
| | `GITLAB_ADMIN_TOKEN` | `worker` | 专用 GitLab 管理员账号的访问令牌 |
| | `DOPUSK_GOOGLE_WORKSPACE_KEY` | `worker` | Google Workspace 连接器的服务账号 JSON（若已配置） |
| | `DOPUSK_GITHUB_KEY` | `worker` | GitHub App 的 RSA 私钥 PEM（若已配置） |
| | `DOPUSK_PG_DEV_URL` | `worker` | 已配置的 PostgreSQL 目标库连接串（`secrets.urlEnv`） |
| | `DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET` | `worker` | 已配置的 Tailscale tailnet 的 OAuth 客户端密钥 |
| | `DOPUSK_HEADSCALE_API_KEY` | `worker` | 已配置的 Headscale 服务端 API 密钥 |
| | `DOPUSK_SENTRY_TOKEN` | `worker` | Sentry 内部集成的认证令牌（若已配置） |
| | `DOPUSK_SSH_PROD_CA_KEY` | `worker` | 已配置的 SSH CA 的 Ed25519 CA 私钥 PEM（`secrets.caPrivateKeyEnv`） |
| | `DOPUSK_NOTIFY_WEBHOOK_URL` | `worker` | 即时通讯或 Webhook 通知渠道的入站地址；仅当 `notify.channels` 中引用了该变量时需要 |
| | `DOPUSK_SMTP_USER` | `worker` | 启用邮件通知且设置 `notify.email.smtp.userEnv` 时的 SMTP 中继账号示例变量名 |
| | `DOPUSK_SMTP_PASSWORD` | `worker` | SMTP 中继账号密码；与 `notify.email.enabled`、SMTP `user`/`userEnv` 及 `secrets.worker.smtp.enabled` 配合使用 |
| `dopusk-migrate-secrets` | `DOPUSK_DATABASE_URL` | `migrate` | Schema 拥有者的数据库连接字符串 |

在 Helm chart 之外配置的连接器（即在 `config.yaml` 中配置的 `kubernetes` 与 `vpn`）同样仅将密钥（`DOPUSK_KUBERNETES_TOKEN`、`DOPUSK_VPN_CLIENT_KEY` 以及 OpenVPN 密钥）注入 `worker`。

Secret 名称、键名以及连接器环境变量名均可在配置中自定义（`secrets.*`、`systems[].secrets`）；上表展示的是示例配置所采用的默认值。数据库本身不存储任何密钥。

禁止在 `systems[].connection` 中直接填入明文密钥（诸如 `agentClientKey`、`openvpnCaKey`、`openvpnTlsCryptKey`、`presharedKey`、`tlsCryptKey` 或 `passphrase` 等键会在加载配置时被拒绝）；`systems[].secrets` 仅保存环境变量名称。只有 `worker` 会读取并校验 `systems[].secrets` 中列出的每一个环境变量——若在 `api` 环境中设置连接器密钥会在启动时触发告警，而 `migrate` 完全不读取这些变量。关于 VPN 网关（含 OpenVPN）的密钥配置，见[接入 VPN 网关（Compose）](#接入-vpn-网关compose)与 `deploy/compose/minimal/compose.vpn.yaml`。

## 安装顺序

### 1. 数据库

创建一个 PostgreSQL 数据库和两个登录角色：

- **Schema 拥有者（schema owner）：** 拥有数据库 Schema；由 `dopusk migrate` 使用该角色连接。
- **应用角色（application role），名称固定为 `dopusk_app`：** 由 `api` 与 `worker` 使用该角色连接，该名称已在代码中固定。

每次运行 `dopusk migrate` 时，都会自动为应用角色授予所需权限：应用表的读写权限、审计日志的写入与读取权限、`pgboss` Schema 的使用权限以及迁移历史表的只读权限。请在首次安装前创建好该角色；若后续才创建，将在下一次升级迁移时获得授权。

数据库由外部独立提供，备份同样由部署方负责：需每日备份并至少完成一次经过验证的恢复演练。`db.maxConnections`（默认 `10`）设置每个进程的应用连接池大小；此外 `api` 和 `worker` 还会各自打开一个独立的 `pg-boss` 连接池（未覆盖其大小，采用 `node-postgres` 默认的 10 个连接，因此每个 `api` 或 `worker` Pod 最多占用 `db.maxConnections + 10` 个连接，`migrate` 在迁移期间也会短暂打开两个连接池）。请确保所有 `api` 副本、`worker` 与 `migrate` 的连接总和低于 PostgreSQL 服务端的 `max_connections` 上限。请直接连接 PostgreSQL（或通过会话模式（session-mode）连接池连接），切勿使用事务模式（transaction-mode）连接池，因为 `pg-boss` 和咨询锁（advisory lock）依赖会话级状态。

可在 `DOPUSK_DATABASE_URL` 连接串中通过 `sslmode` 配置前往 PostgreSQL 的 TLS（例如 `?sslmode=verify-full` 或 `?sslmode=require`）。若使用私有 CA，请通过 `*.extraVolumes` 与 `*.extraVolumeMounts` 挂载 CA 证书，并在连接串中通过 `sslrootcert`（`PGSSLROOTCERT`）或通过 `*.extraEnv` 设置 `NODE_EXTRA_CA_CERTS` 传入证书路径。

### 2. Keycloak Realm

要求 Keycloak 26.8.2 或更高版本：服务客户端基于细粒度管理权限 v2（FGAP v2）进行配置，而 26.8.2 修复了该权限模型中的已知安全漏洞。

**Realm 设置**

1. Admin permissions：开启（Realm settings → General）。
2. Self-registration：关闭。
3. User profile：将 `email` 属性设为对普通用户只读，仅管理员可编辑。
4. SMTP：完成配置。新创建账号需通过 Realm 的“设置密码”邮件接收初始密码；未配置 SMTP 将导致入职配置失败。

**登录客户端。** 创建一个机密客户端（confidential client，例如 `dopusk-web`），开启 standard flow，并将重定向 URI 设为 `{app.baseUrl}/api/auth/callback/keycloak`。将其客户端 ID 填入 `auth.providers[].clientId`，密钥填入 `DOPUSK_OIDC_CLIENT_SECRET`，Realm 的签发方地址填入 `auth.providers[].issuer`。

如需接入其他 OIDC 签发方，可设置 `auth.providers[].issuer`、`auth.providers[].clientId` 以及一个稳定的 `auth.providers[].id`，并在签发方处注册精确的重定向 URI `{app.baseUrl}/api/auth/callback/{auth.providers[].id}`。对已有部署请保持提供方 `id` 稳定，因为它会作为已存储登录账号标识的一部分。

如需限制必须使用特定 Google Workspace 域名登录，可将 `auth.providers[].hostedDomain` 设为该域名。身份提供方必须在经过校验的 ID 令牌中返回匹配的 `hd` 声明（忽略大小写），同时 `dopusk` 也会在授权请求中附带 `hd` 作为提示。该校验在首位管理员引导与注册模式规则之前执行。

`auth.providers[]` 中的 OIDC 条目需包含 `id`、`name`、`type: oidc`、`issuer`、`clientId` 与 `clientSecretEnv`。可选的 `system` 字段将该提供方关联到对应的 `systems[].code`：按提供方 `sub` 检索与更新外部账号时仅作用于该系统；若某个 OIDC 签发方没有对应连接器，可省略 `system`。`auth.identitySystem` 仍作为入职配置所使用的主身份系统。

可选字段 `emailTrust` 用于配置 `dopusk` 是否信任该提供方返回的邮箱地址（默认为 `claim`）：

- `claim`（`type: oidc` 的默认值）：仅当提供方声明 `email_verified: true` 时信任该邮箱。
- `always`：无需 `email_verified` 声明即视为已验证邮箱（仅用于不会返回该声明的可信企业目录，如 Microsoft Entra ID）。
- `never`：从不将该邮箱用于人员匹配、`domain` 注册、`bootstrapAdmin` 或账号关联（适用于用户可自行修改邮箱的公共服务）。

当已存在 `auth_user` 的用户通过第二个 `emailTrust` 信任其邮箱的提供方登录（且现有用户的邮箱同样已验证）时，`dopusk` 会将第二个提供方的账号（`auth_account`）关联至现有用户，并在审计日志中记录 `auth_account.linked`。请仅对企业级身份提供方启用 `claim` 或 `always`：整体登录安全性取决于允许按邮箱关联账号的最弱提供方。

邮箱从不被信任的提供方（所有 `type: github` 提供方，或 `emailTrust: never` 的 OIDC 提供方）不会在登录时自动关联。用户需改为在个人资料中自行关联：打开 **My sessions**，点击该提供方旁的 **Connect**，然后在提供方处确认账号。由发起关联的当前会话决定谁获得该登录方式；账号邮箱既不被信任也不参与比对，已关联到其他用户的 GitHub 账号会以 `sign_in_method_in_use` 拒绝。详见[登录方式](./ADMIN.md#登录方式)。

从旧版本单提供方配置升级时，请将原字段迁入 `auth.providers[]` 列表，并将原 `auth.providerId` 保留为 `id`（旧版默认值为 `keycloak`）。已保存的登录账号依赖该 ID，修改它将导致原有用户无法登录。旧配置字段以及 `DOPUSK_AUTH_ISSUER` / `DOPUSK_AUTH_CLIENT_ID` 在启动时会被拒绝；若数据库中存在引用了未配置提供方 ID 的登录账号，`api` 会在启动时输出告警。

例如，在 Keycloak 之外将 GitLab 也添加为另一个 OIDC 登录提供方：

```yaml
auth:
  identitySystem: keycloak
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
      emailTrust: claim
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_GITLAB_OIDC_SECRET
      system: gitlab
      emailTrust: claim
```

在 GitLab 中注册 `{app.baseUrl}/api/auth/callback/gitlab`，请求 `openid`、`profile` 与 `email` scope，并将该客户端密钥注入 `api`。任何标准 OIDC SSO 系统均可按相同方式配置。请将每个签发方及其 discovery、token、user-info 与 JWKS 端点加入 `api` 的出站允许列表；在 Helm 中可通过 `networkPolicy.api.additionalIdps` 添加额外目标。

**登录时强制校验令牌声明（`require`）。** 任何 `type: oidc` 提供方均可配置可选的 `require` 块，包含 `claim`（已验签 ID 令牌中的精确声明名称）与 `anyOf`（非空的允许字符串值列表）。ID 令牌中该声明可以是单个字符串或字符串数组；只要至少有一个值精确匹配即放行登录，否则在创建或修改任何数据库记录之前即以 `membership_required` 拒绝登录。`dopusk` 仅从经过验签的 ID 令牌读取该声明——绝不读取 `userinfo`、访问令牌或回调请求数据。配置 `require` 时，提供方必须在 ID 令牌中包含 `email`（与 `hostedDomain` 相同），否则登录会因 `unable_to_get_user_info` 失败。该校验在每次登录（首次和后续登录）时均会执行，而已打开的现有会话在 `auth.sessionLifetime`（默认 12 小时）到期前仍保持有效；如需立即吊销会话，请使用 **Block sign-in** 或执行离职回收。

- **GitLab** —— 在 `claim` 中使用 `groups_direct` 填写直接群组路径（GitLab 会将 `groups_direct` 写入 ID 令牌，而包含继承关系的 `groups` 仅由 `userinfo` 返回、`require` 不会读取；仅当您的签发方确实在 ID 令牌中签发 `groups` 时才使用 `claim: groups`）：

  ```yaml
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_GITLAB_OIDC_SECRET
      system: gitlab
      emailTrust: claim
      require:
        claim: groups_direct # 或当 ID 令牌中包含 groups 时使用 `groups`
        anyOf: [platform/dopusk]
  ```

- **Keycloak** —— 在登录客户端（`dopusk-web`）中添加 **Group Membership**（`oidc-group-membership-mapper`）或角色协议映射器，并开启 **Add to ID token**，以输出扁平化的 `groups`（按需开启完整路径）或 `roles` 声明：

  ```yaml
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
      require:
        claim: groups
        anyOf: [/dopusk-users]
  ```

- **Microsoft Entra ID** —— 在应用注册中配置 `groups` 令牌声明或应用角色（`roles`），若租户未返回 `email_verified`，请设置 `emailTrust: always`。Entra ID 会对 ID 令牌中的群组数量施加限制（超过 200 个群组时会触发超限指示器 `_claim_names` / `hasgroups` 并省略 `groups` 声明），导致基于 `groups` 的 `require` 校验拒绝登录；建议优先使用应用角色（`roles`）或在企业应用中配置仅下发已分配的安全组，以保持在限制之内：

  ```yaml
    - id: entra
      name: Microsoft Entra ID
      type: oidc
      issuer: https://login.microsoftonline.com/<tenant-id>/v2.0
      clientId: <app-client-id>
      clientSecretEnv: DOPUSK_ENTRA_OIDC_SECRET
      emailTrust: always
      require:
        claim: roles # 或群组数未超限时使用 `groups`（填写群组 ID）
        anyOf: [dopusk.member]
  ```

**GitHub 登录。** `type: github` 的提供方通过 GitHub OAuth 登录，适用于团队以 GitHub 为中心的场景。该类型需包含 `id`、`name`、`clientId` 与 `clientSecretEnv`。请在您自建的 GitHub App 或 OAuth 应用上登记精确的回调地址 `{app.baseUrl}/api/auth/callback/{id}`；该应用须独立于 GitHub 连接器所用的 App（后者的私钥归 `worker` 持有）。请放行 API 到 `github.com`（用于 `/login/oauth/access_token` 的 OAuth 授权码交换）与 `api.github.com`（或 `baseUrl` 指定的 GitHub Enterprise Server 主机）的出站流量。

```yaml
    - id: github
      name: GitHub
      type: github
      clientId: <client-id-of-the-sign-in-app>
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET
      system: github
      require:
        org: example
        teams: [platform]
```

- 仅依据数字形式的 GitHub 用户 ID 匹配人员。登录名与邮箱地址从不用于匹配、注册或关联，因此该类型的 `emailTrust` 始终为 `never`，不可设为其他值。
- 可选的 `system` 将提供方关联到 `github` 系统。首次登录时，若人员尚无登录用户、其在该系统的账号具有相同的 GitHub ID 且账号关联可信，dopusk 会关联该人员。由 dopusk 创建账号、快照确认账号邮箱、导入授权或人员导入标记均可建立信任。依靠后两种依据时，该人员必须没有邮箱，或邮箱与账号的 `synced_email` 一致。未设置 `system` 时不按账号匹配，首次登录需使用 `open` 注册模式。
- 可选的 `require` 将登录限制为指定组织（`org`）中至少属于 `teams` 内一个团队的成员；团队写作 `org/team-slug`，或在设置了 `org` 时直接写作 `team-slug`。成员资格必须处于有效状态，待处理的邀请不计入。`dopusk` 在每次登录及每次显式关联时都会查询 GitHub API，响应失败或过慢则以 `membership_required` 拒绝。
- `baseUrl` 为 GitHub Enterprise Server 的 API 地址（例如 `https://github.example.com/api/v3`），默认为 `https://api.github.com`。`scopes` 默认为 `read:org` 与 `user:email`。

**连接器的服务客户端。** 完整的策略与权限配置方案见 [`adr/0002-keycloak-service-client.md`](../adr/0002-keycloak-service-client.md)，要点如下：

- 创建一个机密客户端（例如 `dopusk-service`），开启 Service Accounts，关闭 Standard flow 与 Direct access grants，关闭 Full scope allowed，配置默认客户端作用域 `kc-admin-api`，并仅为其服务账号授予 `realm-management:view-realm` 角色。
  该客户端的密钥存入 `DOPUSK_KEYCLOAK_CLIENT_SECRET`（位于 `dopusk-worker-secrets` 中，仅传递给 `worker`；登录客户端密钥 `DOPUSK_OIDC_CLIENT_SECRET` 则保存在 `dopusk-api-secrets` 中供 `api` 使用）。
  在 Helm values 中，它对应 `type: keycloak` 的目标系统：`connection.baseUrl`、`connection.realm`、`connection.clientId`；其 `code` 与 `auth.identitySystem` 对应。

```yaml
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-service
      protectedAccounts:
        - break-glass
        - dopusk-admin
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

- **允许的操作：** Realm 内所有用户的管理（创建、加入群组、禁用、结束会话、发送“设置密码”邮件、映射与移除直接角色）、所有群组的管理（创建、管理成员）、为群组和未受保护用户分配角色、查看客户端。
- **对受保护账号的定向拒绝策略：** 服务客户端可以读取受保护用户信息并管理其普通群组成员关系，但不能修改、禁用、重置密码或变更这些账号的直接角色。配置方案会自动保护持有高权限角色的用户，同时必需的 `protectedUsernames` 列表还会加入 `dopusk` 管理员与应急账号；方案同时拒绝变更持有高权限角色的群组以及 `protectedGroups`（含其子群组）的成员关系。此外可在 `systems[].connection.protectedAccounts` 中列出需在 `dopusk` 内部一并保护的额外账号。
- **用户直接角色：** `systems[].connection.directRoles.mode` 默认为 `remove`（若部署环境在 `dopusk` 之外独立管理用户直接角色，请设为 `ignore`）。在 `remove` 模式下，回收授权时会同时移除被回收权限项对应的用户直接角色（Realm 默认角色和 `keep` 列表中的角色除外），且连接校验会提示缺少 `users_map_roles` 权限，直至对 Realm 重新运行完整的 `dopusk keycloak-setup`；设为 `ignore` 则跳过直接角色移除并抑制该项检查。`systems[].connection.directRoles.keep` 用于列出需原样保留的角色标识（`realm:<name>`、`client:<client>:<name>`）；Realm 默认角色无需列入。参见 [ADOPTION.md 第 4 节（Keycloak）](../ADOPTION.md#keycloak)。
- **权限目录中的复合角色（Composite roles）：** 创建或编辑权限项时，权限目录会立即按名称拦截禁止分配的角色（包括内置禁用列表及 `connection.forbiddenRoles`）。若某个复合角色在任意嵌套层级中包含了禁止角色，连接器会在每次快照刷新时识别并标记它，目录随后会拒绝这些被标记的复合角色。两项检查均会在去除首尾空格后比对角色名（大小写敏感）：仅首尾空格不同的角色同样被禁止。需要注意，复合角色识别仅在 Realm 角色变更后首次快照刷新成功才会生效；在此之前仅检查直接名称。`snapshot.interval`（默认 15 分钟）仅为调度间隔而非延迟上限——若刷新任务在队列中等待、失败或无法连接 Keycloak，保护生效时间会相应延后。在最近一次快照之后新建或修改的复合角色、以及尚未获取任何快照的 Realm 均无法提前捕获，已保存的权限项也不会重新校验直至再次编辑。因此，服务客户端本身的拒绝权限才是 Keycloak 内部的最终防线：每次变更角色后请重新运行服务客户端配置工具。
- **已接受的残余风险：** 在 Keycloak 26.8.2 中，针对未受保护账号，权限模型无法将“修改邮箱（并向新地址发送设置密码邮件）”及“重置密码”与“禁用账号”拆分开，因此服务客户端具备这两项能力；完整清单见 ADR 文档。
  缓解措施包括：对受保护账号配置拒绝策略、在 User profile 中将邮箱设为只读、将密钥隔离在 `worker` 中、对所有操作记录审计日志以及为密钥配置到期提醒。Keycloak 后续升级后应重新评估该项。

**应用配置方案。** 容器镜像内置了配置命令 `dopusk keycloak-setup`（源码仓库中为 `bun run keycloak:setup`）。该命令以 Keycloak 管理员身份或专为配置创建的客户端身份登录 `master` Realm，写入服务客户端的策略与权限，随后以服务客户端身份登录并探测实际权限边界。若服务账号仍持有除 `view-realm` 之外的 `realm-management` 角色，命令会在写入任何变更前直接拒绝执行。`--dry-run` 仅打印计划而不写入；`--protect-only` 仅重新同步受保护账号与高权限群组，保持允许策略不变。退出码含义：`0` 完成并校验通过，`1` 调用失败，`2` 被拒绝且未写入任何内容，`3` 已写入但探测发现服务客户端权限宽于预期。命令读取一个 YAML 配置文件、Keycloak 服务地址以及一组登录环境变量：

| 变量 | 说明 |
|---|---|
| `DOPUSK_KC_SETUP_CONFIG` | YAML 配置文件路径：包含 `realm`、`serviceClientId`、`protectedUsernames`（`dopusk` 管理员与应急账号）、`protectedGroups`（可选群组路径）、`forbiddenRealmRoles`、`forbiddenClientRoles` |
| `DOPUSK_KC_SETUP_BASE_URL` | Keycloak 服务地址，不含 `/realms` |
| `DOPUSK_KC_SETUP_ADMIN_USER`、`DOPUSK_KC_SETUP_ADMIN_PASSWORD` | `master` Realm 的管理员凭据 |
| `DOPUSK_KC_SETUP_CLIENT_ID`、`DOPUSK_KC_SETUP_CLIENT_SECRET` | `master` Realm 中拥有该管理员同等权限的客户端凭据，适用于不保留管理员账号的部署环境 |

请仅设置其中一组变量：若同时设置两组、仅设置某组中的单个变量，或两组均未设置，命令会在发起第一次调用前直接拒绝执行（退出码 `2`）。配置专用客户端创建在 `master` Realm 中：设为机密客户端（confidential），开启 service accounts，使其服务账号持有 `master` 的 `admin` 角色（或涵盖配置所需调用的细粒度管理员权限），并将内置的 `kc-admin-api` 客户端作用域分配为默认作用域。缺少该作用域时，Keycloak 26.8.2 会对所有 Admin REST API 调用返回 `401 Unauthorized`。客户端密钥与管理员凭据一样，仅存入该 Job 的 Secret 中，绝不会出现在命令输出里。

Helm chart 不会自动运行该命令。在 Kubernetes 中，请在 Realm 与服务客户端创建完成后，在发布命名空间中将其作为一次性 Job 运行。凭据应放入独立的临时 Secret 中，切勿写入 `api`、`worker` 或 `migrate` 的 Secret；按[第 4 步](#4-密钥配置)从文件创建并在运行后删除：

```sh
kubectl -n dopusk create secret generic dopusk-keycloak-setup --from-env-file=keycloak-setup.env
```

```yaml
# keycloak-setup.yaml: kubectl -n dopusk apply -f keycloak-setup.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: dopusk-keycloak-setup
data:
  keycloak-setup.yaml: |
    realm: main
    serviceClientId: dopusk-service
    protectedUsernames: [dopusk-admin, second-admin, break-glass]
    protectedGroups: []
    forbiddenRealmRoles: [platform-admin]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: dopusk-keycloak-setup
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: keycloak-setup
          image: ghcr.io/nottoad/dopusk:<appVersion of the chart>
          args: ["keycloak-setup"]    # 仅查看执行计划时改为 ["keycloak-setup", "--dry-run"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          env:
            - name: DOPUSK_KC_SETUP_CONFIG
              value: /etc/dopusk/keycloak-setup.yaml
            - name: DOPUSK_KC_SETUP_BASE_URL
              value: https://idp.example.com
          envFrom:
            - secretRef:
                name: dopusk-keycloak-setup    # DOPUSK_KC_SETUP_ADMIN_USER, DOPUSK_KC_SETUP_ADMIN_PASSWORD, or DOPUSK_KC_SETUP_CLIENT_ID, DOPUSK_KC_SETUP_CLIENT_SECRET
          volumeMounts:
            - name: config
              mountPath: /etc/dopusk
              readOnly: true
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: config
          configMap:
            name: dopusk-keycloak-setup
        - name: tmp
          emptyDir: {}
```

`kubectl -n dopusk logs job/dopusk-keycloak-setup` 输出末尾应显示 `Verified: the service client can do what dopusk needs and none of what the setup denies.`。如需再次执行，请先删除该 Job 再重新应用清单。chart 的 NetworkPolicy 不会选中此 Job；如果命名空间默认禁止出站流量，请放行其访问 Keycloak。若镜像来自私有镜像仓库，请按[第 6 步](#6-容器镜像)添加 `imagePullSecrets`。

每当增减 `dopusk` 管理员时，请更新 `protectedUsernames` 并使用 `--protect-only` 重新运行该 Job。在角色或群组成员关系变更后，以及升级到在方案中新增了权限（例如 `Users:map-roles`）的 `dopusk` 版本后，请重新运行完整 Job 以同步静态 FGAP 目标与作用域。完整运行始终会授予 `Users:map-roles`，无论 `directRoles.mode` 为何值；不希望授予该权限的部署可在每次完整运行后手动从 `dopusk-users-allow` 中移除 `map-roles` 作用域。`--protect-only` 在有无该作用域时均可通过校验。仅在测试 Realm 中结合[连接器校验](#连接器校验)的拒绝探针验证权限配置。

### 3. GitLab 令牌

- 使用实例的**专用管理员账号**：令牌绝不可归属于任何真实员工个人账号。
- 创建一个带有 `api` scope 的个人访问令牌；若实例启用了 Admin Mode，该令牌还需包含 `admin_mode`。面板中的连接检查会明确提示缺失的 scope。
- 有效期设为一年。令牌保存在密钥管理系统中，仅传递给 `worker`，并在到期或疑似泄露时进行轮换。将令牌到期日期写入 GitLab 系统的 `secretExpiresAt` 字段：`dopusk` 会在到期前 30 天与 7 天发出告警。
- 该令牌作用于整个实例。使用 `connection.scope.groups` 与 `connection.scope.projects` 限定单独纳管的目标；使用 `connection.scope.groupTrees` 纳管某群组及其全部子群组；如需一并包含这些群组树中的项目，设置 `connection.scope.treeProjects: true`（默认为 `false`）。使用 `connection.scope.usernamePrefix` 限制入职创建账号与离职禁用账号的用户名范围。在生产实例接入初期，建议仅从少量必要群组开始。
- 每次刷新快照时，连接器会标记 GitLab 识别为机器人（bot）或内部用户（internal user）的账号，权限对账会跳过它们的成员关系。
- **受保护账号：** 有效的 `dopusk` 管理员以及列在 `systems[].connection.protectedAccounts` 中的账号不会受到账号禁用和密码邮件操作影响；但其普通群组成员关系仍可参与对账和强制执行。GitLab 的 `root` 账号以及连接器自身的服务账号均受保护，不会修改其成员关系。已被禁用或封禁的管理员不再受账号禁用保护，以便完成离职回收。
- 配置 `connection.oidcProvider`（若需由 `dopusk` 自动创建缺失的 GitLab 账号，还需设置 `connection.createAccounts: true`）。
- GitLab 在每个关联账号中将身份提供方的标识保存为 `extern_uid`。默认情况下该值为 Keycloak 账号的 subject（`sub`）：`dopusk` 使用该值创建 GitLab 账号，并在快照关联人员时按该值匹配。若提供方配置了其他 `uid_field`（例如 `preferred_username`），请设置 `connection.oidcUidField: login`：`dopusk` 随后会在建号和匹配时改用 Keycloak 账号的登录名。该选项要求同时配置 `connection.oidcProvider`。若 Keycloak 账号缺少登录名，创建 GitLab 账号会失败并报告原因，而绝不会回退使用其 subject。

```yaml
systems:
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
      oidcProvider: keycloak
      scope:
        groups:
          - example/tooling
      protectedAccounts:
        - dopusk-admin
        - ci-bot
    secrets:
      tokenEnv: GITLAB_ADMIN_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

`dopusk-worker-secrets`（即 `secrets.worker.existingSecret`，仅注入 `worker`）中的密钥键为：`GITLAB_ADMIN_TOKEN`（`secrets.tokenEnv`）。

### Google Workspace

在 Google Cloud 项目中启用 Admin SDK API 并创建一个专用服务账号，为其分配用于读取用户与群组以及管理群组成员的自定义 Workspace 管理员角色。建议优先使用直接访问权限；如必须使用域范围委派（domain-wide delegation），请添加 `connection.delegatedAdmin` 指定专用 Workspace 用户邮箱，且仅授权 [ADR-0005](../adr/0005-google-workspace-service-account.md) 中列出的三个 scope。仅向负责授权委派的人类管理员授予 Super Admin 权限。将服务账号 JSON 凭证存入 `dopusk-worker-secrets`（`secrets.worker.existingSecret`）的 `DOPUSK_GOOGLE_WORKSPACE_KEY`（`secrets.serviceAccountKeyEnv`）键下，并在 `secretExpiresAt` 中设置到期或轮换日期。如果同时配置了 Google OIDC 登录，请将其 Web OAuth 客户端密钥存入 `dopusk-api-secrets`（例如 `DOPUSK_GOOGLE_OIDC_SECRET`）。

```yaml
systems:
  - code: workspace
    name: Google Workspace
    type: google-workspace
    connection:
      domain: example.com
      scope:
        groups: [engineering@example.com]
      forbiddenGroups: [workspace-admins@example.com]
    secrets:
      serviceAccountKeyEnv: DOPUSK_GOOGLE_WORKSPACE_KEY
    secretExpiresAt: "2027-03-01"
    reconcileCeiling: observe
```

`connection.domain` 为 Workspace 域名；可通过 `customerId` 指定整个 Workspace 客户范围以读取目录；`scope.groupDomain` 默认取主域名；`scope.groups` 与 `forbiddenGroups` 填写群组邮箱地址；`protectedAccounts` 可列出连接器必须保留其成员关系的账号地址或 ID。请在出站网络策略中允许 `worker` 通过 HTTPS 访问 `oauth2.googleapis.com` 与 `admin.googleapis.com`。

如需配置 Google 登录，请在 `auth.providers[]` 中添加一条提供方配置：`issuer: https://accounts.google.com`、`id: google`、`hostedDomain: example.com` 及 `system: workspace`，并设置独立的 Web 应用 OAuth 客户端的 `clientId`、`clientSecretEnv` 及其在 `api` 中的 OAuth 客户端密钥，将 `{app.baseUrl}/api/auth/callback/google` 注册为重定向 URI。同时允许 `api` 出站访问该签发方及其 discovery 文档中的 token、user-info 与 JWKS 端点。若从已有登录提供方迁移，请提前围绕已存储的提供方 ID 与账号关联关系做好规划。

在 Web 面板中运行 **Check connection**，刷新快照并打开 **Import**。该连接器仅管理群组的直接成员关系。离职回收会移除由 `dopusk` 管理的群组成员关系并阻止登录 `dopusk`；Workspace 账号本身请在 Google 管理后台中维护。未对应目录授权的外部成员在对账中会显示为多余权限（extra access）。包含间接成员的群组可处于 `observe` 模式；在启用自动 `enforce` 之前，当前快照必须仅包含直接成员。密钥轮换步骤见 [ADR-0005](../adr/0005-google-workspace-service-account.md)。

### GitHub

`dopusk` 通过安装在目标组织上的 GitHub App 连接 GitHub，从不使用个人访问令牌（[ADR-0006](../adr/0006-github-app.md)）。若仅用于快照与导入，请为该 App 授予组织权限 **Members: read**；若还需由 `dopusk` 授予与回收成员身份，请授予 **Members: write**。`worker` 会使用 App 的私钥签名请求并自行申请安装令牌（installation token）。

- `connection.org` 为 GitHub 组织的登录名（slug）。
- 设置 `connection.appId`（数字类型的 App ID）或 `connection.clientId`（App 的 Client ID）：两者必须且只能填写其一，`worker` 将用它作为鉴权 JWT 的签发者。
- `connection.installationId` 为可选字段。`worker` 始终会查询该组织的安装记录；若配置了该 ID，还会校验实际安装是否匹配，不匹配时以 `system_denied` 报错，从而将连接固定到该 App 的单个安装实例。[查找 Installation ID](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- `connection.scope.teams` 用于限制 `dopusk` 可管理的团队：省略表示全部团队，设为 `[]` 表示不管理任何团队。`scope.org: false` 会排除组织直接成员权限项，同时保留账号目录；若需授予/回收组织直接成员资格或从组织中离职回收账号，则必须设为 `scope.org: true`。`connection.protectedAccounts` 与 `connection.import.excludeTeams` / `excludeAccounts` 的行为与其他连接器一致。`connection.baseUrl` 默认为 `https://api.github.com`。
- 将 App 的 RSA 私钥（PEM）保存在 `worker` 的 Secret 中对应 `secrets.privateKeyEnv` 的变量名下；使用 Helm 时即 `secrets.worker.existingSecret` 指定的 Secret。GitHub App 私钥没有到期时间：轮换时请先在 Secret 中替换私钥、重启 `worker`、测试连接成功后再在 GitHub 中删除旧私钥。

```yaml
systems:
  - code: github
    name: GitHub
    type: github
    connection:
      baseUrl: https://api.github.com
      org: example
      appId: 123456
      installationId: 654321
      scope:
        teams: [platform]
    secrets:
      privateKeyEnv: DOPUSK_GITHUB_KEY
    reconcileCeiling: observe
```

初始接入时请将模式上限保持为 `observe`。GitHub 成员关系本身没有到期字段，因此若 `worker` 停止运行，限时授权的回收会顺延至 `worker` 恢复之后执行。在启用 `enforce` 之前，请先对照 [ADOPTION.md 第 5 节（GitHub）](../ADOPTION.md#github)排查 `dopusk` 之外的授权路径。

### 4. 密钥配置

上表中的三个 Secret 必须在首次安装或同步前存在于发布命名空间中：`migrate` Job 作为 `pre-install` hook 运行，会先于所有常规资源启动，若 Secret 尚不存在则会一直阻塞等待。可任选以下两种方式之一：

**方式 A：使用已有 Secret（默认方式，适用于所有长期部署）。** Helm chart 仅通过 `secrets.*.existingSecret` 引用它们。

1. 收集上表所需的密钥值（仅当通知渠道需要时收集 Webhook，仅当 SMTP 中继要求认证时收集 SMTP 密码），并将其存入部署方的密钥管理系统。
2. 复制 `deploy/examples/externalsecret.example.yaml`（`external-secrets.io/v1`），填写 SecretStore 名称与远端键名后应用。External Secrets 会在发布命名空间中创建 `dopusk-api-secrets`、`dopusk-worker-secrets` 与 `dopusk-migrate-secrets`。
3. 其他密钥管理工具同理：只要在首次同步前，三个 Secret 及其对应键已存在于发布命名空间即可。

若在试用阶段不使用 External Secrets，可直接从文件创建这三个 Secret，避免密钥进入命令行参数或 shell 历史记录。每个文件包含对应键值表的 `KEY=value` 行；切勿将其提交到 git，设置 `chmod 600`，并在创建后删除：

```sh
kubectl create namespace dopusk
kubectl -n dopusk create secret generic dopusk-api-secrets --from-env-file=api.env
kubectl -n dopusk create secret generic dopusk-worker-secrets --from-env-file=worker.env
kubectl -n dopusk create secret generic dopusk-migrate-secrets --from-env-file=migrate.env
```

**方式 B：由 Chart 创建 Secret（仅限试用）。** 开启 `secrets.create: true` 后，chart 会根据 `secrets.api.stringData`、`secrets.worker.stringData` 与 `secrets.migrate.stringData`，以 `secrets.*.existingSecret` 指定的名称自行渲染出三个 Secret：键名沿用上表（或 `secrets.*` 中配置的自定义键名），值为字符串。请将密钥放在单独的、绝不提交到版本库的 values 文件中：

```yaml
# secrets.values.yaml：切勿提交到版本库
secrets:
  create: true
  api:
    stringData:
      DOPUSK_DATABASE_URL: "<应用角色连接字符串>"
      DOPUSK_AUTH_SECRET: "<至少 32 个字符的随机密钥>"
      DOPUSK_OIDC_CLIENT_SECRET: "<登录客户端密钥>"
  worker:
    stringData:
      DOPUSK_DATABASE_URL: "<应用角色连接字符串>"
      DOPUSK_KEYCLOAK_CLIENT_SECRET: "<Keycloak 服务客户端密钥>"
      GITLAB_ADMIN_TOKEN: "<GitLab 管理员账号令牌>"
  migrate:
    stringData:
      DOPUSK_DATABASE_URL: "<Schema 拥有者连接字符串>"
```

```sh
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml -f secrets.values.yaml
```

- 当任一进程所需的键缺失或为空时，模板渲染会报错并指出缺少的键：`api` 需要上述三个键，`worker` 需要数据库连接串以及所有已配置连接器变量、渠道 Webhook 和（若启用邮件与 `secrets.worker.smtp.enabled`）SMTP 密码，`migrate` 需要数据库连接串。若某个 `connectorKeys` 指向另一个 Secret，则此处不强制要求包含该键。
- 仅当 `create: true` 时才允许设置 `stringData`：设为 `false` 时，Schema 校验会拒绝在 values 中传入任何密钥明文。
- `migrate` 的 Secret 作为 hook 在迁移前创建并在迁移成功后删除：Schema 拥有者凭据不会常驻集群。当生成的 Secret 内容变更时，`api` 与 `worker` 的 Pod 会自动重启。
- 通过这种方式传入的值会保存在 Helm release 记录与 `helm get manifest` 输出中；使用 Argo CD 时甚至会保存在存放 values 的仓库里。因此该方式仅用于试用：切勿在结合 Argo CD 和 Git 管理 values 时使用，也不要将 `secrets.values.yaml` 存放在任何共享位置。
- 自动创建的 Secret 由 Helm release 管理。手动创建同名 Secret 或 ExternalSecret 会导致失败或与 release 冲突；从方式 B 迁移到方式 A 时，请先以新名称创建永久 Secret，将 `secrets.*.existingSecret` 指向新名称并在同一次升级中将 `create` 设为 `false`。仅关闭 `create` 会直接删除原有的两个常规 Secret。

### 5. Values 配置

将 `deploy/chart/values.example.yaml` 复制到您的部署配置仓库，并替换全部占位符：

| 占位符 | 替换为 | 对应配置键 |
|---|---|---|
| `dopusk.example.com` | Web 面板的公开 HTTPS 地址 | `app.baseUrl`、`httpRoute.hostnames[]` |
| `admin@example.com` | 首位管理员的邮箱地址 | `bootstrapAdmin` |
| `idp.example.com`、`main` | Keycloak 主机名与 Realm 名称 | `auth.providers[].issuer`、Keycloak 系统的 `connection.baseUrl` 与 `connection.realm` |
| `dopusk-web`、`dopusk-service` | 登录客户端 ID 与服务客户端 ID | `auth.providers[].clientId`、Keycloak 系统的 `connection.clientId` |
| `git.example.com` | GitLab 主机名 | GitLab 系统的 `connection.baseUrl` |
| `keycloak` | GitLab 账号上的 OIDC 提供方名称 | GitLab 系统的 `connection.oidcProvider` |
| `example/tooling` | 允许连接器管理的 GitLab 群组 | GitLab 系统的 `connection.scope.groups` |
| `break-glass`、`dopusk-admin`、`ci-bot` | 免于被禁用的受保护账号 | 各系统的 `connection.protectedAccounts` |
| `2027-06-01` | 服务客户端密钥与 GitLab 令牌的到期日期 | 各系统的 `secretExpiresAt` |
| `shared-gateway`、`gateway-system`、`https` | 现有 Gateway 的名称、命名空间与 HTTPS 监听器 | `httpRoute.parentRefs` |
| `gateway-data`、`monitoring` | Gateway 数据面命名空间与指标采集器命名空间 | `networkPolicy.api.ingress.from`、`networkPolicy.metrics.from` |
| `database`、`postgres` | PostgreSQL 集群的命名空间与 Pod 标签 | `networkPolicy.*.database` |
| `198.51.100.10/32`、`198.51.100.0/24` | IdP、GitLab 与即时通讯服务的网段 | `networkPolicy.api.idp`、`networkPolicy.worker.egress` |
| `smtp.example.com`、`587`、`starttls`、`dopusk` | SMTP 中继主机、端口、TLS 模式与账号 | `notify.email.smtp`（见[邮件通知](#邮件通知)） |
| `noreply@example.com` | 邮件发件人地址 | `notify.email.from` |
| `203.0.113.25/32`、`587` | SMTP 中继的 IP 地址与端口 | `networkPolicy.worker.egress` 的第二项 |

提交前请在本地先执行一次模板渲染。Helm chart 会根据 Schema 校验 values，拒绝未知字段、连接配置中疑似密钥的字段、时钟偏移以及 `reconcileCeiling: enforce`：

```sh
helm template dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> -f values.yaml
```

NetworkPolicy 必须明确配置数据库与 IdP 的访问目标：`networkPolicy.api.database`、`networkPolicy.api.idp`、`networkPolicy.worker.database` 与 `networkPolicy.migrate.database` 各自接收 `podSelector`、`namespaceSelector` 或 `ipBlock`（例如 IdP 使用 `ipBlock.cidr: 198.51.100.10/32`，数据库使用 PostgreSQL Pod 标签，参考 `deploy/chart/values.example.yaml`）。若任一项为空，`helm template` 会报错并提示缺失的键：chart 不会回退为放行“该端口上的任意地址”。如需显式放行任意地址，必须明确填写 `ipBlock.cidr: 0.0.0.0/0`。

使用 `networkPolicy.api.ingress.from` 允许 Ingress Controller 或 Gateway 数据面访问 Web 面板；使用 `networkPolicy.metrics.from` 允许采集器 Pod 访问 `api` 和 `worker` 的 `/metrics` 端点（即使开启了 `metrics.serviceMonitor.enabled: true` 也同样需要）。空列表表示不允许任何入站访问。升级已有部署前，请务必确认已配置面板入口与采集器的对端规则。详见[公开面板](#公开面板)。

### 6. 容器镜像

- 当 `image.tag` 为空时，chart 默认运行与其 `appVersion` 对应的 `ghcr.io/nottoad/dopusk` 镜像。OCI 发布版本中 chart 与镜像采用相同版本号。检出目录中 `Chart.yaml` 的 `appVersion` 不会随发布更新，可能指向旧镜像；若从 `main` 部署未发布改动，请将 `image.tag` 设为从该提交构建的镜像标签，必要时设置 `image.repository`。
- 版本号采用不带 `v` 前缀的 CalVer 格式 `YYYY.M.MICRO`（例如 `2026.12.1`），列于 GitHub Releases。可通过以下命令校验镜像与 chart 是否由官方仓库工作流构建：`gh attestation verify oci://ghcr.io/nottoad/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/image.yml --source-ref refs/heads/main` 与 `gh attestation verify oci://ghcr.io/nottoad/charts/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/release.yml --source-ref refs/heads/main`（针对从发布分支切出的补丁版本，请将 `refs/heads/main` 替换为 `refs/heads/release/YYYY.M`）。
- 通过私有镜像拉取缓存代理部署时：将 `image.repository` 设为缓存代理中的镜像路径。
- 当缓存代理或私有镜像仓库需要认证拉取时，在发布命名空间创建一个类型为 `kubernetes.io/dockerconfigjson` 的 Secret，并在 `imagePullSecrets` 中引用。

### 7. 部署

**Argo CD。** 复制 `deploy/examples/argocd-application.example.yaml`：chart `dopusk` 来自 OCI 仓库 `ghcr.io/nottoad/charts` 指定的 `targetRevision`，values 则通过 `$values` 引用来自部署方的配置仓库。注意在 Argo CD 中填写 OCI Helm 仓库地址时不带 `oci://` 前缀（与 `helm` CLI 不同）。设置好 chart 版本、配置仓库地址、分支及 values 文件路径。

采用第 4 步的方式 A 时，Secret 必须在首次 sync 前就绪。请将 Secret 放在独立的 Application 中或提前手工应用，切勿作为普通资源放进同一个 Application：因为迁移 Job 是 `pre-sync` hook，会先于 Application 的普通资源启动，从而阻塞等待尚未同步的 Secret。

**Helm。**

```sh
kubectl apply -f externalsecret.yaml    # 第 4 步；等待三个 Secret 创建完成
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml
```

推荐使用所需版本的已发布 OCI chart。若从发布版本的检出目录安装，请在仓库根目录运行以下命令，使用与 OCI 版本相同的 values 和 Secret。将 `<V>` 替换为检出标签去掉 `v` 前缀后的版本（例如 `v2026.12.9` 对应 `2026.12.9`）：

```sh
helm upgrade --install dopusk ./deploy/chart --namespace dopusk --create-namespace \
  -f values.yaml --set image.tag=<V>
```

不设置 `--set image.tag=<V>` 时，源码 chart 会使用 `Chart.yaml` 中的 `appVersion`；该值不会随发布更新，可能选中旧镜像。

当 `networkPolicy.enabled` 为 `true` 时，即使在默认拒绝（default-deny）的命名空间中进行首次安装或同步，chart 也会在迁移 Job 之前创建 `migrate` 的 NetworkPolicy。其出站规则需要能够访问 PostgreSQL 与 DNS；若 PostgreSQL 侧同样启用了入站 NetworkPolicy，请一并放行来自迁移 Pod 的访问。新的 `api` 与 `worker` Pod 仅在迁移成功后才会启动。

若迁移失败，请在重试前查看每一次迁移尝试的完整日志：

```sh
kubectl -n dopusk logs -l job-name=dopusk-migrate --prefix --tail=-1
```

每次重试都会创建一个 Pod。`migrate.backoffLimit` 默认最多重试 3 次，`migrate.ttlSecondsAfterFinished` 默认在 Job 完成后保留 24 小时。Helm 4 会在 hook 阶段结束时（包括失败时）清理迁移 NetworkPolicy，但失败的 Job 及其 Pod 日志会在 TTL 过期前或下一次 Helm 迁移 hook 替换前一直保留。

### 8. 首次登录

1. 打开 Web 面板，使用已验证邮箱与 `bootstrapAdmin` 一致的账号通过 Keycloak 登录。在系统尚无任何管理员时，无论当前注册模式为何，该邮箱均会被放行登录并获授 `admin` 角色。若数据库中已存在该邮箱用户，`dopusk migrate` 也会自动授予 `admin` 角色；未验证邮箱不会获得任何权限。
2. 在面板中指定第二位管理员。
3. 将两位管理员都加入服务客户端的拒绝策略中（第 2 步）。一旦系统存在至少一位管理员，`bootstrapAdmin` 即不再生效。
4. 打开 **Settings → Sign-in**，选择允许哪些其他人员首次登录。该项属于管理员运行时设置而非 values 配置，存储在数据库中，保存后从下一次登录尝试立即生效且记入审计日志。

| 模式 | 允许首次登录的人员 | 适用场景 |
|---|---|---|
| 仅受邀人员（`closed`） | 仅限通过入职配置或目录导入提前创建好的人员。在管理员更改前为默认值 | 严格控制进入面板的人员范围 |
| 受邀人员与指定邮箱域名（`domain`） | 额外允许拥有列表中已验证邮箱域名的用户（作为无权限员工入库）。子域名需单独列出 | 拥有统一企业邮箱域名的组织 |
| 登录服务放行的所有人（`open`） | 身份提供方放行的任何人，包括未验证邮箱 | 仅限测试环境 |

默认界面语言与延期窗口同样属于管理员设置（**Settings**）：早期版本中的 `app.language`、`auth.registration`、`auth.allowedDomains` 与 `lifecycle.extensionWindow` 已移除，chart Schema 与应用配置 Schema 均会拒绝这些旧键（导致 `helm upgrade` 与进程启动失败）。升级后注册模式默认为“仅受邀人员”，直至管理员在 **Settings** 中保存新设置；此前已登录过的用户不受影响。

登录流程会信任身份提供方断言的已验证邮箱。除非代理接入的身份提供方确实拥有所列域名，否则切勿在登录 Realm 中为联邦身份提供方开启“Trust email”。

### 9. 部署校验

- `api` 的 `GET /readyz` 返回 `200`（就绪探针）；在 Argo CD 中 Application 状态为 Synced 且 Healthy。
- `migrate` Job 已成功完成。
- 在 **Systems** 中分别为 Keycloak 与 GitLab 点击 **Test connection**。当系统状态显示 **Connected** 后，点击 **Refresh snapshot** 并等待快照时间出现。
- 系统中至少存在两位管理员。
- 若启用了邮件通知：`worker` 处于 Ready 状态，且提交一条测试申请后申请人能收到“request submitted”确认邮件（见[邮件通知](#邮件通知)）。

## 接入 PostgreSQL 目标库

请使用 PostgreSQL 16 或更高版本，并为 `worker` 创建专用的数据库登录角色。每条 `type: postgres` 系统配置对应一个数据库集群。请以集群管理员身份执行以下初始化 SQL，由部署方自行维护各分组角色的权限：

```sql
CREATE ROLE app_ro NOLOGIN;
GRANT SELECT ON reporting.summary TO app_ro;
CREATE ROLE dopusk_conn LOGIN CREATEROLE;
GRANT app_ro TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE;
```

请另行为 `dopusk_conn` 配置认证方式，并将连接字符串存入 `dopusk-worker-secrets`（`secrets.worker.existingSecret`）的 `DOPUSK_PG_DEV_URL`（`secrets.urlEnv`）下，或通过 `secrets.worker.connectorKeys` / `worker.extraEnv` / `worker.extraEnvFrom` 注入。请直接连接集群中的目标数据库，或使用会话模式连接池，以便 `worker` 在终止会话期间能够持有咨询锁（advisory lock）。请配合目标库受信任的 CA 使用 `sslmode=verify-full`，并在网络策略中允许 `worker` 出站访问该目标库。切勿将连接串写入配置文件，也不要暴露给 `api` 或 `migrate` 环境。

```yaml
systems:
  - code: pg-dev
    name: Development database
    type: postgres
    connection:
      accounts: personal
      roles: [app_ro]
      accountRoles: []
      adoptExisting: false
      protectedAccounts: [app_service]
    secrets:
      urlEnv: DOPUSK_PG_DEV_URL
    reconcileCeiling: observe
```

运行常规数据库迁移步骤注册该系统后，在 **Systems** 中点击 **Test connection**、查看告警并刷新快照。`roles` 列表中应仅放入只读分组角色；连接检查会针对连接串所指数据库检查并标记表/列级写权限。若同一角色还在集群内其他数据库中使用，请单独核查其权限。目录中的权限项使用精确的分组角色名（不超过 63 个 ASCII 字符，以字母或下划线开头，可包含数字、句点与连字符）。

请在 PostgreSQL 中为个人登录配置无需角色密码的认证方式（例如客户端证书、LDAP 或 GSSAPI 认证），并将外部身份映射至小写的 `dopusk` 登录名。个人登录角色名同样需遵循分组角色的命名规则。仅支持 PostgreSQL 密码认证的环境无法使用新创建的个人角色。详见 [ADR-0004](../adr/0004-database-access.md)。

设置 `accounts: jit` 可使账号平时保持 `NOLOGIN`，仅在持有有效授权期间启用登录。在已有目标库上启用 JIT 模式前，请先将当前未持有任何受管权限的现有个人角色切换为 `NOLOGIN` 并终止其会话。如需纳管（adopt）已有个人角色，请开启 `adoptExisting`，将 `dopusk_conn` 设为这些角色的唯一成员并授予 `WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`，同时单独为其准备好身份认证配置；未持有授权的纳管角色应以 `NOLOGIN` 起步。

`accountRoles` 用于配置不含数据访问权限的预置认证角色，该列表与可申请的分组角色 `roles` 必须互不相交。请像对数据访问角色一样，授予连接器对每个认证角色的 `WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`。

对于 AWS RDS IAM 认证，请在集群上启用 RDS IAM 认证，向 `dopusk_conn` 授予带 `ADMIN TRUE` 的 `rds_iam`（连接器在数据访问 `roles` 上保持 `INHERIT FALSE, SET FALSE`，而 `rds_iam` 成员关系使 `dopusk_conn` 能通过 IAM 认证并向受管账号授予 `rds_iam`），设置 `accountRoles: [rds_iam]`，并在 `connection.auth` 中配置仅限 `worker` 使用的 AWS 凭据：

```yaml
systems:
  - code: pg-prod
    name: Production database
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: [rds_iam]
      auth:
        provider: aws_rds_iam
        region: us-east-1
        # 当 urlEnv 指向隧道或代理而非直接指向 RDS 端点时可选填：
        # endpoint: pg-prod.123456789012.us-east-1.rds.amazonaws.com:5432
    secrets:
      urlEnv: DOPUSK_PG_PROD_URL # postgresql://dopusk_conn@<rds-endpoint>:5432/<db>?sslmode=verify-full
      awsAccessKeyIdEnv: DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID
      awsSecretAccessKeyEnv: DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY
      awsSessionTokenEnv: DOPUSK_PG_PROD_AWS_SESSION_TOKEN # 可选，用于 STS 临时凭据
    reconcileCeiling: observe
```

`worker` 会在本地生成有效期为 15 分钟的 SigV4 `rds-db:connect` 令牌，并在过期前自动刷新。请在 AWS IAM 中为 `worker` 主体（`dbuser:<dbi-resource-id>/dopusk_conn`）以及每位人员及其精确小写 PostgreSQL 登录名授予 `rds-db:connect` 权限；`dopusk` 会在创建账号时自动添加 `rds_iam` SQL 角色成员关系。由于 `dopusk` 的自动化测试在无 AWS 网络访问的环境下运行，请在目标部署中使用 **Test connection** 实际验证 RDS 集群连通性与 IAM 策略生效情况。[AWS RDS 数据库认证](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/database-authentication.html)

对于 Yandex Managed Service for PostgreSQL，SQL `CREATE ROLE`、`ALTER ROLE` 与持久化的 `GRANT` 语句均由 Yandex Cloud 控制平面管理。请在 `connection.auth` 中配置 `provider: yandex_mdb` 与 `clusterId`，在集群中提前创建 `NOLOGIN` 访问分组角色，在 `dopusk_conn` 的 Managed PostgreSQL 用户 `grants` 中赋予其 `mdb_admin` 角色（该角色在 Yandex Managed PostgreSQL 中提供 `pg_signal_backend` 权限，无需 `CREATEROLE` 或 `ADMIN OPTION`），并在 `secrets.yandexSaKeyJsonEnv` 中提供仅限 `worker` 使用的 Yandex Cloud 服务账号授权密钥 JSON（`{ id, service_account_id, private_key }`，具备集群用户管理权限，如 `managed-postgresql.editor` 或等效权限），同时配合配置 `secrets.urlEnv`：

```yaml
systems:
  - code: pg-mdb
    name: Managed PostgreSQL
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        # 每名新用户预留的连接数（默认 10）：
        # connLimit: 25
        # 通过 Odyssey 授予访问权限的数据库（新用户默认为 urlEnv 中的数据库）：
        # databases: [app, reporting]
        # 可选自定义 HTTPS API 端点（默认：iam/mdb/operation.api.cloud.yandex.net）：
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

`worker` 会使用 `yandexSaKeyJsonEnv` 在本地签发 PS256 JWT，兑换并缓存 IAM 令牌，通过 Managed PostgreSQL v1 API 与 Operations API 创建采用 IAM 认证的集群用户（`AUTH_METHOD_IAM`）并管理其 `grants` 与 `login` 状态，同时使用 SQL 连接执行目录校验、按账号粒度的咨询锁（advisory lock）及会话终止。若通过连接池端口 `:6432`（Odyssey/PgBouncer）连接，请将 `dopusk_conn` 保持在 `SESSION` 连接池模式，以确保按账号调用的 `pg_advisory_lock` 保持会话级作用域。当 `urlEnv` 未包含密码时，`worker` 会使用同一份缓存的 Yandex IAM 令牌向 PostgreSQL 进行身份认证。请在部署环境的 NetworkPolicy 中同时放行 `worker` 到 PostgreSQL 集群与 Yandex Cloud API 端点的出站流量，并通过 **Test connection** 验证实际集群连通性。

`connection.auth.connLimit` 指定集群为 dopusk 在 `personal` 或 `jit` 模式下创建的每名用户预留的连接数。它是至少为 1 的整数，默认 `10`，对整个系统生效。若未传入限制，提供方会为每名用户预留 50 个连接。dopusk 仅在创建用户时传入该值。已有用户的限制保持原值，重复创建、授权、撤销、离职回收和重新启用均不会修改它。在会话池模式下，提供方规定的最小值为 10，限制按集群中的每台主机计算。使用 1 至 9 前，请在采用目标池模式的集群中验证。每台主机所有用户的连接数上限之和不得超过 `max_connections` 减去 15 个服务连接。超出时，创建用户会返回 `yandex_mdb_connection_budget_exceeded`。释放已预留的连接或降低 `connLimit` 后重试。

请将 `connection.auth.databases` 设为 dopusk 管理的用户应能连接的数据库。在包含多个数据库的集群中，即使用户的群组角色拥有 SQL `CONNECT` 和 `SELECT` 权限，对于未列入该用户 Managed PostgreSQL 权限的数据库，Odyssey 仍可能返回 `FATAL: odyssey: user blocked`。请填写非空且不重复的数据库名称列表。每个名称最多 63 个字符，可包含拉丁字母、数字、下划线和连字符。`postgres`、`template0` 和 `template1` 为保留名称。[Yandex Cloud 数据库命名规则](https://yandex.cloud/en/docs/managed-postgresql/operations/databases)

省略 `databases` 时，新用户获得 `secrets.urlEnv` 中数据库的访问权限，已有用户保留当前的数据库权限。设置该列表后，新用户只获得列表中的数据库。如果用户需要访问 URL 中的数据库，请将其一并写入列表。

下次授权或延期时，dopusk 会把配置列表中缺失的数据库添加到已有用户的权限中。手动授予的、通过另一个 dopusk 系统授予的或先前列入列表的数据库，用户仍保留访问权限。多个系统共用同一集群时，各系统授予的访问权限会叠加。用户在每个数据库中能执行哪些操作，仍由群组的 SQL 权限决定。

### Yandex Managed PostgreSQL 密码登录

在 `yandex_mdb` 系统上，`connection.auth.method` 选择登录方式：`iam`（默认）或 `password`。使用 `password` 时，dopusk 将每个集群用户创建为 `dopusk_<lowercased login>` 并设置由其生成的密码，通过浏览器向持有人一次性交付该密码，并在访问变化时替换或禁用密码。人员无需 Yandex Cloud 账号，也无需 IAM 绑定。该方式有其自身规则：

- `connection.auth.reissue` 设置有效授权是否可以订购新密码：`repeatable`（默认）允许已接受的订单随时签发新密码，每个账号同时只能有一个未关闭的订单；`once` 在每个访问周期交付一个密码，周期内交付后再下订单会以 `password_reissue_off` 拒绝。领取过期且未被领取的签发不计入。`method: iam` 时会拒绝该键。
- 密码订单和签发要求启用邮件投递：按[邮件](#邮件通知)启用 `notify.email`，并确保每位持有人的人员记录中有可用的邮箱地址。邮件投递被禁用时订单以 `409 mail_not_configured` 拒绝，持有人没有可用地址时以 `409 email_missing` 拒绝；`worker` 在写入密码前检查同样的两个条件，发现任一条件不满足的任务会以相应代码失败且不写入任何内容。已接受的订单会入队一项任务；该任务先向集群用户写入新密码，然后在一个事务中入队发给持有人的通知（一条 `pending` 通知记录及其 `notify` 任务）并保存密封的领取数据。如果写入后无法入队通知，则不保存领取数据，因此只要邮件通知未入队就不会交付密码。通知任务随后发送邮件：通知入队后若 SMTP 不可用，签发和领取仍可完成，但邮件尚未发出。邮件仅写明系统、用户名和签发时间，绝不包含密码。
- 必须使用 `accounts: jit`：同时设置 `method: password` 与 `accounts: personal` 时启动即失败。`method: password` 会拒绝 `federationId`，该键仅适用于 `method: iam`；`adoptExisting` 不适用。
- 每个集群只能有一个密码系统：同一 `clusterId` 上的两个 `yandex_mdb` 系统不能同时使用 `method: password`，否则启动失败。同一集群上的两个 `yandex_mdb` 系统中若有一个使用密码方式，则双方各自的 `roles` 都不能与另一方的 `roles` 和 `accountRoles` 重叠；任一方向重叠都会在启动时失败。双方的 `accountRoles` 可以重叠。请将权限复制到单独的群组角色供密码系统使用。
- 在包含密码系统的集群中，`dopusk_` 前缀保留给 dopusk 使用。用户名由 `dopusk_` 加上经 `toLowerCase` 转换为小写的登录名组成，最多 63 个字符。转换后的登录名必须为 1 至 56 个字符，只能包含小写拉丁字母 `a-z`、数字、`_`、`-`、`.` 和 `@`；检查针对转换后的字符串，因此大写字母会转为小写，其小写形式不在该字符集内的字符或转换后超过 56 个字符的登录名会被拒绝。无法生成有效用户名的登录名会在发起任何集群调用前以 `yandex_mdb_user_name_invalid` 失败。Yandex Cloud 的 `users.create` 是否接受 `.` 和 `@` 将在发布后于真实安装环境中验证；若不接受，字符集将缩小为小写拉丁字母、数字、`_` 和 `-`。该名称在账号生命周期内保持不变，之后修改登录名不会重命名用户。请勿手动创建或替换 `dopusk_` 用户：所有权检查依赖该保留前缀。
- `worker` 服务账号需要集群上的 `managed-postgresql.editor`，`dopusk_conn` 的 Managed PostgreSQL 用户 `grants` 需要 `mdb_admin`（该角色提供 `pg_signal_backend`），与 IAM 用户相同。密码方式不需要组织级角色，也不需要 Lockbox 角色；dopusk 不使用 Connection Manager。请允许 `worker` 出站访问 Yandex Cloud API 端点（`iamEndpoint`、`mdbEndpoint`、`operationEndpoint`）以及集群主机的 6432 端口。客户端应使用 `sslmode=verify-full` 通过 6432 端口访问集群主机。

```yaml
systems:
  - code: pg-mdb-password
    name: Managed PostgreSQL password
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro_password]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef1
        method: password
        # 每次订购新密码（默认），或每个访问周期只允许交付一个密码：
        reissue: repeatable
        # 可选自定义 HTTPS API 端点（默认：iam/mdb/operation.api.cloud.yandex.net）：
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_PASSWORD_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

`connLimit`、`databases` 和自定义 API 端点的工作方式与上方 IAM 示例相同。[ADR-0022](../adr/0022-yandex-mdb-password-credentials.md#verification-on-a-live-installation) 的实机检查（包括 `login: false` 拒绝连接、写入密码将 MD5 用户迁移到 SCRAM，以及 `users.create` 是否接受 `.` 和 `@`）将在发布后在真实安装环境中执行。

### 用户的 Yandex IAM 主体 ID

使用 IAM 令牌登录集群时，集群用户名必须与用户的 IAM 主体 ID 完全一致，包括大小写。dopusk 按原值为新用户命名，无需缩短，也不会用登录名、Keycloak 用户 ID 或邮箱作此 ID。ID 的来源取决于 `yandex_mdb` 系统的配置：

- 配置了 `connection.auth.federationId` 时，[通过身份联合](#通过身份联合)获取 ID，dopusk 管理人员在 Yandex Cloud 中的账号。
- 未配置时，[从受保护的属性](#不使用身份联合)读取 ID，由管理员在 Yandex Cloud 创建账号并填写 ID。

#### 不使用身份联合

dopusk 仅读取 Keycloak 登录系统（`auth.identitySystem`）的一个受保护用户属性。

1. 在 Realm 的 **Realm settings → User profile** 下声明属性（例如 `iamSubjectId`），仅允许管理员查看和编辑。该值决定此人对应哪个数据库用户。不要将其留作非托管属性，也不要用映射器从用户可控制的来源填充它。
2. 为每人填写一个值，即 Yandex Cloud Identity Hub 中显示的用户 **ID**。请勿使用用户名、电子邮件地址或联合 ID，也不要包含角色绑定中的 `federatedUser:` 或 `userAccount:` 前缀。有效值包含 1 至 63 个可见 ASCII 字符，不含 `:`，且在 Realm 中唯一，包括尚未录入 dopusk 的用户。
3. 在登录系统的连接配置中指定属性名称：

   ```yaml
   systems:
     - code: keycloak
       type: keycloak
       connection:
         personAttributes:
           yandexIamSubjectId: iamSubjectId
   ```

4. 在 **Systems → Keycloak → Refresh snapshot** 中刷新登录系统的快照，或等待 `snapshot.interval`（默认 15 分钟）。快照刷新成功后，新值才生效。管理员快照 API 不返回该属性。
5. 在 Yandex Cloud 中为每人绑定集群的 `managed-postgresql.clusters.connector` 角色。部署方负责配置 IAM 访问绑定，dopusk 管理集群中的数据库用户。

dopusk 只使用登录系统快照中的当前 ID 来创建、授权和重新启用用户。属性缺少有效值时，任务返回 `yandex_mdb_iam_subject_missing`。填写属性并刷新快照后重试。若 ID 已属于其他账号或人员，或集群中同名用户未使用 IAM 认证，任务返回 `yandex_mdb_iam_subject_conflict`。两种情况下集群与账号关联均不变。启用 `adoptExisting` 时，只能关联已经以该 ID 使用 IAM 认证的集群用户。

旧账号使用小写登录名。属性缺少有效值时，新授权和重新启用返回 `yandex_mdb_iam_subject_missing`。属性中的有效 ID 与已保存的名称不同时，返回 `yandex_mdb_iam_subject_conflict`。撤销和禁用仍按已保存的名称执行，即使属性缺失。请按[迁移步骤](./ADMIN.md#yandex-managed-postgresql将旧账号迁移到-iam-主体-id)逐个迁移。

#### 通过身份联合

dopusk 通过从 Keycloak 登录系统（`auth.identitySystem`）到组织的 SAML 联合来管理人员的 Yandex Cloud 账号（[ADR-0019](../adr/0019-yandex-identity-federation.md)）。创建集群账号时，`worker` 将 Keycloak 用户 ID 写入用户属性，以此作为 NameID 创建或查找联合用户，再用联合用户的 ID 命名集群用户。人员无需先登录 Yandex Cloud。停用账号时，如果此人没有以相同 ID 命名的其他启用账号，dopusk 会暂停联合用户。新授权或启用账号会恢复该联合用户。暂停失败会记入审计日志，账号仍会停用。

**Yandex Cloud**

请先创建联合，再配置 Keycloak 的 SAML 客户端。联合的 ACS URL 用作该客户端的 **Client ID**。

1. 按 [Yandex Cloud 的 Keycloak 指南](https://yandex.cloud/en/docs/tutorials/security/integration-keycloak)在组织中为 Realm 创建 SAML 联合，关闭自动创建用户（使用 `yc` 时省略 `--auto-create-account-on-login`），并添加 Realm 的签名证书。如果已有联合中的用户使用其他 NameID，请另建联合。更换 NameID 会使用户无法访问原有账号。然后复制联合信息页面上 **ACS URL** 字段的值：它是 Keycloak SAML 客户端的 Client ID，Yandex Cloud 也将其作为 SAML `Issuer` 发送。目前它的格式为 `https://auth.yandex.cloud/federations/<federation-id>`。
2. 将连接角色授予联合的系统群组一次，群组成员即可使用：

   ```sh
   yc managed-postgresql cluster add-access-binding <cluster-id> \
     --role managed-postgresql.clusters.connector \
     --subject system:group:federation:<federation-id>:users
   ```

3. 除集群上的 `managed-postgresql.editor` 外，还要向 `worker` 的服务账号授予两个组织级的身份联合角色：

   ```sh
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.userAdmin \
     --subject serviceAccount:<service-account-id>
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.viewer \
     --subject serviceAccount:<service-account-id>
   ```

   `userAdmin` 涵盖添加和删除联合用户，`viewer` 涵盖读取组织及其联合和用户（[Yandex Identity Hub 角色](https://yandex.cloud/en/docs/organization/security/)）。请同时授予这两个角色：在一套实际运行的部署上，仅有 `userAdmin` 时查询联合用户（`listUserAccounts`）返回 HTTP 403，两个角色都授予后，添加和恢复联合用户均正常。Yandex Cloud 无法将这些角色限定在单个联合。它们对整个组织生效，且 `userAdmin` 还允许凭据持有者删除联合用户和本地用户的 MFA 因素以及结束其会话。暂停功能（`suspendUserAccounts`）尚未在真实 Yandex Cloud 环境中验证，因此在生产环境启用联合前，请先验证测试授权、IAM 登录与暂停功能。

**Keycloak**

1. 在 Realm 的 **Realm settings → User profile** 下声明属性（如 `yandexNameId`），仅允许管理员查看和编辑。如果人员能修改该属性，就可能填写其他人的 ID 并接管其云账号和数据库用户。dopusk 在该属性中写入人员的 Keycloak 用户 ID。
2. 按同一份指南创建 SAML 客户端，并将联合的 ACS URL 用作 **Client ID**。
   - 将 **Name ID format** 设为 `persistent`，启用 **Force Name ID format**。
   - 在 **Client scopes** 中打开客户端的专用范围，通过配置添加 **User Attribute Mapper For NameID**。将 **Name ID Format** 设为 `urn:oasis:names:tc:SAML:2.0:nameid-format:persistent`，将 **User Attribute** 设为 `yandexNameId`。

   两处格式一致时 Keycloak 才会应用映射器。若格式不同，Keycloak 将发送其他值，人员无法登录。属性为空时也无法通过此客户端登录。

dopusk 无法为受保护的账号写入属性，包括 dopusk 管理员、应急账号和拥有 `realm-management` 角色的账号（见 [Keycloak Realm](#2-keycloak-realm)）。管理员须手动将属性设为人员的 Keycloak 用户 ID。已有值匹配时 dopusk 会接受，否则返回 `protected_account`。

**dopusk**

在登录系统的连接配置中指定属性，在使用身份联合的每个 `yandex_mdb` 系统中指定联合 ID：

```yaml
systems:
  - code: keycloak
    type: keycloak
    connection:
      personAttributes:
        federationNameId: yandexNameId
  - code: pg-mdb
    type: postgres
    connection:
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        federationId: bpf1234567890abcdef0
        # 可选自定义 HTTPS API 端点（默认：https://organization-manager.api.cloud.yandex.net）：
        # organizationEndpoint: https://organization-manager.api.cloud.yandex.net
```

若 `yandex_mdb` 系统配置了 `federationId`，而登录系统未配置 `federationNameId`，启动时将报告配置错误。在联合模式下，授权同步会跳过检查 `yandexIamSubjectId` 属性。人员没有启用的 Keycloak 账号时返回 `yandex_mdb_iam_subject_missing`。ID 已用于关联其他人员的账号时返回 `yandex_mdb_iam_subject_conflict`。若现有部署从属性读取 ID，请按[迁移步骤](./ADMIN.md#yandex-managed-postgresql迁移到身份联合)切换。

**用户**

首次获得权限后，用户可执行以下命令登录 Yandex Cloud：

```sh
yc init --federation-id=<federation-id>
```

要连接数据库，用户需先安装 `psql` 客户端，然后执行：

```sh
yc managed-postgresql connect --id <cluster-id> --db <database>
```

CLI 将登录时获得的 IAM 令牌保存[不超过 12 小时](https://yandex.cloud/en/docs/cli/operations/authentication/federated-user)，并打开到集群的本地代理（[命令参考](https://yandex.cloud/en/docs/managed-postgresql/cli-ref/connect)），因此无需 SSL 证书和主机名，主机也无需开放公网访问（[使用 IAM 认证连接](https://yandex.cloud/en/docs/managed-postgresql/operations/connect/clients#iam)）。Yandex Cloud 未说明如何直接用 `psql` 连接并以 IAM 令牌作为密码。

如果命令失败并提示 `could not list master hosts: rpc error: code = PermissionDenied desc = Permission denied`，请检查该用户是否有权查看集群的主机，例如在集群上拥有 `managed-postgresql.auditor` 角色。该消息表示列出集群主机的请求被拒绝，而该角色[包含查看主机的权限](https://yandex.cloud/en/docs/managed-postgresql/security/)。

## 接入 Kubernetes 集群

请在直接管理应用 `config.yaml` 的部署方式中配置该连接器。Helm chart 的 `systems` 校验目前拒绝 `type: kubernetes`。以下步骤基于应用配置文件及由部署方管理的 `worker` 环境变量。

每个目标集群对应一条独立的 `kubernetes` 系统，要求 Kubernetes 1.30 或更高版本。请确保集群人类用户通过与 `dopusk` 相同的 OIDC 签发方认证，并在授予权限前先核实用户名映射关系。详见 [Kubernetes 访问权限](./ADMIN.md#kubernetes-访问权限)。

1. 在目标集群中确定需纳管的命名空间，并按需为连接器 ServiceAccount 创建命名空间。协同调整 `deploy/kubernetes/rbac.yaml` 与 `deploy/kubernetes/fence.yaml`：ServiceAccount 的名称和命名空间必须与 `fence.yaml` 中的身份完全匹配。请将连接器自身所在命名空间及所有基础设施命名空间排除在纳管集合之外。在每个受管命名空间中创建独立的命名空间 RoleBinding，并将 `bind` 权限严格限定在列出的 ClusterRole 名称范围内。
2. 将 `connection.scope.namespaces` 设为上述受管命名空间列表，将 `connection.levels` 设为按权限由低到高排列的 ClusterRole 列表，并将 `connection.subject.prefix` 设为与准入策略及 API Server OIDC 映射一致的前缀。请将该前缀专门保留给已配置签发方下的人类用户。请仔细审查每个 ClusterRole 的实际权限（包括聚合规则 aggregated rules），将基础设施命名空间加入 `connection.denyNamespaces`，并将应急账号用户名加入 `connection.protectedSubjects`。
3. 使用集群管理员 context 应用准入策略及其绑定，再应用 RBAC 清单。准入策略采用 `Deny` 动作校验该 ServiceAccount 的写操作（包括删除时对现有绑定的校验）。请保留示例中的策略与绑定名称，以便连接检查能够准确识别拒绝行为。
4. 通过 `kubectl create token dopusk-connector -n dopusk --duration=24h` 为专用 ServiceAccount 申请有期限的 API 令牌，并将输出直接管道写入密钥管理系统。请根据 API Server 实际签发的到期时间安排令牌轮换。将 `systems[].secrets.tokenEnv` 映射为 `DOPUSK_KUBERNETES_TOKEN` 并仅注入 `worker` 环境；轮换后重启 `worker` 以加载新令牌。
5. 将 `connection.server` 设为目标集群的 HTTPS API 地址；若使用私有 CA，将 `connection.caCert` 设为 PEM CA 证书包。在出站网络策略中允许 `worker` 访问目标集群端点与端口。执行 `dopusk config print` 校验配置，再运行 `dopusk migrate` 同步系统记录。

```yaml
systems:
  - code: k8s-prod
    name: Production Kubernetes
    type: kubernetes
    connection:
      server: https://k8s.example.com:6443
      subject:
        claim: sub
        prefix: "oidc:"
      levels: [view, edit, admin]
      scope:
        namespaces: [payments, billing]
      denyNamespaces: [kube-system, dopusk]
      protectedSubjects: ["oidc:break-glass"]
    secrets:
      tokenEnv: DOPUSK_KUBERNETES_TOKEN
    reconcileCeiling: observe
```

密钥变量（仅存于 `worker` 环境中）：`DOPUSK_KUBERNETES_TOKEN`（`secrets.tokenEnv`）。

6. 在 **Systems** 中测试连接并消除所有权限告警。刷新快照，核查纳管的命名空间、集群对象（若启用）及其权限级别。初期请保持 `reconcileCeiling: observe`，在开启强制执行前按照[权限对账与漂移](./ADMIN.md#权限对账与漂移)的上线步骤推进。

### 启用集群级权限

设置 `connection.scope.cluster: true` 可启用 `cluster` 目录对象。在 `connection.clusterLevels` 中配置允许授予的有序 ClusterRole 列表（默认为 `[view]`）。请保证该列表与集群准入策略中的阶梯以及 `dopusk-connector-clusterbindings` 中 `bind` 规则的 `resourceNames` 完全一致，并在 `dopusk-connector-read` 中允许对两个阶梯的并集执行具名 `get`，且在两个策略中使用相同的 OIDC 前缀。

在集群作用域下，内置的 `edit` 与 `admin` 角色以及任何能够读取 Secret 或创建 Pod 的角色均等效于集群管理员权限。请将所有可授予此类角色的权限项设为高权限（`privileged`）审批类别。

独立的集群角色允许对 ClusterRoleBinding 执行 `get`、`list`、`create` 与 `delete`。在授予这些权限之前，必须先应用强制性的集群准入策略及其绑定。RBAC 示例文件已定义好该角色；待策略就绪后，请显式创建绑定至连接器 ServiceAccount 的 ClusterRoleBinding：

```sh
kubectl create clusterrolebinding dopusk-connector-clusterbindings \
  --clusterrole=dopusk-connector-clusterbindings \
  --serviceaccount=dopusk:dopusk-connector
```

连接检查会验证合法的 dry-run 创建能否成功，以及集群策略是否会拒绝带有外部前缀的绑定。试点前请先在测试集群运行[实时校验](#校验-kubernetes)。

关于 Kubernetes RBAC 与准入控制的详情，请参阅 [Kubernetes RBAC 文档](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)与 [ValidatingAdmissionPolicy 文档](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)。

## 接入 SSH 证书颁发机构

为每个信任域生成一对独立的 Ed25519 CA 密钥，并将私钥保存在部署方的密钥管理系统中，仅将未加密的完整 OpenSSH 或 PKCS#8 PEM 私钥注入 `worker` 环境。

当前版本使用 Ed25519 进行签名。规划中的混合签名算法 `ssh-mldsa44-ed25519` 暂不可用，请保留默认值并将 `caAlgorithm` 留空。

```bash
ssh-keygen -t ed25519 -N '' -f dopusk_user_ca
```

在 Helm values 或应用配置中将该系统加入 `systems`，并将 `dopusk_user_ca.pub` 的内容填入 `caPublicKey`。在 Helm 中，将私钥添加到 `secrets.worker.existingSecret` 指定的 Secret 中对应 `caPrivateKeyEnv` 的键名下。

```yaml
systems:
  - code: ssh-prod
    name: Production servers
    type: ssh-ca
    reconcileCeiling: "off"
    connection:
      caPublicKey: "<dopusk_user_ca.pub 的内容>"
      additionalTrustedKeys: []
      certTtl: 8h
      hostGroups:
        web-prod: [deploy, audit]
    secrets:
      caPrivateKeyEnv: DOPUSK_SSH_PROD_CA_KEY
```

证书有效期默认为 `8h`，支持以整小时为单位设置最长至 `24h`。受信任公钥（包含在 `additionalTrustedKeys` 中用于密钥轮换的公钥）必须在各个 SSH 系统之间保持唯一。`forbiddenLogins` 默认为 `[root]`。

`connection.extensions` 默认为 `[permit-pty]`，以便 SSH 会话分配伪终端。显式设置该列表会覆盖默认值；对于不需要证书扩展的自动化场景，可设为 `extensions: []`。允许的取值包括：`permit-pty`、`permit-agent-forwarding`、`permit-port-forwarding`、`permit-X11-forwarding`、`permit-user-rc` 与 `no-touch-required`。

默认禁用代理转发、端口转发与 X11 转发。代理转发允许远端主机上可访问 agent socket 的进程使用您本地代理中加载的身份发起认证；端口转发则可能将客户端或服务端可达的服务暴露给其他网络。针对 SSH 跳板机场景，请优先使用 `ssh -J` 而非代理转发。[OpenSSH 客户端手册](https://man.openbsd.org/ssh.1)

对于仅用于隧道转发的信任域，请使用独立的 `ssh-ca` 系统及其专属 CA，并设置 `extensions: [permit-port-forwarding]`。若需仅允许本地端口转发到指定目标，请在域内主机设置 `AllowTcpForwarding local`，并在 `AuthorizedPrincipalsFile` 的每个 principal 前添加 `permitopen`，例如 `permitopen="192.0.2.10:5432" web-prod.deploy`。[OpenSSH 服务端配置](https://man.openbsd.org/sshd_config.5)与[密钥选项说明](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)

`connection.sourceAddresses` 为可选的 IPv4/IPv6 地址或 CIDR 网段列表。它会写入 `source-address` 关键选项，要求 `sshd` 看到的客户端来源地址必须匹配列表中的某一项；默认为空列表，即不限制来源地址。

运行常规迁移步骤注册系统后，在 **Systems** 中打开该系统，执行 **Test connection** 并刷新快照。连接检查会验证 `worker` 中的 Ed25519 私钥是否与 `caPublicKey` 匹配。将快照导入权限目录后，会为 `hostGroups` 中的每个主机组与本地登录名组合生成一条草稿权限项（本例中对应的 principal 为 `web-prod.deploy` 与 `web-prod.audit`）。请通过您的基础设施配置管理工具维护各主机组包含的具体主机。

配置 OpenSSH 时可参考系统详情页上的 **Server setup** 区块。`deploy/examples/ssh` 展示了配置片段与 principals 文件模板。请通过基础设施管理工具将其部署到信任域内由 `sshd` 加载 `/etc/ssh/sshd_config.d/*.conf` 的主机上：

```text
# /etc/ssh/sshd_config.d/40-dopusk.conf
TrustedUserCAKeys /etc/ssh/dopusk_user_ca.pub
AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
```

将 `caPublicKey` 与所有 `additionalTrustedKeys` 写入 `/etc/ssh/dopusk_user_ca.pub`（每行一个公钥），并为每个本地账号创建属主为 `root:root`、权限为 `0644` 的 principals 文件。例如在 `web-prod` 组的主机上，向 `/etc/ssh/auth_principals/deploy` 写入 `web-prod.deploy`。本地系统账号及其 `sudo` 规则由基础设施管理工具负责创建。重新加载 `sshd` 前，请使用 `sshd -t` 校验语法并使用 `sshd -T` 确认两项配置均已生效。同时请保留一个由 `dopusk` 之外管理的应急 SSH 账号或公钥，以确保在证书签发不可用时运维人员仍能登录主机。

持有有效授权后，用户可进入 **My access → Get SSH certificate**，提交公钥并下载签发后的证书；管理员可在 **People** 中查看成员的证书记录。目录项与审计详情参见 [SSH 权限项](./ADMIN.md#ssh-权限项)。

密钥轮换及泄露时的信任撤销流程，见 [ADR-0008](../adr/0008-ssh-certificate-authority.md) 与[凭据泄露应急手册](../runbooks/credential-compromise.md#compromised-ssh-certificate-authority)。

## 接入 Tailscale 与 Headscale

请先按照[管理员配置说明](./ADMIN.md#tailscale-与-headscale)创建所需凭据并声明策略群组，随后在 `systems` 中添加对应条目：

```yaml
systems:
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      tailnet: "-"
      oauthClientId: example-client
      scope:
        groups: [staff]
    secrets:
      oauthClientSecretEnv: DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET
    reconcileCeiling: observe
  - code: headscale
    name: Headscale
    type: headscale
    connection:
      baseUrl: https://headscale.example.com
      scope:
        groups: [staff]
    secrets:
      apiKeyEnv: DOPUSK_HEADSCALE_API_KEY
    reconcileCeiling: observe
```

`tailnet: "-"` 表示使用与该 Tailscale OAuth 客户端关联的 tailnet。请允许 `worker` 通过 HTTPS 出站访问 `api.tailscale.com` 及所配置的 Headscale 地址。生产环境中的 Headscale 请使用 HTTPS；本地验证时允许使用 HTTP 回环地址。

在 Helm 部署中，将各项凭据存入 `secrets.worker.existingSecret` 对应 `systems[].secrets` 所命名环境变量的键下；若凭据存储在其他 Secret 或不同键名下，请配置 `secrets.worker.connectorKeys`。非 Helm 部署请直接在 `worker` 环境中设置对应变量。运行常规迁移步骤注册系统后，在面板中测试连接并刷新快照。

## 接入 Sentry

`dopusk` 通过 REST API 接入自托管 Sentry（24.10 或更高版本）中的一个组织。在 SAML 或 OIDC 登录下，Sentry 会在首次登录时将用户添加为 `member`；此后由 `dopusk` 管理这些成员的组织角色与团队成员关系。

**仅管理团队成员关系：** 请创建该组织的 **Custom Internal Integration**（**Settings → Developer Settings → Custom Integrations**）并复制其令牌（见 [Sentry 文档](https://docs.sentry.io/integrations/integration-platform/internal-integration/)）。授予以下权限：

| 权限 | Scope | 用途 |
| --- | --- | --- |
| **Organization: Read** | `org:read` | 连接检查及与组织的关联 |
| **Team: Read** | `team:read` | 团队及其成员快照 |
| **Team: Write** | `team:write` | 添加与移除团队成员 |
| **Member: Read** | `member:read` | 成员及其待处理邀请的快照 |
| **Member: Write** | `member:write` | 邀请成员与修改组织角色 |
| **Member: Admin** | `member:admin` | 将成员移出组织 |

**管理组织角色（`orgRole`）与移除组织成员（回收独立的 `orgRole` 授权或离职回收）：** 在 Sentry 24.10 及更高版本中，Internal Integration 的服务用户不是 `OrganizationMember`，因此 `PUT /members/:id/` 与 `DELETE /members/:id/` 可能以 `system_denied`（“You do not have permission to set that org-level role”）被拒绝。此场景请改用持有 `owner` 角色的专用服务账号的 **User Auth Token**，并将该账号同时列入 `connection.protectedAccounts` 与 `connection.import.excludeAccounts`，因为其角色不由 `dopusk` 管理。

- **Organization Auth Token** 带有用于 CI 的 `org:ci`，无法管理成员。Custom Internal Integration 令牌仅适用于团队成员关系。当 Sentry 以 `system_denied`（“You do not have permission to set that org-level role”）拒绝某个角色时，说明该令牌无权授予它：管理组织角色及从组织中移除成员时，请改用持有 `owner` 角色的专用服务账号的 **User Auth Token**，并将该账号同时列入 `connection.protectedAccounts` 与 `connection.import.excludeAccounts`，因为其角色不由 `dopusk` 管理。
- `connection.baseUrl` 为实例的 HTTPS 根地址；本地检查允许使用 HTTP 回环地址。连接器不跟随重定向。使用 Sentry SaaS 时，请设置区域主机（`https://us.sentry.io` 或 `https://de.sentry.io`）。`connection.caCert` 存放私有证书颁发机构的 PEM 证书包。
- 权限项指定组织角色（`object: "orgRole"`）或某个团队（`object: "team:<slug>"`）。`orgRole` 带有默认 `level` 与可选的 `maxLevel`，取值从 `member` 起，依次经 `admin`、`manager` 到 `owner`；未指定角色时授予 `member`。与 GitLab 群组一样，每个对象只保留一个权限项。
- 团队成员关系需要基础组织角色。向组织外人员授予团队时，会先将其添加为 `member`：在 `connection.createAccounts: true` 时通过邀请完成（`connection.sendInvite: false` 仅创建邀请而不发送邮件），否则授予以 `account_missing` 失败。`dopusk` 按小写邮箱关联人员与成员。仍处于待处理状态的邀请同样按其邮箱关联，不会被重复邀请。
- **回收与离职回收：** 回收 `orgRole` 授权时，若该成员仍保留团队则降为 `member`，否则将其移出组织。回收最后一个团队会保留基础角色；该角色由 `orgRole` 权限项在 `enforce` 下移除，或在对已报告的多余权限执行 **Enforce** 后移除。若未将 `orgRole` 添加到权限目录，这一残留的 `member` 角色不会显现，也不会被对账追踪。离职回收会将成员连同其所有团队（包括没有权限项的团队）一并移出组织；`offboardingUnmanagedAccess: keep` 不会保留它们。
- **受保护账号：** 处于活跃状态的 `dopusk` 管理员以及 `connection.protectedAccounts`（邮箱或成员 ID）不能通过 `dopusk` 禁用；对 `connection.protectedAccounts`，连接器还会以 `protected_account` 拒绝对组织角色的任何修改或移除，但其团队成员关系仍可授予。对账不会跳过这些账号。请将角色在 `dopusk` 之外管理的每个账号（例如用户令牌所属的服务账号，或没有授权的管理员）列入 `connection.import.excludeAccounts`；否则 `orgRole` 权限项会将该账号报告为多余权限，对该权限项执行 `enforce` 会降级或移除每个被报告的账号，唯独 `connection.protectedAccounts` 中的账号除外，其项会保持打开并显示 `protected_account`。在所有对账模式下，连接器都不会降级或移除在某个活跃用户名下接受了邀请的最后一位 owner，此类变更以 `protected_account` 结束。
- `connection.import.excludeGroups` 接受 `team:backend-core` 这类对象；`excludeAccounts`、`serviceAccounts`、`legacyAccounts` 与 `externalAccounts` 的用法与 GitLab 相同。
- 内部集成令牌不会自行过期。请将轮换日期写入 `secretExpiresAt`。

```yaml
systems:
  - code: sentry
    name: Sentry
    type: sentry
    connection:
      baseUrl: https://sentry.example.com
      organizationSlug: example-org
      createAccounts: true
      protectedAccounts:
        - dopusk-sentry@example.com
      import:
        excludeGroups: [team:backend-core]
        excludeAccounts: [dopusk-sentry@example.com]
    secrets:
      tokenEnv: DOPUSK_SENTRY_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

`dopusk-worker-secrets`（`secrets.worker.existingSecret`，仅传给 `worker`）中的密钥键：`DOPUSK_SENTRY_TOKEN`（`secrets.tokenEnv`）。请在 `networkPolicy.worker.egress` 中允许 `worker` 通过 HTTPS 出站访问 `connection.baseUrl` 的主机。

在面板中运行 **Check connection**：它会指出缺失的 scope。刷新快照后打开 **Import**。群组导入会列出团队与组织角色；导入的 `orgRole` 权限项起始角色为 `member`。请在成员导入之前通过管理 API（`PATCH /api/admin/entitlements/:id`）设置 `level` 与 `maxLevel`：导入仅在成员角色落在该范围内时才予以记录，其余成员会作为孤儿账号列出。目录表单暂不提供 Sentry 的角色选项。启用 `enforce` 之前需要复查的 `dopusk` 之外的访问路径，见 [ADOPTION.md §5（Sentry）](../ADOPTION.md#sentry)。

## 从面板接入系统

管理员无需重新部署，即可在面板中接入第二个 GitLab、GitHub App、Google Workspace 域、tailnet 或 Headscale 服务器。Keycloak、SSH CA、VPN 网关、Kubernetes、PostgreSQL 与 Sentry 仍保留在 `systems[]` 中。当两处使用同一个 `code` 时，以配置为准。详见 [ADR-0016](../adr/0016-panel-systems.md)。

1. **开启面板接入路径。** 使用 chart 时，在 values 中设置 `panelSystems` 并升级 release。chart 会把该配置块写入 `api`、`worker` 与 `migrate` 读取的配置，两个 Deployment 随之滚动更新。不使用 chart 时，将同样的配置块添加到 `api` 与 `worker` 的配置中，并重启两者：

```yaml
panelSystems:
  enabled: true
  secretsDir: /run/dopusk/panel-secrets
  allowedHosts:
    - gitlab.example.com
    - "*.example.com"
```

   仅当 `enabled` 为 `true`（默认为 `false`）时，chart 才会写入该配置块。缺少 `secretsDir` 或未配置任何主机时，chart 拒绝 `enabled: true`；相对路径的 `secretsDir`，以及带协议、端口或路径、仅为单标签名称或为 IP 地址的主机，同样会被拒绝。

   `allowedHosts` 是面板凭据的信任边界：主机名，或至少含两级标签的 `*.` 后缀。API 会拒绝保存地址不在该列表中的系统，`worker` 只会向列表中的主机发送凭据。仅接受不含用户信息的 HTTPS 地址；IP 地址与单标签名称会被拒绝。端口不做检查：列表中主机的任意端口均被接受。`worker` 不会跟随从列表中的主机到其他主机的重定向。列表为空则不允许任何主机。请列出没有自带地址的连接器所用的固定 API 主机：Google Workspace 为 `*.googleapis.com`，Tailscale 为 `api.tailscale.com`。未设置 `baseUrl` 的 GitHub App 连接使用 `https://api.github.com`，请为其添加 `api.github.com`。
2. **将凭据目录挂载到 `worker`。** `secretsDir` 是 `worker` 容器内的绝对路径；`api` 不挂载该目录。每个凭据放一个文件：文件名使用小写字母、数字、`.`、`_` 或 `-`，最长 64 个字符；文件内容为不含结尾换行的凭据。`worker` 仅在作业需要时才读取文件，对外只用 `found` 或 `missing` 回答文件名是否存在。

   使用 chart 时，请将凭据存放在发布命名空间的一个 Secret 中，每个文件对应一个键，并通过 `worker.extraVolumes` 与 `worker.extraVolumeMounts` 把每个键挂载为独立文件（见[额外环境变量与卷挂载](#额外环境变量与卷挂载)）。键名即文件名：

```yaml
worker:
  extraVolumes:
    - name: panel-secrets
      secret:
        secretName: dopusk-panel-secrets
  extraVolumeMounts:
    - name: panel-secrets
      mountPath: /run/dopusk/panel-secrets/gitlab-admin-token
      subPath: gitlab-admin-token
      readOnly: true
```

   每个文件都必须通过 `subPath` 挂载；不要把整个 Secret 挂载到 `secretsDir` 上。Kubernetes 会把挂载的 Secret 中的文件以符号链接的形式提供，而 `worker` 拒绝把符号链接当作凭据文件。之后新增凭据时，需要在 `worker.extraVolumeMounts` 中再加一条并滚动更新 `worker`。通过 `subPath` 挂载的文件不会跟随 Secret 的后续变更：轮换凭据后请重启 `worker`。

| 系统类型 | 凭据文件的内容 |
|---|---|
| `gitlab` | 管理员令牌 |
| `github` | GitHub App 的私钥（PEM） |
| `google-workspace` | 启用域范围委派的服务账号密钥（JSON） |
| `tailscale` | OAuth 客户端密钥 |
| `headscale` | API 密钥 |

3. **在面板中接入系统。** 打开 **Systems → Connect a system**，按[从面板接入系统](./ADMIN.md#从面板接入系统)的步骤操作：类型、连接、范围、连接检查，然后以 `observe` 或 `off` 启用。面板只要求填写文件名，凭据值没有输入框。

`enabled: false` 时，面板会拒绝接入、修改或启用系统；查看与停用仍然可用。此后若某个面板系统的编码出现在配置的 `systems[]` 中，它会在下一次 `dopusk migrate` 时变为配置系统。

## 接入 VPN 网关（Compose）

Helm chart 尚不支持 VPN：`deploy/chart/values.schema.json` 中的 `systems[].type` 仍拒绝 `vpn`。请通过 Docker Compose 配合 `deploy/compose/minimal/compose.vpn.yaml` 与 `deploy/compose/minimal/config.vpn.example.yaml`（或直接向 `worker` 传递 `config.yaml` 与环境变量的其他部署方式）来部署 VPN 网关（WireGuard、AmneziaWG 与 OpenVPN）。

在 `deploy/compose/minimal/` 目录下执行：

```sh
install -m 644 config.vpn.example.yaml config.yaml
# 在 .env 中设置 DOPUSK_VPN_CLIENT_KEY、DOPUSK_SMTP_USER、DOPUSK_SMTP_PASSWORD，
# 若使用 OpenVPN，还需设置 DOPUSK_VPN_OPENVPN_CA_KEY 与 DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY
docker compose -f compose.yaml -f compose.vpn.yaml config -q
docker compose -f compose.yaml -f compose.vpn.yaml up -d
```

`compose.vpn.yaml` 仅向 `worker` 注入 VPN 与 SMTP 变量（`api` 与 `migrate` 均不接收）：

```yaml
systems:
  - code: vpn-eu
    name: VPN EU
    type: vpn
    reconcileCeiling: observe
    connection:
      agentUrl: https://vpn-eu.example.com:7443
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        <gateway agent certificate PEM>
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        <worker client certificate PEM>
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 198.51.100.0/24
          publicAddress: vpn-eu.example.com:51820
          routes: [203.0.113.0/24]
    secrets:
      agentClientKeyEnv: DOPUSK_VPN_CLIENT_KEY
      # 配置 openvpn 端点时必需：
      # openvpnCaKeyEnv: DOPUSK_VPN_OPENVPN_CA_KEY
      # openvpnTlsCryptKeyEnv: DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY
      # openvpnCaKeyPassphraseEnv: DOPUSK_VPN_OPENVPN_CA_PASSPHRASE
```

| 环境变量 | `systems[].secrets` 键 | 是否必需 | 内容 |
|---|---|---|---|
| `DOPUSK_VPN_CLIENT_KEY` | `agentClientKeyEnv` | 始终必需（`type: vpn`） | `worker` 固定指纹自签名 mTLS 客户端私钥 PEM |
| `DOPUSK_VPN_OPENVPN_CA_KEY` | `openvpnCaKeyEnv` | 配置了 `openvpn` 端点时必需 | OpenVPN 客户端 CA 私钥 PEM（`PKCS#1`、`PKCS#8` 或 `SEC1`；RSA、P-256 或 P-384） |
| `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY` | `openvpnTlsCryptKeyEnv` | 配置了 `openvpn` 端点时必需 | OpenVPN 静态控制信道密钥 PEM（`tls-crypt` 或 `tls-auth`） |
| `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` | `openvpnCaKeyPassphraseEnv` | 仅当纳管了带口令加密的现有 CA 私钥时 | `openvpnCaKeyEnv` 的解密口令 |
| `DOPUSK_SMTP_USER`、`DOPUSK_SMTP_PASSWORD` | — | 使用默认 `compose.vpn.yaml` 时始终必需（`:?`），详见下文 | 用于邮件发送配置文件的 SMTP 中继凭据 |

在 `.env` 中，多行 PEM 密钥请格式化为使用 `\n` 转义的单行双引号字符串（例如 `printf 'DOPUSK_VPN_CLIENT_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' worker-client.key)" >> .env`）。除非 `openvpnCaKeyEnv` 已加密且 `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` 非空，否则请在 `config.yaml` 中将 `openvpnCaKeyPassphraseEnv` 保持注释：`worker` 在启动时会要求 `systems[].secrets` 中列出的每个变量均已设置且非空。在 `compose.vpn.yaml` 中，三个 OpenVPN 变量默认为空（`:-`），以便仅部署 WireGuard/AmneziaWG 的 Compose 环境直接省略；而默认的 `compose.vpn.yaml` 通过 `:?` 强制要求 `DOPUSK_SMTP_USER` 与 `DOPUSK_SMTP_PASSWORD`，若未设置或为空则 Compose 变量替换会直接报错。若使用的 SMTP 中继无需认证，请从 `config.yaml` 中删除 `userEnv` 与 `passwordEnv`，并从 `compose.vpn.yaml` 中移除这两行。

关于下载、验证与安装 `dopusk-vpn-agent`、生成专用 OpenVPN 客户端 CA（`dopusk vpn-ca init`）、配置 `server.conf` 以及验证签发与回收，请参阅[接入 VPN 网关](./ADMIN.md#接入-vpn-网关)。如需纳管现有的 OpenVPN PKI，请参阅[纳管现有 VPN 网关](../ADOPTION.md#4-adopt-existing-vpn-gateways)。

## 公开面板

Helm chart 会暴露 `api` Service（`service.port`，默认为 `80`）。chart 内置两种发布方式，默认均关闭且彼此独立：根据集群基础设施启用其中之一；若部署方自行管理入口对象，可两者均不启用。

**Ingress**（`ingress.enabled: true`）：配置 `ingress.className`、`ingress.hosts[]`、`ingress.tls[]`。TLS Secret 需位于发布命名空间中。

**Gateway API**（`httpRoute.enabled: true`）：chart 会在发布命名空间中渲染一个 `HTTPRoute`（`gateway.networking.k8s.io/v1`），将 `httpRoute.pathPrefix`（默认 `/`）流量转发至 `api` Service。

```yaml
httpRoute:
  enabled: true
  parentRefs:
    - name: shared-gateway
      namespace: gateway-system
      sectionName: https
  hostnames:
    - dopusk.example.com
```

- Helm chart 不负责创建 Gateway、GatewayClass 或 TLS 证书。`parentRefs`（必填）必须指向已存在的 Gateway；监听器、TLS 配置及证书均归属该 Gateway 管理。
- 集群中必须已安装 Gateway API CRD，且对应监听器必须允许来自发布命名空间的路由（`allowedRoutes.namespaces` 默认为 `Same`，仅允许 Gateway 自身所在命名空间）并匹配路由主机名。
- Gateway 终结 TLS 后以明文 HTTP 与 `api` 通信。`app.baseUrl` 仍应设为对外公开的 `https://` 地址：通知邮件中的链接及 OIDC 重定向 URI 均基于该地址生成。
- `api` 的 NetworkPolicy 必须放行 Gateway 数据面 Pod（即实际向 `api` 发起连接的 Pod）：将其所在命名空间加入 `networkPolicy.api.ingress.from`。除非将代理部署在其他命名空间，否则 Envoy Gateway 的数据面命名空间通常为 `envoy-gateway-system`：

```yaml
networkPolicy:
  api:
    ingress:
      from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: envoy-gateway-system
```

`api` 会根据 `Accept-Encoding` 压缩 Web 面板的文本类静态资源（`br` 与 `gzip`）。位于 `api` 之前的反向代理、Ingress 或 Gateway 无需配置静态资源压缩。

## 通知渠道

通知渠道通过 values 配置（`notify.channels`、`notify.routes`）：chart 会将其渲染至配置文件的 `notify` 节，并且仅针对配置了 `webhookUrlEnv` 的渠道向 `worker` 注入对应环境变量。默认不配置任何渠道：不发送渠道通知，且 `worker` 的 Secret 中无需包含 Webhook。

```yaml
notify:
  channels:
    - name: team-chat
      adapter: pachka            # pachka、webhook（通用 JSON）、log 或 none
      webhookUrlEnv: DOPUSK_NOTIFY_WEBHOOK_URL
  routes:
    "*": team-chat               # 默认路由；也可按具体事件名单独路由
    "drift.detected": team-chat
```

- Webhook URL 属于密钥：请将其写入 `worker` Secret 中对应 `webhookUrlEnv` 的键（或通过 `secrets.worker.connectorKeys.<VARIABLE>` 指向其他 Secret 与键）。`api` 与 `migrate` 永远不会读取该地址。
- 当仅配置了一个渠道且未配置 `routes` 时，所有事件都会发往该渠道；配置了 `routes` 时，未匹配到任何路由规则（且未配置 `"*"`）的事件不会被发送。Helm 在渲染时会校验每条渠道引用。如需在 overlay 中移除继承的路由，请将其值设为 `null`。`routes` 中出现未知事件名会导致 `worker` 在启动时退出。
- `log` 与 `none` 适配器不需要 Webhook。增删渠道会改变配置文件内容，在下次升级时会自动重启 Pod；仅修改 Webhook URL 时则需手动重启 `worker`（见[运维操作](#运维操作)）。

除 `"*"` 外，`notify.routes` 支持的有效事件名称如下：

| 事件 | 说明 |
|---|---|
| `request.awaiting_approval` | 申请项正在等待审批人作出决定 |
| `item.approved` | 申请项已获批准 |
| `item.rejected` | 申请项已被驳回 |
| `grant.active` | 授权已在目标系统中配置生效 |
| `grant.level_change_failed` | 申请变更授权权限级别失败 |
| `grant.failed` | 授权授予失败 |
| `revoke.failed` | 授权回收失败 |
| `grant.expiry_reminder` | 授权即将到期提醒 |
| `grant.revoked` | 授权已回收 |
| `request.auto_cancelled` | 超时未决的申请已自动撤回 |
| `offboarding.completed` | 人员离职回收已完成 |
| `drift.detected` | 检测到预期授权与目标系统实际状态存在权限漂移 |
| `drift.extra_removed` | 强制对账已自动移除目标系统中的多余权限 |
| `drift.regrant_failed` | 强制对账尝试重新授予缺失权限失败 |
| `drift.account_enabled` | 已根据账号状态漂移项重新启用关联账号 |
| `drift.account_disabled` | 已根据账号状态漂移项禁用关联账号 |
| `drift.account_failed` | 根据账号状态漂移项启用或禁用关联账号永久失败或耗尽重试次数 |
| `secret.expiring` | 系统连接器密钥即将到期 |
| `secret.rejected` | 系统连接器密钥被目标系统拒绝 |
| `vpn.device_created` | 已为浏览器配置领取创建 VPN 设备（仅发邮件；绝不路由至通知渠道） |
| `vpn.profile_failed` | VPN 配置文件邮件投递失败；未成功投递的设备已被回收 |
| `role.granted` | 在面板中授予管理员角色 |
| `role.removed` | 在面板中移除管理员角色 |
| `role.first_admin` | 登录时自动引导生成首位管理员 |
| `cli.role_changed` | 通过 CLI 变更用户角色 |
| `cli.person_reactivated` | 通过 CLI 重新激活人员 |
| `account.linked` | 外部账号已关联至人员 |
| `account.failed` | 入职配置创建外部账号失败 |
| `drift.accepted` | 权限漂移已纳管为预期授权状态 |
| `entitlement.apply_failed` | 将权限项变更应用至已有授权失败 |
| `entitlement.roles_changed` | 权限项关联的外部角色已更新 |
| `settings.changed` | 管理员设置已更新 |
| `request.for_recipient` | 已代他人提交权限申请 |
| `item.cancelled_by_requester` | 申请人已撤回申请项 |
| `item.cancelled_retired` | 权限项已停用，待审批申请项被自动撤回 |
| `extension.cancelled_retired` | 权限项已停用，待审批延期申请被自动撤回 |
| `extension.cancelled_grant_revoked` | 授权已回收，待审批延期申请被自动撤回 |
| `item.cancelled_grant_revoked` | 授权已回收，待审批申请项被自动撤回 |
| `request.submitted` | 申请提交确认回执（仅发邮件；绝不路由至通知渠道） |

## 邮件通知

除通知渠道外，流程参与人（申请人、接收人、审批人）还会收到各自语言的系统邮件。邮件通知默认关闭：当 `notify.email.enabled: false` 时，chart 不会渲染任何 SMTP 相关配置。`api` 从不连接邮件中继，邮件统一由 `worker` 发送。

```yaml
notify:
  email:
    enabled: true
    from: "dopusk <noreply@example.com>"
    smtp:
      host: smtp.example.com
      port: 587
      security: starttls         # starttls、tls 或 none
      user: dopusk               # 若中继无需认证则省略
secrets:
  worker:
    smtp:
      enabled: true              # 仅向 worker 注入密码
networkPolicy:
  worker:
    egress:
      - ports:
          - 443
        ipBlock:
          cidr: 198.51.100.0/24
      - ports:                   # SMTP 中继
          - 587
        ipBlock:
          cidr: 203.0.113.25/32
```

- **中继、端口与 TLS 模式：** 请使用部署方（或企业内部）允许集群发信的邮件中继。TLS 模式需与端口匹配：587 端口使用 `starttls`，465 端口使用 `tls`（隐式 TLS），仅内网可信中继在 25 端口或本地端口可使用 `none`。容器镜像必须信任中继证书；若使用私有 CA，请通过 `worker.extraVolumes` 挂载证书并通过 `worker.extraEnv` 设置 `NODE_EXTRA_CA_CERTS`，参见[额外环境变量与卷挂载](#额外环境变量与卷挂载)。
- **SMTP 账号与密码：** 直接填写用户名时设置 `notify.email.smtp.user`；若用户名保存在 Secret 中，则设置 `notify.email.smtp.userEnv: DOPUSK_SMTP_USER`。开启 `secrets.worker.smtp.enabled` 以传递密码。两项凭据均从 `secrets.worker.smtp.existingSecret` 读取（默认回退至 `secrets.worker.existingSecret`）。用户名键默认取环境变量名，也可通过 `secrets.worker.smtp.userKey` 覆盖；密码键与环境变量名默认均为 `DOPUSK_SMTP_PASSWORD`，可在同一节通过 `key` 和 `envName` 覆盖。若已配置的凭据缺失，`worker` 会在启动时停止并报告变量名。使用免认证中继时，请同时省略 `user` 与 `userEnv`，并保持密码映射关闭。
- **发件人：** `from` 为带可选显示名称的邮箱地址。部署方须拥有该邮箱域名：为该中继发布 SPF 记录、在中继上配置 DKIM 签名并添加 DMARC 策略，否则邮件客户端可能将邮件归入垃圾箱。`dopusk` 按原样使用该发件地址，并附加 `Auto-Submitted: auto-generated` 邮件头及形如 `<notification.<id>@<from 域名>>` 的 `Message-ID`。
- **出站放行：** `worker` 的 NetworkPolicy 仅允许连接显式列出的目标：请将中继服务器的地址与端口加入 `networkPolicy.worker.egress`。缺少该规则会导致邮件在重试窗口耗尽后保持 `failed` 状态。NetworkPolicy 不支持主机名，请填写中继地址的 CIDR。
- **邮件语言：** 邮件遵循收件人的个人偏好语言，未设置时回退至全局默认语言（**Settings**）。
- **验证方法：** 升级完成后以测试用户身份提交一条申请；申请人应收到“request submitted”确认邮件。若未收到，请参照[邮件未送达排查手册](../runbooks/emails-do-not-arrive.md)排查。

## 额外环境变量与卷挂载

`api`、`worker` 与 `migrate` 各自支持 Kubernetes 原生格式的 `extraEnv`、`extraEnvFrom`、`extraVolumes` 与 `extraVolumeMounts`（即 `EnvVar`、`EnvFromSource`、`Volume`、`VolumeMount`）。针对单个进程的配置仅作用于该进程：`api` 的 `extraEnvFrom` 绝不会传递给 `worker` 或 `migrate`，从而保证各进程间的密钥隔离。

```yaml
worker:
  extraEnv:
    - name: HTTPS_PROXY
      value: "http://proxy.example.com:3128"
    - name: NODE_EXTRA_CA_CERTS
      value: /etc/ssl/extra/ca.crt
  extraVolumes:
    - name: extra-ca
      configMap:
        name: corporate-ca
  extraVolumeMounts:
    - name: extra-ca
      mountPath: /etc/ssl/extra
      readOnly: true
```

- `extraEnvFrom` 会将所引用 Secret 或 ConfigMap 中的全部键作为环境变量暴露给该进程。请仅引用该进程有权读取的对象：包含连接器令牌的 Secret 绝不能挂载到 `api`。
- chart 会自行渲染 `DOPUSK_ENV`、`DOPUSK_CONFIG` 与 `DOPUSK_CLOCK_FILE`，并拒绝在 `extraEnv` 中手动设置这三项：生产部署始终运行在 production 模式且不允许时钟偏移。由于 chart 无法检查 `extraEnvFrom` 引用对象内部的键，请同样避免在其中放入这三个变量。
- 卷名 `config` 与 `tmp` 已被 chart 占用，请勿重复使用。
- 以 `DOPUSK_*` 开头的环境变量会为接收到它的进程覆盖配置文件中的对应标量设置（`systems` 列表无对应环境变量）。若需覆盖，请将其配置到所有读取该设置的进程中：`DOPUSK_APP_BASE_URL`、`DOPUSK_DB_MAX_CONNECTIONS`、`DOPUSK_AUTH_IDENTITY_SYSTEM`、`DOPUSK_AUTH_SESSION_LIFETIME`、`DOPUSK_LIFECYCLE_EXPIRY_EVERY`、`DOPUSK_SNAPSHOT_INTERVAL`、`DOPUSK_OTLP_ENDPOINT`、`DOPUSK_METRICS_PORT`、`DOPUSK_BOOTSTRAP_ADMIN`、`DOPUSK_RECONCILE_CEILING`。其中大部分在 Helm values 中均有对应配置项，优先使用 values。
- 另有四个进程运行时变量用于在 YAML 配置之外设置 HTTP 监听与静态资源路径：`DOPUSK_HOST`（绑定地址，默认 `0.0.0.0`，回退至 `HOST`）、`DOPUSK_PORT`（`api` HTTP 端口，默认 `3000`，回退至 `PORT`；容器镜像默认设置 `DOPUSK_PORT=3000`）、`DOPUSK_WORKER_PORT`（`worker` 探针 HTTP 端口，默认 `3001`，依次回退至 `DOPUSK_PORT` 与 `PORT`——使用容器镜像运行 `worker` 时请显式设置 `DOPUSK_WORKER_PORT`，以免与镜像内置的 `DOPUSK_PORT=3000` 冲突），以及 `DOPUSK_STATIC_DIR`（`api` 托管的构建后 Web 静态资源目录，容器镜像中设为 `/app/apps/web/dist`）。
- Helm 仅校验 `extraVolumes` 与 `extraVolumeMounts` 的名称不冲突；若卷来源配置有误，将在 Kubernetes 调度 Pod 时暴露。

## 连接器校验

在试点上线前，请一次性确认 Keycloak 服务客户端与 GitLab 令牌均严格满足且不超出 `dopusk` 的权限需求：`bun run verify:connectors` 会针对 Keycloak 的**测试 Realm** 与 GitLab 的**测试群组**运行连接器校验，并输出“检查项 → 结果”清单。该命令在仓库本地检出目录中执行，无需预先部署 `dopusk` 实例。除非明确将 Realm 标记为测试 Realm 且为 GitLab 配置测试群组与用户名前缀，否则命令会直接拒绝执行且不发出任何 API 请求。

1. 在仓库根目录安装依赖：`bun install`。
2. 编写校验配置文件（例如 `verify-connectors.yaml`），并存放在代码仓库之外：默认会在当前目录查找该文件，且 `.gitignore` 并未忽略它。配置文件中仅包含名称，地址与密钥通过环境变量传入。

   ```yaml
   keycloak:
     realm: test          # 仅填写名称；地址通过环境变量传入
     clientId: dopusk-service
     testRealm: true      # 非 true 时校验套件拒绝运行
     group: dopusk-verify # 顶级测试群组：不存在时自动创建；若已存在则必须专用于本次测试
     role: app-viewer     # 已存在的 Realm 角色，将授予测试群组
     checkPerms:
       protectedUsers: [dopusk-verify-protected] # 仅限已禁用的测试夹具账号
       unprotectedUser: dopusk-verify-unprotected # 已禁用、未受保护的测试夹具账号
       privilegedGroup: dopusk-verify-privileged  # 持有禁止角色的独立测试群组
       forbiddenRealmRoles: [app-admin]            # 必须保持不可分配的高权限 Realm 角色
       forbiddenCompositeRoles: [ops-lead]         # 包含上述禁用角色的复合角色
       benignCompositeRoles: [app-reader]          # 不含高权限的普通复合角色
   gitlab:
     testGroup: sandbox/dopusk-verify # 已存在的群组：本次校验唯一会修改的群组
     usernamePrefix: dopusk-verify-   # 本次校验唯一允许创建或封禁的用户名前缀
     oidcProvider: keycloak           # 与 values 中 GitLab 系统配置的身份提供方一致
   emailDomain: example.com           # 测试账号将在 <login>@<domain> 接收“设置密码”邮件
   ```

   `checkPerms` 下填写的每一个名称都必须提前存在于测试 Realm 中；缺失任意一项均会导致探针报错。
3. 导出四个环境变量：`DOPUSK_VERIFY_KEYCLOAK_BASE_URL`、`DOPUSK_VERIFY_KEYCLOAK_CLIENT_SECRET`、`DOPUSK_VERIFY_GITLAB_BASE_URL`、`DOPUSK_VERIFY_GITLAB_TOKEN`。配置文件路径可通过 `DOPUSK_VERIFY_CONFIG` 指定（默认为当前目录下的 `verify-connectors.yaml`）。
4. 先预览执行计划：`bun run verify:connectors --dry-run` 仅打印调用清单而不做任何改动；确认无误后再运行 `bun run verify:connectors`。

请为 Keycloak 指定一个专用的测试群组：校验完成后该群组将仅保留 `keycloak.role` 这一个角色（原有其他角色会被替换），同时 `kc:check-perms` 会对其执行角色分配测试。若指定群组已存在且包含成员、子群组或除 `keycloak.role` 以外的其他角色，命令会直接拒绝且不做任何修改。

运行前，请在单独的 `privilegedGroup` 中创建一个带 `dopusk-verify-` 前缀且处于禁用状态的虚构账号，为该群组授予一个禁止角色，然后重新运行 `keycloak-setup`。普通测试群组不得包含该账号。`kc:check-perms` 会拒绝不符合前缀或处于启用状态的账号；它会验证普通群组成员关系可正常添加和移除、高权限群组成员变更被拒绝，以及使用非法输入检验账号变更均被拒绝。务必仅在测试 Realm 中运行。

另行创建一个同样带该前缀的已禁用账号作为 `unprotectedUser`，将其放在高权限群组之外且不持有任何 `benignCompositeRoles`。`kc:check-perms` 会逐一为其授予并随后移除这些普通复合角色（若该账号已持有其中任一角色则会拒绝运行）。对禁止角色的映射测试则会创建一个临时账号 `dopusk-verify-probe-<id>` 并测试后删除；若 `allow-delete-probe-account` 检查项失败，请手动删除该临时账号。

单次运行会在测试环境中留下：带测试角色的 Keycloak 测试群组、一个已禁用的 Keycloak 账号以及一个已封禁的 GitLab 用户（分别命名为 `<prefix>kc-<id>` 与 `<prefix>gl-<id>`）；测试过程中授予的成员关系均会被回收，GitLab 用户不会被删除。仅当某个系统的 `check` 步骤失败时才会跳过其写入步骤；即使 `read objects` 失败，该系统的测试账号仍会被创建。命令输出不包含服务地址与密钥值，但会打印 Realm、客户端、角色、群组及用户名前缀——粘贴到任务记录前请先检查。退出码含义：`0` 全部通过，`1` 至少一项失败，`2` 校验套件拒绝运行。

### 校验 Kubernetes

请在源码检出目录针对专用测试集群手动运行该项校验（CI 中使用的是 API 桩）。请参照[安装步骤](#接入-kubernetes-集群)准备一个测试命名空间、连接器 ServiceAccount 及其 RBAC 与两项准入策略，在两项准入策略中设置测试前缀，并将该前缀专门保留给校验测试账号使用：

```yaml
kubernetes:
  testNamespace: team-a
  prefix: dopusk-verify-
  levels: [view, edit, admin]
  clusterLevels: [view]
```

将 `DOPUSK_VERIFY_CONFIG` 指向配置文件路径，并通过 `DOPUSK_VERIFY_KUBERNETES_SERVER` 与 `DOPUSK_VERIFY_KUBERNETES_TOKEN` 提供测试集群 API 地址与 ServiceAccount 令牌；如需私有 CA，可在配置中设置 `kubernetes.caCert` 为集群的 PEM CA 证书包。命名空间权限阶梯必须包含 `view`，请使用测试清单中的权限阶梯。

```sh
bun run verify:connectors kubernetes --dry-run
bun run verify:connectors kubernetes
```

在调用 API 前，该目标要求必须配置测试命名空间及以 `dopusk-verify-` 开头的前缀。它会先校验必需权限与拒绝探针，随后向 RoleBinding 与 ClusterRoleBinding 两个端点发送允许和被拒绝的 `dryRun=All` 创建请求。检查全部通过后，它会在测试命名空间中为虚构用户 `<prefix>verify-<runId>` 创建一个 `view` 级别的 RoleBinding 并随后删除；若清理失败，报告会输出该测试对象的名称以便排查。

## 应急命令

以下命令在 `api` Deployment（release 名为 `dopusk`）的 Pod 中执行，每条命令都会写入一条审计事件：

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> user
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]
```

- `set-role` 用于在无人能够通过面板操作时授予或移除管理员角色：例如无法登录时赋予首位管理员，或因误操作导致系统中已无管理员时恢复权限。
- `reactivate` 用于恢复被误执行离职回收的人员：该人员恢复为启用状态、解除 `dopusk` 登录封锁，并入队任务重新启用 `dopusk` 在 Keycloak 与 GitLab 中禁用的外部账号；对于连接器不支持重新启用账号的系统，仅清除 `dopusk` 侧的禁用标记。**不会**自动恢复此前已回收的授权：请按需重新提交权限申请。
- `login-link` 用于在 OIDC 登录提供方不可用时，为在职且未被封禁的 `admin` 用户签发一个短期、一次性登录 URL：运行该命令，打开打印出的 `/login#login-link=...` URL，然后点击 **Sign in**。关于 `--ttl`、`--origin` 及审计记录，请参阅[首位管理员与应急 CLI](./ADMIN.md#首位管理员与应急-cli)。

## 配置参考

关于 VPN 网关连接与当前代理的作用域，请参阅[接入 VPN 网关（Compose）](#接入-vpn-网关compose)、[接入 VPN 网关](./ADMIN.md#接入-vpn-网关)以及[纳管现有 VPN 网关](../ADOPTION.md#4-adopt-existing-vpn-gateways)。

下表列出 `deploy/chart/values.yaml` 中控制行为与密钥的关键配置及其默认值；其余完整配置项参见 `deploy/chart/README.md` 的 **Values** 一节。时长字符串格式支持 `30s`、`10m`、`12h`、`14d`。

### 行为配置

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `app.baseUrl` | `https://dopusk.example.com` | Web 面板公开 URL，用于生成通知链接及 OIDC 回调地址 `{app.baseUrl}/api/auth/callback/{auth.providers[].id}` |
| `bootstrapAdmin` | 空 | 首位管理员邮箱地址；为空或有效邮箱 |
| `reconcileCeiling` | 空 | 对账全局紧急开关：将所有系统限制为不超过此模式。可选 `observe` 或 `off`；留空则保留各系统自身上限。禁止设为 `enforce`（需按系统单独配置） |
| `telemetry.enabled` | `true` | 允许 `worker` 在管理员于面板中选择 **Send anonymous usage reports** 后发送每日[匿名使用统计](../TELEMETRY.md)（未选择时不发送）。设为 `false` 可为整套部署禁用统计上报且不再询问 |
| `auth.providers[].issuer` | `https://idp.example.com/realms/main` | `type: oidc`：用于登录的签发方地址 |
| `auth.providers[].baseUrl` | `https://api.github.com` | `type: github`：GitHub Enterprise Server 的 API 地址 |
| `auth.providers[].id` | `keycloak` | 登录提供方的稳定标识，用于回调 URL 及已存账号的身份归属 |
| `auth.providers[].name` | `Keycloak` | 登录提供方的显示名称 |
| `auth.providers[].type` | `oidc` | 登录协议：`oidc` 或 `github`（GitHub OAuth） |
| `auth.providers[].system` | 未设置 | 可选关联系统，用于按提供方 `sub` 匹配该系统的外部账号 |
| `auth.providers[].hostedDomain` | 未设置 | 设置时强制要求登录用户的已验签 ID 令牌包含匹配的 `hd` 声明 |
| `auth.providers[].require` | 未设置 | 每次登录均检查的条件。`type: oidc`：`claim`（已验签 ID 令牌中的声明名）与 `anyOf`（允许的字符串值列表）；`type: github`：`org` 与 `teams`。不匹配时以 `membership_required` 拒绝登录（见[第 2 步](#2-keycloak-realm)） |
| `auth.providers[].scopes` | `[openid, profile, email]` | 登录时请求的 scopes；`github` 提供方默认为 `[read:org, user:email]` |
| `auth.providers[].clientId` | `dopusk-web` | 登录提供方的客户端 ID |
| `auth.providers[].clientSecretEnv` | `DOPUSK_OIDC_CLIENT_SECRET` | 保存登录客户端密钥的环境变量名 |
| `auth.providers[].emailTrust` | `claim` | 是否信任该提供方返回的邮箱：`claim`（仅当 `email_verified: true`）、`always` 或 `never`（见[第 2 步](#2-keycloak-realm)）；`github` 提供方仅接受 `never` |
| `auth.sessionSecretEnv` | `DOPUSK_AUTH_SECRET` | 保存会话签名密钥的环境变量名 |
| `auth.identitySystem` | `keycloak` | 用于入职配置的主身份系统；必须匹配某个 `systems[].code` |
| `auth.sessionLifetime` | `12h` | 会话有效期 |
| `systems[].code` | — | 系统唯一编码，不能为 `.` 或 `..` |
| `systems[].name` | — | 面板中显示的系统名称 |
| `systems[].type` | — | Chart 支持 `keycloak`、`gitlab`、`google-workspace`、`github`、`postgres`、`tailscale`、`headscale`、`sentry` 与 `ssh-ca`。不支持 `vpn`；`kubernetes` 与 `vpn` 仅在 chart 外的 `config.yaml` 中配置（Compose VPN 见 `deploy/compose/minimal/compose.vpn.yaml` 与 `deploy/compose/minimal/config.vpn.example.yaml`） |
| `systems[].connection` | — | 系统连接地址与参数，不含密钥。Keycloak 与 GitLab 支持 `protectedAccounts`（免于账号禁用与密码邮件的登录名、邮箱或外部 ID；普通成员关系仍参与对账）。Keycloak：`baseUrl`、`realm`、服务客户端 `clientId`、`forbiddenRoles`（`realm`、`clients` 下在内置列表之外永不分配的角色，复合角色由快照识别，见第 2 节）、`personAttributes`（`title`、`team` 映射到人员职位与部门的用户属性名）、`personAttributes.yandexIamSubjectId`（保管 [Yandex IAM 主体 ID](#用户的-yandex-iam-主体-id) 的受保护属性）、`personAttributes.federationNameId`（保存 [Yandex Cloud 身份联合](#通过身份联合) NameID 的属性），这两个属性均无默认值；`actionLifespanSeconds`（“设置密码”邮件链接有效秒数，默认 `86400`）、`nameFormat`（默认 `lastFirst`，或 `firstLast`）、`directRoles`（`mode`：默认 `remove` 或 `ignore`；`keep`：需保留的角色标识 `realm:<name>`、`client:<client>:<name>`）、`import`（`excludeGroups`、`excludeAccounts`、`serviceAccounts`、`legacyAccounts`、`externalAccounts`）。GitLab：`baseUrl`、`oidcProvider`（GitLab 账号上的身份提供方名称；当 `createAccounts` 为 `true` 或设置了 `oidcUidField` 时必填）、`oidcUidField`（默认为 `sub`，或设为 `login`：GitLab 用作身份 `extern_uid` 的 Keycloak 账号字段）、`createAccounts`（设为 `true` 时自动创建缺失的 GitLab 账号）、`scope`（`groups`、`projects`、`usernamePrefix`）、`import`（`excludeGroups`、`excludeAccounts`、`serviceAccounts`、`legacyAccounts`、`externalAccounts`）。Sentry：`baseUrl`、`organizationSlug`、`createAccounts`、`sendInvite`、`caCert`、`protectedAccounts`（连接器会拒绝修改或移除这些账号的组织角色；对账仍会列出它们，`import.excludeAccounts` 可跳过某个账号）、`import`（`excludeGroups`、`excludeAccounts`、`serviceAccounts`、`legacyAccounts`、`externalAccounts`） |
| `systems[].secrets` | — | `worker` 环境变量名称：Keycloak `clientSecretEnv`、GitLab `tokenEnv`、Google Workspace `serviceAccountKeyEnv`、GitHub `privateKeyEnv`、PostgreSQL `urlEnv`（当 `connection.auth.provider` 为 `aws_rds_iam` 时另加 `awsAccessKeyIdEnv`、`awsSecretAccessKeyEnv` 及可选 `awsSessionTokenEnv`；当 `connection.auth.provider` 为 `yandex_mdb` 时另加 `yandexSaKeyJsonEnv`）、Tailscale `oauthClientSecretEnv`、Headscale `apiKeyEnv`、Sentry `tokenEnv`、SSH CA `caPrivateKeyEnv`，以及（chart 外）VPN `agentClientKeyEnv`，OpenVPN 另加 `openvpnCaKeyEnv`、`openvpnTlsCryptKeyEnv` 及可选 `openvpnCaKeyPassphraseEnv` |
| `systems[].secretExpiresAt` | — | 密钥到期日期；提前 30 天与 7 天发出告警 |
| `systems[].mark` | — | 系统图形徽标编号（`0` 到 `11`）；省略时自动分配 |
| `systems[].reconcileCeiling` | `observe` | 系统对账模式上限：`off`、`observe` 或 `enforce` |
| `systems[].offboardingUnmanagedAccess` | `remove` | 离职回收禁用账号后是否同时移除系统作用域内的未纳管权限（快照中的成员关系，以及 Keycloak 中除默认角色和 `connection.directRoles.keep` 外的直接角色）：`remove` 或 `keep` |
| `systems[].reconcileRestoreDeletedAccounts` | `true` | 在非身份系统且连接器支持创建账号（`createAccounts` 不为 `false`）的有效 `enforce` 模式下，当未合并的在职人员仍持有 `enforce` 授权但其关联账号已被外部删除时，自动解除该失效账号关联并通过 `sync_grant` → `ensure_account` 重建账号与成员关系；设为 `false` 可按系统关闭 |
| `panelSystems.enabled` | `false` | 允许管理员从面板接入系统；见[从面板接入系统](#从面板接入系统)。关闭时不渲染任何内容 |
| `panelSystems.secretsDir` | 空 | `worker` 容器内凭据目录的绝对路径；启用时必填。仅挂载到 `worker` |
| `panelSystems.allowedHosts` | `[]` | 允许向其发送面板凭据的主机名，或至少含两级标签的 `*.` 后缀；启用时至少填写一个 |
| `mcp.allowedOrigins` | `[]` | 允许向 MCP 端点 `POST /mcp` 发送 `Origin` 请求头的精确 origin 列表（协议、主机与可选端口，不含路径）。智能体不发送该请求头：携带列表之外 `Origin` 的请求会被拒绝，且不会默认放行面板自身的 origin。为空时不渲染任何内容。见 [MCP 端点](../MCP.md#connect-an-agent) |
| `lifecycle.expiryEvery` | `5m` | 到期授权回收任务的执行周期；必须能整除一分钟、一小时或一天（`1s`–`30s`、`1m`–`30m`、`1h`–`12h`、`1d`） |
| `snapshot.interval` | `15m` | 外部系统快照刷新周期（刷新后随即运行对账）；必须能整除一分钟、一小时或一天（`1s`–`30s`、`1m`–`30m`、`1h`–`12h`、`1d`） |
| `outbox.retryLimit` | `10` | 发件箱任务最大重试次数 |
| `outbox.retryDelay` | `30s` | 首次重试前的等待延迟 |
| `outbox.retryDelayMax` | `10m` | 指数退避重试延迟的上限 |
| `notify.channels[]` | `[]` | 通知渠道列表：`name`、`adapter`（`pachka`、`webhook`、`log`、`none`）及保存 Webhook URL 的变量名 `webhookUrlEnv`（`pachka` 与 `webhook` 必填）；见[通知渠道](#通知渠道) |
| `notify.routes` | `{}` | 事件名称到渠道名称的映射；`"*"` 为默认路由 |
| `notify.email.enabled` | `false` | 是否启用参与人邮件通知；见[邮件通知](#邮件通知)。关闭时不渲染任何 SMTP 配置 |
| `notify.email.from` | 空 | 发件人邮箱及可选显示名称；启用邮件时必填 |
| `notify.email.smtp.host`、`.port`、`.security`、`.user`、`.userEnv` | 空、`587`、`starttls`、空、空 | SMTP 中继主机（启用时必填）、端口、TLS 模式（`starttls`、`tls` 或 `none`）、字面账号名或账号变量名；免认证中继可省略账号配置 |
| `observability.otlpEndpoint` | 空 | 链路追踪 OTLP 上报端点；留空则关闭导出 |
| `observability.metricsPort` | `9464` | `api` 与 `worker` 暴露 `/metrics` 的端口 |

### 密钥配置项

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `db.urlEnv` | `DOPUSK_DATABASE_URL` | 保存数据库连接字符串的环境变量名 |
| `db.maxConnections` | `10` | 每个进程的应用连接池大小（`api` 与 `worker` 还会另行打开最多 10 个连接的 `pg-boss` 连接池） |
| `secrets.create` | `false` | 由 chart 根据 `stringData` 创建三个 Secret，仅用于试用（第 4 步方式 B） |
| `secrets.api.existingSecret` | `dopusk-api-secrets` | `api` 使用的 Secret 名称；启用 `secrets.create` 时为自动创建的 Secret 名 |
| `secrets.api.databaseUrlKey` | `DOPUSK_DATABASE_URL` | 存放应用角色数据库连接串的键名 |
| `secrets.api.sessionSecretKey` | `DOPUSK_AUTH_SECRET` | 存放会话密钥的键名 |
| `api` 登录提供方密钥键 | 提供方的 `clientSecretEnv` | 每个登录提供方密钥直接以其环境变量名作为 Secret 中的键名 |
| `secrets.api.stringData` | `{}` | `api` Secret 的键值对；仅在 `secrets.create: true` 时允许使用 |
| `secrets.worker.existingSecret` | `dopusk-worker-secrets` | `worker` 使用的 Secret 名称 |
| `secrets.worker.databaseUrlKey` | `DOPUSK_DATABASE_URL` | 存放应用角色数据库连接串的键名 |
| `secrets.worker.stringData` | `{}` | `worker` Secret 的键值对；仅在 `secrets.create: true` 时允许使用 |
| `secrets.worker.connectorKeys` | `{}` | 当连接器密钥或渠道 Webhook 存放在其他 Secret 或不同键名下时，按变量名指定 `existingSecret` 与 `key` |
| `secrets.worker.smtp` | 禁用 | 配置 `existingSecret` 后同时提供 SMTP 账号与密码（默认回退至 `worker` Secret）。`userKey` 默认为账号变量名。启用 `enabled` 以注入密码，`key` 与 `envName` 默认均为 `DOPUSK_SMTP_PASSWORD` |
| `secrets.migrate.existingSecret` | `dopusk-migrate-secrets` | `migrate` 使用的 Secret 名称 |
| `secrets.migrate.databaseUrlKey` | `DOPUSK_DATABASE_URL` | 存放 Schema 拥有者数据库连接串的键名 |
| `secrets.migrate.stringData` | `{}` | `migrate` Secret 的键值对；仅在 `secrets.create: true` 时允许使用 |

### 镜像、工作负载、网络与指标

关于容器镜像、ServiceAccount、工作负载（副本数、端口、探针、资源配额、调度约束、`extraEnv`）、服务暴露（Service、Ingress、`HTTPRoute`）、PodDisruptionBudget、NetworkPolicy 及指标采集对象的完整配置键与默认值，均列于 `deploy/chart/README.md` 的 **Values** 一节。重点选项的行为说明见[公开面板](#公开面板)与[额外环境变量与卷挂载](#额外环境变量与卷挂载)。

### 名称覆盖

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `nameOverride` | 空 | 覆盖资源名称中的 chart 名称片段 |
| `fullnameOverride` | 空 | 覆盖生成的完整资源名称 |

## 运维操作

### 升级

从 2026.12.3 升级至 2026.12.4 请严格遵循下方的[从 2026.12.3 升级到 2026.12.4](#从-2026123-升级到-2026124)维护流程。每次版本升级前均请先查阅目标版本的发行说明（Release Notes），确认具体的升级与回滚要求。

1. **先备份数据库。** 每次升级前必须执行 PostgreSQL 备份；日常需保持每日备份并完成恢复验证（见[运维手册要求](../runbooks/index.md#requirements)）。
2. **校验 values。** 对照发行说明检查已移除或重命名的配置键（第 8 步），并使用目标版本的 chart 在本地渲染校验（`helm template ... -f values.yaml`，第 5 步）。
3. **升级 Chart。** 提升 chart 版本号（执行 `helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> --namespace dopusk -f values.yaml`，或在 Argo CD 中更新 `targetRevision` 并执行 sync）。`migrate` Job 会作为 `pre-upgrade` hook 先行执行；只有当 `migrate` 成功后，新的 `api` 与 `worker` Pod 才会滚动更新。在 `pre-upgrade` 阶段保留旧 Pod 运行前，请先查阅对应版本的专项升级说明。若 `worker` 连接的数据库 Schema 落后于自身预期迁移版本，它会在开放健康探针前直接退出，而 `api` 的 `/readyz` 会返回 `503`。对于运行中的 `worker`，若 `pg-boss` 队列停止工作，`/healthz` 会返回 `503`。
4. **验证升级结果。** 确认 `migrate` Job 已完成、`kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker` 成功，且 `GET /readyz` 返回 `200`。

#### Docker Compose

单主机部署（`deploy/compose/minimal/README.md`）：

1. **先备份数据库。** 升级前执行 PostgreSQL 备份（`pg_dump --no-unlogged-table-data`）并验证恢复。
2. **更新 `DOPUSK_VERSION` 与 `config.yaml`。** 在 `.env` 中设置新的 `DOPUSK_VERSION`，并在 `config.yaml` 中应用新增配置项。
3. **拉取镜像并重启。** 运行 `docker compose pull && docker compose up -d`（若启用了 VPN 叠加配置，需加上 `-f compose.yaml -f compose.vpn.yaml`）。Compose 会先停止 `api` 与 `worker`，在新镜像上校验 `config.yaml` 并运行 `migrate`，待 `migrate` 以状态码 `0` 退出后再启动 `api` 与 `worker`。
4. **验证。** 确认 `docker compose ps -a` 显示 `postgres`、`api` 与 `worker` 为 `healthy`、`migrate` 为 `Exited (0)`，且 `GET /readyz` 返回 `200`。

### 回滚

- **回滚前必须先恢复数据库。** 使用升级前备份按 [database-restore.md](../runbooks/database-restore.md) 恢复数据库：设置 `worker.replicas: 0` 与 `reconcileCeiling: observe`，还原 PostgreSQL 后在 `worker` 仍停止的情况下将 chart 回滚至与备份 Schema 匹配的版本。在以 `observe` 模式启动 `worker` 前，先检查未完成的 `outbox_task` 记录与已到期的授权，启动后复核权限漂移情况再移除全局限制。
- **仅当上一版本的发行说明明确标注 `Rollback without restore: yes` 时，方可跳过数据库恢复。** 这要求本次升级未新增任何 `dopusk` 数据库迁移且未改动 `pg-boss` Schema。此时可执行 `helm rollback dopusk <revision> --namespace dopusk`，或在 Argo CD 中还原 `targetRevision` 并同步。请注意 Helm 回滚本身不会撤销数据库或队列迁移。

### 从 2026.12.3 升级到 2026.12.4

本次升级会应用迁移 007–019。包含 GitLab 集成的部署必须安排停机维护窗口：迁移 010 会将 GitLab 权限目录与成员关系 JSON 字段中的 `accessLevel` 重命名为 `level`，旧版 `api` 与 `worker` 无法兼容新字段名。单机 Compose 部署请参照 `deploy/compose/README.md` 中从 2026.12.3 升级到 2026.12.4 的流程。

本流程中的 PostgreSQL 检查均需使用 Schema 拥有者身份执行（即 `migrate` 配置的数据库凭据）。

1. **准备维护窗口。** 保留好 2026.12.3 版本的 chart、容器镜像（含摘要 digest）、values 与 Secret 引用以备恢复。使用 2026.12.4 版本 chart 渲染您的 values 并配置对应的 2026.12.4 镜像。在窗口期内将全局 `reconcileCeiling` 设为 `observe`，并将各系统高于 `observe` 的 `reconcileCeiling` 下调至 `observe`。虽然该上限能限制自动对账，但在窗口期内仍请暂停 API 客户端与人工操作，因为显式操作与队列任务仍可能修改权限。同时通知外部 GitLab API 客户端改造为提交 `externalRef.level`（及可选 `maxLevel`）并读取单条授权上的 `level` 字段。
2. **在副本库预演。** 备份包含应用表与 `pgboss` Schema 的完整 PostgreSQL 数据库，恢复至具备相应角色的隔离测试库，确认 2026.12.3 的迁移历史、审计记录与队列任务均已就位。在预演升级前先执行下方第 4 步的前置 SQL 检查。请为迁移 007 预留充足时间——它在回填哈希链期间会锁定 `audit_event` 表。若此前曾运行过开发构建并在 `kysely_migration` 中记录了迁移 016，请在继续前将库中实际的 VPN 约束与索引同发布版的 `packages/db/schema.dump.sql` 进行比对，并先解决任何差异。
3. **停止旧进程并获取回滚备份。** 若启用了 GitLab，请在启动迁移 Job 前先将 `api` 与 `worker` 副本数缩容至零，并暂停自动同步或任何会自动拉起旧 Pod 的控制器。若使用默认命名空间与 release 名称：

   ```sh
   kubectl -n dopusk scale deploy/dopusk-api deploy/dopusk-worker --replicas=0
   kubectl -n dopusk get pods -l 'app.kubernetes.io/instance=dopusk,app.kubernetes.io/component in (api,worker)'
   ```

   等待所有旧 Pod（包括处于 `Terminating` 状态的 Pod）完全退出。对于其他部署，在备份期间停止所有写入。记录当前排队任务以及已观测到的 GitLab 成员权限级别。随后执行最终的迁移前 PostgreSQL 备份，并验证该备份可正常恢复。
4. **运行迁移 014 前置检查。** 在已静默的数据库上执行以下查询，结果必须返回零行；若返回结果，每行代表一个关联了多条未完结申请项的授权记录，必须在继续升级前处理完毕对应申请与队列任务：

   ```sql
   SELECT grant_id, count(*)
   FROM request_item
   WHERE grant_id IS NOT NULL AND status IN ('pending', 'approved')
   GROUP BY grant_id
   HAVING count(*) > 1;
   ```

5. **执行升级。** 运行 `helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version 2026.12.4 --namespace dopusk -f values.yaml`，或在确认旧 Deployment 已完全停止后手动同步 2026.12.4 的 Argo CD 版本。确认 `pre-upgrade` 阶段 `migrate` Job 完成后再启动新进程；若迁移失败，请保持旧 GitLab 进程处于停止状态，排查日志后再决定重试或恢复备份。
6. **在恢复变更前全面核验。** 检查 Deployment 发布状态、`api` 的 `GET /readyz` 与 `worker` 的 `GET /healthz`（均需返回 `200`），并测试现有用户登录。从可访问 PostgreSQL 的运维环境中，使用 2026.12.4 版本 CLI、`migrate` 配置及 `secrets.migrate` 对应的 Schema 拥有者凭据运行 `dopusk audit verify`，确认退出码为 `0`（详见[校验审计日志](./ADMIN.md#校验审计日志)）。将当前 `queued` 与 `failed` 任务数量同升级前记录进行比对，确认队列正常消化并回落至常规水平（详见[队列积压应急手册](../runbooks/connector-failure-queue-backlog.md#2-inspect-the-outbox-queue-and-unrevoked-expired-grants)）。在 `observe` 模式下测试 GitLab 与 Keycloak 连接并刷新快照，核查 GitLab 直接与继承级别、作用范围及受保护角色无误后，再恢复常规对账上限并重新开启自动同步与写入操作。

**无恢复回滚（Rollback without restore）：否。** 如需回滚，请先停止 `api` 与 `worker`，随后还原升级前的最终 PostgreSQL 备份，并在 `worker.replicas: 0` 与 `reconcileCeiling: observe` 配置下重新部署对应的 2026.12.3 chart 与镜像。重启 `worker`（保持 `observe`）前，请先检查队列任务、已到期授权以及备份之后对各接入系统已产生的变更。外部授权、SSH 证书及 VPN 对等节点需在数据库恢复之外单独核查。确认服务健康且漂移清零后，再恢复原有对账模式上限。完整步骤请参阅[数据库恢复手册](../runbooks/database-restore.md)。

### 日常维护

- **轮换密钥：** 在密钥管理系统中更新密钥值后，重启 `api` 与 `worker`（例如通过修改 `podAnnotations` 触发滚动更新）：运行中的 Pod 会继续沿用启动时的环境变量。若使用 `secrets.create`，修改 `stringData` 会在升级时自动触发重启。别忘了同步更新 `secretExpiresAt` 中的到期日期。
- **备份：** 必须保持每日数据库备份并完成恢复演练；详见[运维手册要求](../runbooks/index.md#requirements)。
- **从备份恢复：** 按照 [database-restore.md](../runbooks/database-restore.md) 执行恢复流程。

[//]: # (dopusk-en-source: 402e6f7c455bb3eec1ccc09080557f859bdaf6c212a88cc6f4b7e4965e92a54f)
