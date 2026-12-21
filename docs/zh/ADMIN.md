---
title: "管理 dopusk"
description: "角色与访问控制、初始设置、权限目录、导入、对账与漂移、连接器密钥轮换和数据库备份。"
---

面向 `dopusk` 管理员与运维人员的操作指南。关于 Kubernetes 初始安装、Helm chart values 以及连接器校验，请参阅 [INSTALL.md](./INSTALL.md)。

## 治理审批

在 **Settings → Governance** 中，可要求第二位活跃管理员批准对账模式变更，并选择成员导入的审批策略：关闭、仅在包含申请人账号时审批，或审批每次导入。两项控制默认关闭。启用前请添加第二位活跃管理员。访问项模式、面板系统上限的变更，以及受策略约束的导入，在批准前不会改变模式或创建授权。启用模式审批后，会自动改变模式的导入也需要审批。

设置中的待审批列表显示目标、模式变更或导入摘要，以及是否包含申请人的账号。另一位活跃管理员可以批准或拒绝；管理员也可以取消请求。批准时会重新检查原有模式或上限、目标绑定（资源的系统和外部引用，或面板系统的连接字段 `baseUrl`、`org`、`installationId`、`domain`、`customerId`、`tailnet`、`oauthClientId` 和范围）以及导入计划的结果；这些内容变化时请求保持待处理，申请人可取消并重新提交。目标的其他修改不会使请求过期。应用时还会检查转换是否仍然允许，例如管理方式改为由负责人管理时。审计日志记录申请人、决定、目标及模式变更。安装配置中的上限仍限制有效对账模式。

`own_account` 策略使用普通导入匹配规则，包括关联账号以及适用时按已验证邮箱或登录名匹配。要保护无法匹配到申请人的账号，请使用 `all`。以任何模式创建权限、删除后重新创建权限，以及停用面板系统均不需要治理审批。启用模式审批后，包含模式或上限及其他字段变更的混合请求会被拒绝。现有权限或面板系统的模式在单独的对话框中更改。待审批请求或成员导入包含该权限时不能删除它。

管理员可以在无需第二次批准的情况下关闭或放宽这些设置；变更立即生效并记录在审计日志中。已有的待处理请求保持开放，仍可批准、拒绝或取消。

## 角色与访问控制

`dopusk` 独立管理自身的授权体系，不依赖身份提供方（IdP）的群组或声明：

| 角色 | 权限范围 | 分配方式 |
|---|---|---|
| `admin` | 完整平台管理权限：用户与角色、管理员设置、权限目录管理、导入、入职配置、离职回收、权限对账、审计日志、目标系统以及高权限审批 | 引导配置、`Users and roles` 或应急 CLI |
| `user` | 自助服务：**My access**、**Catalog**、**Requests**、**People**（受可见性设置约束） | 首次登录时自动授予，或通过入职配置创建 |

**资源负责人（Resource owner）** 并非平台角色，而是配置在目标系统（**Settings** 或 `/systems/:code`）或单个权限项（**Catalog management**）上的目录属性。负责人会在导航栏看到 **Approvals** 入口，并在 **Catalog** 中看到只读的 **My resources** 标签页，可审批或回收自己负责的权限。

### 分配与移除角色

在 Web 面板中打开 **Users and roles**（`/admin/users`）：

- **Make admin** / **Remove role** —— 立即授予或移除 `admin` 角色（无有效期）。每次变更均会记录在审计日志中。
- **Block sign-in** / **Unblock sign-in** —— 封禁或恢复登录 `dopusk` 的权限，不改动外部目标系统中的已有权限。如需彻底停用某位人员并回收其全部权限，请在其人员详情页使用 **Offboard person**。
- **Sessions** —— 打开用户的活动会话面板，可通过 **End all** 一次性终止该用户的全部会话。

服务端内置以下安全保护，防止平台陷入无人管理的状态：

- 您无法修改自身角色或封禁自己。
- 无法移除最后一位管理员的 `admin` 角色或将其封禁。当系统中仅剩一位管理员时，`dopusk` 会在页面顶栏和 **Users and roles** 中显示警告横幅。

> [!IMPORTANT]
> 每当新增或移除 `dopusk` 管理员时，请同步更新 Keycloak 服务客户端的 `dopusk-users-deny-protected` 权限策略，以确保新管理员账号受到保护，并按您的 Realm 策略处置已卸任管理员。详见 [ADR-0002](../adr/0002-keycloak-service-client.md)。

### 首位管理员与应急 CLI

首位管理员通过 `bootstrapAdmin`（环境变量 `DOPUSK_BOOTSTRAP_ADMIN`）进行引导：

1. 当 PostgreSQL 中尚不存在任何 `admin` 用户时，与 `bootstrapAdmin` 匹配的已验证邮箱无论当前注册模式如何均可登录，并自动获授 `admin` 角色。
2. 若数据库中已存在该邮箱的用户记录，`dopusk migrate` 同样会为其授予 `admin` 角色。
3. 一旦系统中存在至少一位管理员，`bootstrapAdmin` 即不再起作用。请以第二位用户身份登录并在 **Users and roles** 中将其提升为管理员，以便审批高权限申请（平台禁止自批）。

若所有管理员均无法登录或某位管理员被误执行了离职回收，可在 `api` 容器或 Pod 中运行应急命令（每条命令均会写入一条审计事件）：

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> user
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]
```

- `set-role` 用于在 Web 面板不可用时（例如系统中已无管理员）授予或移除 `admin` 角色。
- `reactivate` 用于将被误离职人员恢复为 `active` 状态、解除 `dopusk` 登录封锁，并在同一事务中入队任务以重新启用 `dopusk` 在 Keycloak 与 GitLab 中禁用的外部账号（任务成功后清除禁用标记）。对于连接器不支持启用账号的目标系统，仅在 `dopusk` 内部清除禁用标记。在 GitLab 中被 LDAP 封锁或被管理员封禁的账号不会被解除封锁，对应任务会失败并报告原因。该命令**不会**恢复此前已回收的授权：请按需重新提交权限申请。
- `login-link` 用于在唯一配置的 OIDC 登录提供方不可用时，为处于在职且未被封禁状态的 `admin` 用户签发一个短期、一次性应急登录链接（系统不存储也不使用本地密码）：
  1. 运行 `dopusk admin login-link <email-or-login>`（可选 `--ttl` 参数，范围 `1` 至 `60` 分钟，默认 `10`；可选 `--origin` 以覆盖 `app.baseUrl`）。
  2. 在浏览器中打开打印出的 `/login#login-link=...` URL（令牌通过 URL 片段传输，从而避免进入 HTTP 服务器/代理日志及 `Referer` 请求头），然后点击 **Sign in**，通过 `POST /api/auth/login-link` 兑换为常规面板会话。
  3. 签发新链接会使同一管理员此前所有未使用的旧链接失效。链接签发（`admin.login_link_issued` + `cli.command`）以及兑换成功或失败（`admin.login_link_used` + `admin.sign_in` 或 `admin.login_link_failed`）均会记入审计日志，且绝不存储或记录明文令牌。

### 归档已结束的申请

管理员可以归档任何已结束的申请——所有项目均已进入终态的申请（包括已完成、已拒绝、已取消和失败的申请），以及已完成的离职回收申请（申请人与接收人也可在 **Requests** 中归档）。尚未完成的离职回收申请（`in_progress` 或 `failed`）会保留在工作列表中直至完成。当申请包含失败的项目或入职账号创建步骤时必须填写备注，其他情况下备注为选填；此操作记录 `request.archived`，但不发送通知。重新启动处理的重试会将申请移回工作列表。

## 初始设置

位于 `/admin/setup` 的初始设置向导（菜单项 **Initial setup**，仅限管理员可见）按顺序引导完成首次配置：登录规则、默认语言与使用统计选择、连接检查与首次快照、目录导入、第二位管理员与负责人配置，以及未完成事项总览。向导中的每项操作均调用常规页面相同的路由，因此确认弹窗、审计事件与通知行为完全一致。

- **自动弹出时机：** 在初始设置尚未完成时，管理员每次打开根路径 `/` 会被引导至该向导（每个浏览器会话最多一次）。提醒链接会直接打开 **My access**（`/access?extend=<id>`），包括从 `/?extend=<id>` 重定向的旧格式链接。点击 **Not now** 会写入相同的单会话标记并跳转至 **My access**。
- **菜单计数：** 在完成向导前，菜单项会显示系统连接、导入与人员三步中尚未完成的步骤数（`0`–`3`）。当所有已配置系统均通过连接检查且拥有快照时，系统步骤完成；当权限目录中存在至少一条有效权限项时，导入步骤完成；当至少有两位管理员且每项权限均已指定负责人时，人员步骤完成。
- **跳过步骤：** 无论当前步骤是否完成，点击 **Continue** 均可继续推进；但当登录步骤中的使用统计仍处于未选择状态时（既未选择 **Send anonymous usage reports** 也未选择 **Don’t send**，且未在配置或测试环境中锁定关闭），管理员必须先作出选择才能继续。跳过不会写入任何配置。各步骤通过 `?step=` 参数定位，可随时返回修改。
- **检查系统：** 在系统行点击 **Check** 会执行连接检查，成功后随即刷新快照。若任务在队列中等待超过一分钟仍无执行尝试，该行会提示没有 `worker` 接取任务：请检查 `worker` 是否正常运行且持有连接器密钥。
- **导入：** 每个系统行会显示快照中新增群组数量以及已存在于权限目录中的权限项数量。点击 **Import** 会打开常规导入向导，并在末尾提供返回初始设置向导的链接。导入的成员会成为可通过受邀方式登录的人员记录。
- **人员与负责人：** 列出当前管理员及已登录用户，并提供 **Make admin** 与 **Remove role** 操作（与 **Users and roles** 使用相同的确认弹窗）。在尚无其他人登录时，该步骤会展示当前规则下允许登录的人员及可分享的面板地址。系统负责人支持就地编辑并立即保存；移除最后一位负责人时会弹出确认。当配置了 Keycloak 系统且发生角色变更后，页面会提示更新 Keycloak 服务客户端的受保护账号列表（`keycloak:setup --protect-only`）；**Users and roles** 页面也会显示同一提示。
- **完成向导：** 在总览页点击 **Finish setup** 会记录完成人与完成时间（审计事件 `setup.completed`）。若仍有未完成步骤，系统会提示确认。此后向导不再对任何管理员自动弹出，但仍可从 **Settings** 或直接访问 `/admin/setup` 打开。

在本地体验环境中，`bun run stand:seed` 会在填充测试数据后自动标记初始设置完成，以便 E2E 场景与截图从 **My access** 开始；单独运行 `bun run stand:up` 则会保持向导处于未完成状态。

## 注册模式

决定哪些用户可以在首次登录时创建 `dopusk` 账号属于管理员设置：**Settings → Sign-in → Who can sign in for the first time**。该设置保存在 PostgreSQL 中，保存后从下一次登录尝试起立即生效（无需重启），且每次变更均记入审计日志。

| 模式 | 允许首次登录的人员 | 典型用途 |
|---|---|---|
| **Invite only**（`closed`，默认） | 仅限已通过入职配置、目录导入或人员导入提前在 `dopusk` 中创建的人员 | 严格控制能够进入面板的人员 |
| **Invited people and email domains**（`domain`） | 额外允许拥有 **Email domains** 中已验证邮箱的任意人员；`dopusk` 会为其创建无初始权限的在职员工记录 | 拥有统一企业邮箱域名的组织 |
| **Everyone the sign-in service lets in**（`open`） | 身份提供方放行的任何人，包括未验证邮箱（未验证时创建不含邮箱的人员记录，但 `auth_user.email` 仍会写入规范化后的传入邮箱地址） | 测试环境 |

**Email domains** 可填写 1 到 50 个域名（例如 `example.com`）。域名采用精确匹配：`example.com` 不涵盖 `sub.example.com`，子域名必须单独列出。不支持通配符、`@`、空格或末尾点号，保存时统一转为小写。切换至其他模式时该列表仍会保留，但仅 **Invited people and email domains** 模式依赖它：若列表为空则无法保存该模式。

注册模式仅作用于首次登录。收紧模式后，此前已登录过的用户仍可继续登录；如需阻止其登录，请对其执行离职回收或使用 **Block sign-in**。添加公共邮箱服务商的域名会让所有持有该服务商已验证邮箱的用户进入系统，因此保存前确认弹窗会明确提示该影响。

登录时，`dopusk` 会在匹配或关联账号前先按各提供方的 `emailTrust` 策略（默认为 `claim`，可选 `always` 或 `never`）评估邮箱可信度：

- `claim`：仅当提供方验证过该邮箱（`email_verified: true`）时才信任。
- `always`：即使缺少 `email_verified` 声明或为 `false`，也将该提供方的邮箱视为已验证（适用于省略该声明的可信企业目录）。
- `never`：从不信任该邮箱用于匹配已有人员、域名注册、账号关联或 `bootstrapAdmin`。

`dopusk` 按以下顺序匹配用户：`(provider, sub)` -> 当现有用户与新登录提供方对同一地址均拥有受信任的已验证邮箱时关联新提供方至现有 `auth_user`（写入第二条 `auth_account` 记录及 `auth_account.linked` 审计事件；已被封禁的用户和已禁用人员会被拒绝，对已关联的 `provider` ID 使用第二个 `sub` 会被以 `account_not_linked` 拒绝）-> 在提供方绑定的 `system` 中由 `dopusk` 创建或导入的 `external_account` -> 通过受信任邮箱匹配尚无登录用户的已有 `person` -> 按注册模式处理。已禁用人员（`person_disabled`）、被封禁用户（`sign_in_blocked`）、`closed` 模式下未受邀用户（`registration_closed`）、`domain` 模式下未验证/不受信任或未在列表中的域名（`domain_not_allowed`）、不受信任或未验证邮箱冲突（`account_not_linked`）以及令牌缺少提供方 `require` 声明值（`membership_required`）均会在登录时以各自独立的提示被拒绝。当系统尚无管理员时，`bootstrapAdmin` 指定的首位管理员在任何注册模式下均可登录，前提是提供方的 `emailTrust` 不为 `never` 且通过了 `hostedDomain` 与 `require` 校验。

提供方的 `require` 条件（OIDC 提供方为 `claim` 与 `anyOf`，GitHub 提供方为 `org` 与 `teams`）仅是一道登录门禁，而非权限授予机制：身份提供方的群组或声明永远不会在 `dopusk` 中授予 `admin` 或其他角色，也不能替代首次登录时的注册模式。`dopusk` 会在每次登录（首次和后续登录）时从已验签的 ID 令牌评估 `require`，因此即使存在已关联的 `auth_account`，将某人从所需群组中移除也会阻止其下一次通过该提供方登录；同一用户关联的其他提供方则适用各自独立的 `require` 条件。已打开的会话在 `auth.sessionLifetime`（默认 12 小时）到期前仍保持有效；如需立即跨所有提供方终止访问，请执行离职回收或点击 **Block sign-in**。

GitHub 提供方（`type: github`）仅按数字形式的 GitHub 用户 ID 匹配人员：其登录名与邮箱地址从不用于匹配、注册或关联，且 `emailTrust` 始终为 `never`。若提供方的 `system` 中没有该 ID 对应的受信任 `external_account`，则通过 GitHub 的首次登录需要使用注册模式 **Everyone the sign-in service lets in**。在 `open` 模式下使用 `emailTrust: never` 时，`person.email` 保持为 `null`，但来自 GitHub 的传入的主邮箱或备用邮箱仍会写入 `auth_user.email`（`email_verified: false`），这可能会因 `auth_user_email_key` 唯一约束而阻止拥有相同邮箱的同事首次通过 OIDC 登录（`account_not_linked`）。

### 在登录提供方之间迁移

如需在不删除 `auth_*` 数据行（从而保留管理员角色、界面语言、主题与活动会话）的前提下，将用户从一个 OIDC 提供方或 Keycloak Realm 迁移到另一个：

1. 在 `auth.providers[]` 中保留旧提供方及其原有 `id`，并在旁边添加拥有不同 `id` 且配置了 `emailTrust: claim`（配合 `email_verified: true`）或 `emailTrust: always` 的新提供方。
2. 在两个提供方同时生效的过渡期间，让用户通过新提供方登录。受信任的匹配邮箱会自动为每位现有 `auth_user` 关联一条新的 `auth_account` 记录，并在审计日志中记下 `auth_account.linked`。
3. 用户迁移完成后，从 `auth.providers[]` 中移除旧提供方。PostgreSQL 中保留的旧提供方 `auth_account` 记录不会影响登录（`api` 仅会在启动时针对未配置的提供方 ID 输出一条告警）。完整切换步骤与未在过渡窗口内登录人员的回退恢复方式见 [Realm 切换手册](../runbooks/realm-change.md)。

### 登录方式

**My sessions**（账号菜单）按关联时间由早到晚列出已关联到该人员登录账号的登录方式，并显示每种方式的关联日期。

- **Connect：** 该人员尚未持有的每个已配置提供方都会提供 **Connect**。浏览器会跳转到提供方，由本人在那里确认账号，之后 `dopusk` 返回面板。该关联绑定到发起它的会话：有效期十分钟、只能使用一次，并随该会话结束而失效。提供方账号的邮箱地址既不被信任，也不参与比对。添加 GitHub 账号或其他 `emailTrust: never` 的提供方只能通过这种方式；登录时按受信任邮箱关联的方式保持不变（见[注册模式](#注册模式)）。
- **拒绝情形：** 提供方的 `require` 条件会在关联时以及此后每次登录时检查（`membership_required`），OIDC 提供方的托管域（`hostedDomain`）同理（`domain_not_allowed`）。被封禁的用户（`sign_in_blocked`）与已禁用的人员（`person_disabled`）无法关联。已关联到其他用户的 GitHub 账号会以 `sign_in_method_in_use` 拒绝，且不会在用户之间转移任何内容。若本人已持有该提供方的登录方式，也会以同样方式拒绝：每个提供方只能有一种登录方式。
- **取消关联：** 本人在确认后取消关联登录方式。已配置提供方（`auth.providers[]`）的最后一种登录方式无法取消关联（`last_sign_in_method`）：没有可用方式，该人员将再也无法登录；即使当前被 `require` 或 `hostedDomain` 拒绝登录，已配置提供方的登录方式仍计为可用方式。当不再保留任何可用方式时，已移除提供方的登录方式也无法取消关联。并行发出的两次取消关联至少会保留一种可用方式。
- **管理员：** 人员的 **Sign-in** 标签页以及 **Users and roles** 中用户的会话面板会列出该人员的登录方式。管理员取消关联时适用同样的“最后一种可用方式”规则；只有本人可以关联新的登录方式。
- **审计：** `auth_account.linked` 与 `auth_account.unlinked` 记录用户、提供方及外部账号 ID；取消关联还会记录是本人还是管理员执行的。

从配置中移除某个提供方后，其登录方式仍会列出（不显示提供方类型），且只要仍保留至少一种已配置提供方的登录方式，就可以取消关联。

## 管理员设置

打开 **Settings**（`/admin/settings`）可管理存储在 PostgreSQL 中的运行时工作规则。修改在确认（“Was → Will be”）后立即生效并记入审计日志。并发编辑通过 `revision` 乐观锁保护：若另一位管理员先行保存，请刷新页面后重试。

| 分类 | 设置项 | 默认值 | 选项 / 说明 |
|---|---|---|---|
| **Visibility** | 他人权限可见性 | `All employees` | `All employees`、`Owners and admins` 或 `Admins only`（控制人员详情页的有效授权及目录中的持有人列表） |
| **Visibility** | 申请可见性 | `All employees` | `All employees` 或 `Request participants and admins`（控制申请进度、申请理由、审批决定与历史；用户始终可见自己的申请；设为 `Request participants and admins` 时，非管理员无法代他人提交申请，会返回 `request_for_others_closed`） |
| **Approval and justification** | 标准权限审批 | `1` 次审批（`Owner or admin`） | 审批主体：`Owner or admin`、`Owner only` 或 `Owner, then admin`（两步） |
| **Approval and justification** | 高权限审批 | `1` 次审批 | 管理员审批次数：`1` 或 `2 different people` |
| **Approval and justification** | 负责人申请自动审批 | `Off` | 当主要负责人（权限项专属负责人，或在权限项未设置专属负责人时的系统负责人）为他人提交标准权限新申请时，自动计为第一步批准 |
| **Approval and justification** | 必填申请理由 | `Always` | `Always` 或 `Privileged only` |
| **Durations by class** | 标准类别（Standard） | `No expiry` | 默认有效期（或 `No expiry`）、最长有效期、提醒天数（默认 `14, 7, 1`） |
| **Durations by class** | 高权限类别（Privileged） | `30` 天（最长 `90` 天） | 默认有效期、最长有效期、提醒天数（默认 `14, 7, 1`） |
| **Durations by class** | 延期窗口 | `14` 天 | `1` 到 `365` 天。权限到期前多久允许发起延期：仅在窗口内显示 **Extend** 且允许提交延期申请。从下一条申请起生效，无需重启 |
| **Requests and auto-cancel** | 允许代他人申请的范围 | `All employees` | `All employees`、`Owners and admins` 或 `Admins only`（当申请可见性为 `Request participants and admins` 时，非管理员代他人申请会统一被拒绝并返回 `request_for_others_closed`） |
| **Requests and auto-cancel** | 未决定申请自动撤回 | `14` 天 | 无人作出决定的待审批项在多少天后自动撤回（设为 `0` 禁用） |
| **Catalog** | 由团队负责人管理的权限 | `Off` | 允许管理员在目录项上选择 **Leads manage**。若希望所有权限均通过 `dopusk` 管理，请保持关闭 |
| **Service identities** | 允许创建服务身份（`serviceIdentitiesEnabled`） | `Off` | 有登录用户且处于启用状态的员工和访客可通过 `POST /api/me/service-identities` 创建服务身份 |
| **Agent access** | 允许使用智能体（`agentsEnabled`） | `Off` | 允许 MCP 智能体使用人员为自己签发的凭据代表其操作（见[智能体访问](#智能体访问)） |
| **Recertification** | 定期复核权限 | `Off` | 启用定期和手动复核（`recertificationEnabled`、`recertificationPeriodDays` 默认 90 天、`recertificationDueDays` 默认 14 天）；关闭后仅停止创建新的定期和手动复核活动，已打开的活动保持开放直至手动完成或取消 |
| **Sign-in** | 允许首次登录的人员 | `Invite only` | `Invite only`、`Invited people and email domains` 或 `Everyone the sign-in service lets in`（见[注册模式](#注册模式)） |
| **Sign-in** | 邮箱域名列表 | 无 | 最多 50 个域名；配合 `Invited people and email domains` 模式使用 |
| **People import** | 自动导入人员 | `Off` | 启用 `peopleImportAuto` 后，每次刷新登录系统（`auth.identitySystem`）的快照都会将新的员工和访客账号导入为启用状态的人员，初始没有邮箱和权限。疑似重复项、服务账号和历史账号留待人工复核 |
| **Language** | 默认界面语言 | `English` | `English`、`Russian`、`Simplified Chinese` 或 `Japanese`（见[默认语言](#默认语言)） |
| **Usage statistics** | 发送匿名使用统计 / 不发送 | `未选择`（`null`） | 对应配置键 `telemetry.enabled`。未选择时，`worker` 不会生成实例 ID 也不会发送任何内容，管理员页面会显示提醒横幅直至管理员作出选择。选择 **Send anonymous usage reports** 后，`worker` 每日发送[匿名使用统计](../TELEMETRY.md)；选择 **Don’t send** 不会生成实例 ID 也不会发送任何内容（之后关闭会删除已保存的实例 ID）。面板同时展示报告预览、首次发送日期与最近一次尝试状态。在非生产环境（`DOPUSK_ENV` 不为 `production`）或配置禁用（`DOPUSK_TELEMETRY=off` 或 `telemetry.enabled: false`）时锁定为关闭且不再询问。迁移 `042_telemetry_consent` 会重置已保存的选择，使已有部署重新询问管理员 |

当任一可见性设置收紧时，普通用户仍可看到指向自己人员卡片的链接，管理员可看到指向所有人员卡片的链接。对于当前步骤有审批权或已人工审批过某一步骤的人员，申请及审批列表行也会显示指向申请人与接收人卡片的链接。负责人自动审批下，姓名仍受常规链接可见性规则限制。所有已登录用户均可以直接打开人员卡片，而授权与历史记录标签页则遵循各自对应的可见性设置。

对于标准权限，当权限项配置了有效的专属负责人时，仅由这些合资格的权限项专属负责人构成主要负责人审批池——不包含系统负责人；当权限项未设置专属负责人时，则由合资格的系统负责人构成主要负责人审批池。在 `Owner or admin` 模式下，合资格的主要负责人与管理员均可审批；当所有主要权限项负责人均不可用或被排除时，审批回退至合资格的系统负责人及管理员。在 `Owner only` 与 `Owner, then admin` 模式下，若没有合资格的主要权限项负责人（不可用或被排除），该步骤会回退至合资格的系统负责人，若仍无合资格负责人则再回退至合资格的管理员。在 `Owner only` 模式下，第二步同样依次从权限项专属负责人回退至合资格的系统负责人，再回退至合资格的管理员。人工审批始终排除申请人、接收人以及此前步骤的审批人；两步审批必须由两位不同人员完成。高权限授权或升级申请由管理员审批。当某位负责人为同一资源的另一位负责人申请降级或回收权限（含高权限）时，需由合资格的第三位负责人或管理员批准。若找不到任何合资格审批人，该申请项会保持等待状态，直至管理员补齐覆盖配置。

启用负责人申请自动审批后，权限项负责人为其负责的标准权限代他人提交申请，或系统负责人为其负责系统内**未设置专属负责人**的标准权限代他人提交申请时，均会触发自动审批。该规则适用于已登录用户提交的新申请中的每一项，审计日志会记录 **Approved automatically: owner request**。单步审批项会直接进入授予队列，两步审批项则会等待另一位审批人。在撤回规则中，自动批准算作已完成第一次审批决定，因此申请人提交后即无法再撤回该申请项或整条申请。负责人为自己本人申请的权限以及高权限项仍按常规审批流程处理。

**系统负责人（System owners）** 在各系统的详情页（`/systems/:code`，可从 **Settings** 与 **Systems** 进入）配置，保存后立即生效并写入审计日志。系统负责人保留该系统内所有权限项与申请的只读与监督可见性，在权限项未设置专属负责人时担任主要审批人，并在所有权限项专属负责人均不可用或被排除时担任回退审批人。

**Settings** 页面底部的 **From configuration** 区块以只读方式展示部署配置文件中的参数（目标系统及其对账上限、全局对账限制以及通知渠道）。修改这些配置需要更新部署配置并重启相应进程。

> [!WARNING]
> 启用 `peopleImportAuto` 后，符合条件的新员工和访客账号在导入后即可登录，即使注册模式为 **Invite only**。如果 IdP 允许自助注册或通过外部身份提供方自动创建账号，创建符合条件账号的人也能登录面板。请保持自动导入关闭，或先在 IdP 中禁用这些注册方式。

## 智能体访问

智能体通过 `https://<panel>/mcp` 连接，使用的是人员为自己签发的凭据（[MCP.md](../MCP.md)，英文）。设置项 **Allow agents**（`agentsEnabled`）在每套部署中均为 `Off`，直到管理员在 **Settings → Agent access**（`/admin/settings`）的 **Allow agents** 行中将其开启，或按[管理员设置](#管理员设置)的说明通过 `PUT /api/admin/settings`（`{ "settings": { "agentsEnabled": true }, "revision": <current revision> }`）开启。

该项关闭时，`/mcp` 拒绝所有请求，签发凭据会被拒绝（`agents_disabled`），已存在的凭据也无法使用。查看和吊销凭据的功能仍然可用。重新开启后，只有仍能通过每次调用时其他各项检查（吊销、有效期、人员的启用状态和登录封禁，且权限范围以其当前角色为限）的凭据才会恢复有效，因此请在开启前先吊销不希望恢复的凭据。

管理员可通过 `GET /api/admin/agent-credentials` 查看每位人员的凭据，并通过 `DELETE /api/admin/agent-credentials/:id` 吊销其中任意一个。用户可在页眉账号菜单的 **Agent keys** 面板（`?panel=agent-credentials`）管理自己的密钥。每个密钥可以有 1 至 64 个字符的标签。目前不记录最近使用时间。审计日志记录每次签发（`agent_credential.issued`）和吊销（`agent_credential.revoked`），但从不记录令牌本身。封禁登录或禁用人员会永久吊销该人员的凭据。

## 服务身份

服务身份代表 CI 作业、机器人或脚本，由启用状态的员工或访客所有（参见英文 [ADR-0020](../adr/0020-service-identities.md)）。管理员可在 **Settings → Service identities**（`/admin/settings`）中启用 `serviceIdentitiesEnabled`，或通过 `PUT /api/admin/settings` 一并提交该设置和当前修订号。

功能关闭时，`POST /api/me/service-identities` 会在写入前返回 `403 service_identities_disabled`。仍可查看、停用服务身份以及由管理员更改所有者。在 **People**（`/people`）中按 **Service account** 类型筛选，可查看服务身份及其 **Owner** 列。人员卡片也会显示该人员拥有的服务身份。在服务身份卡片上，管理员可以更改所有者，给无所有者且无登录用户的记录指定所有者，或停用身份并撤销其有效授权。对应的接口为 `GET /api/admin/service-identities`、`PUT /api/admin/service-identities/:id/owner` 和 `POST /api/admin/service-identities/:id/retire`。创建、更改所有者和停用会在同一事务中记录 `service_identity.created`、`service_identity.owner_changed` 和 `service_identity.retired`。离职回收时，可逐个或批量将有效服务身份移交给符合条件的员工或访客。没有接任者的服务身份随原所有者一起停用。合并两名人员时，服务身份移交给保留的人员。禁止合并已有所有者的服务身份（`merge_service_identity`）。服务身份的权限通知发送给其所有者。

签发 GitLab 项目或群组访问令牌时，请在 GitLab 系统中配置 `connection.serviceCredentials`：`enabled: true`、`scopes`（每个令牌都会获得的确切权限范围，默认 `["read_api"]`）、`maxLevel`（`guest` 至 `owner`，默认 `developer`）和 `maxDays`（`1` 至 `365`，默认 `365`）。超出 `connection.scope` 的目标和高于 `maxLevel` 的级别在向 GitLab 发出请求前即被拒绝。令牌的到期时间取授权到期时间和 `maxDays` 两者规定的较早日期。`service_credential` 仅保存令牌元数据。每个服务身份在单个 GitLab 系统中最多持有一个有效的令牌机器人。需要第二个资源时，可授予父群组权限或另建服务身份。撤销或到期之后的新授权会创建新的令牌与机器人。当 `maxDays` 短于授权期限且令牌早于授权到期时，`listMembers` 会隐藏该机器人且对账会上报 `missing` 漂移；此外，`listMembers` 会隐藏任何用户名匹配 `^(?:project|group)_\d+_bot_[a-z0-9]+$` 且在该资源上没有有效令牌的成员，而不检查 `bot: true`。

## 权限复核

权限复核默认关闭。请在 **Settings → Recertification**（`/admin/settings`）中启用，设置复核周期（1 至 3650 天，默认 90 天）和复核期限（1 至 365 天，默认 14 天）。关闭后仅停止发起新的定期和手动复核活动，已处于开放状态的复核活动会保持开放，直至手动完成或取消。

- **定期复核。** 每日运行的 `recertification.check` 会在达到设定间隔时发起一次全量权限复核，前提是没有处于开放状态的全量复核。
- **手动发起。** 在 **Administration → Recertification**（`/admin/recertification`）中点击 **Create campaign**，填写标题，选择全部权限、单个系统或单个权限项。可设定未来的截止日期，默认取创建时间加上复核期限。范围内没有有效授权时，复核立即结束。
- **跟踪与取消。** 列表显示范围、状态、截止日期，以及确认、撤销、跳过和待处理的数量。**Cancel campaign** 将剩余待处理项标为跳过，并保留已作出的决定。
- **负责人决定。** 权限项负责人处理对应任务；如果权限项没有其他启用的负责人，由系统负责人处理。管理员可处理自己的权限以外的待处理任务。确认会保留授权；撤销会将其置为 `revoking`（原因 `manual`），排队执行移除操作，并记录 `recertification.item_decided` 和 `grant.revoked`。共同负责人为非管理员时，如需撤销另一位负责人的权限，请提交撤销申请。

## 默认语言

默认语言对应管理员设置 **Settings → Language → Default language**（未显式保存任何 `defaultLanguage` 值时默认为 `English`；已在 **Settings → Language** 中显式保存过语言的部署会保留其已保存设置）。该设置无需重启，自下次生效：

- **登录前：** 当浏览器请求 `ru`、`zh` 或 `ja`（带有任意地区或文字变体，如 `zh-CN`、`ja-JP`）时，Web 面板选用俄语、简体中文或日语；对于英语或任何其他不受支持的浏览器语言，回退至英语。
- **渠道通知：** 即时通讯或 Webhook 渠道通知统一使用全站配置的默认语言发送。
- **Web 面板界面语言：** 按用户保存在其个人资料（`locale`）中：首次登录时，`dopusk` 读取浏览器的 `Accept-Language` 请求头，若不支持则回退为全局默认语言。用户可随时在侧边栏底部的菜单中切换自己的语言（`PATCH /api/me`），菜单以各语言的本名列出 English、Русский、简体中文、日本語；修改全局默认语言不会改动已登录用户的语言偏好。
- **邮件通知：** 使用收件人个人资料中的语言；尚未登录过的用户则使用默认语言。
- 权限目录中的权限名称与描述是由管理员录入的单值文本，不会自动翻译。

## 权限目录管理

打开 **Catalog management**（即 **Catalog** 的 **Management** 标签页，`/catalog?tab=manage`），即可创建、编辑、停用、恢复或删除权限项（资源）。

### 权限项与有效期

创建（`/admin/catalog/new`）或编辑（`/admin/catalog/:id`）资源时可配置：

- **基本属性：** 目标系统、唯一 `code`、显示名称 `name`、`description` 以及 **Can be requested in the catalog**（`isRequestable`）。
- **审批与有效期：**
  - **审批类别（Approval class）：** `standard` 或 `privileged`。
  - **审批次数（Number of approvals）：** 沿用类别默认、`1` 或 `2` 位不同审批人。
  - **有效期（Duration）：** `Class default`（类别默认）、`Custom duration`（自定义默认天数与最大天数）或 **No expiry**（长期有效 / `perpetual`）。续期提醒与延期操作仅适用于设有到期时间的权限；权限到期后的行为取决于生效的对账模式。
- **负责人：** **System owners** 自动继承自所属系统，提供只读与监督可见性，并在未配置权限项专属负责人时担任主要审批人及在专属负责人不可用或被排除时担任回退审批人；也可为单个权限项额外增删 **Access-specific owners**，配置后将在主要负责人审批池中覆盖系统负责人，使该权限项仅由合资格的权限项专属负责人进行主要审批（任一负责人仍可查看与回收该权限项的授权）。
- **对账模式：** `Off`、`Observe` 或 `Enforce`（受限于所属系统的对账上限及全局对账限制）。

### 应用

应用（Application）在权限目录中将多个权限项归集到同一个名称下。它不参与审批，也没有负责人。打开 **Catalog** 的 **Applications** 标签页（`/catalog?tab=applications`）管理该目录：

- **Add application：** 唯一的 **Slug**（小写字母、数字与连字符）、**Name**、可选的内置 **Mark**（12 个内置标记 `0`–`11` 之一，或根据名称自动生成；不支持上传自定义 PNG 或 ICO 文件）以及 **Description**。权限项数量会打开按该应用筛选的管理标签页。
- **Edit application** 修改同样的字段；权限项保留其关联。
- **Delete application** 会要求确认，并指明有多少权限项将失去该应用。权限项本身会保留。

将权限项关联到应用：

- **单个权限项：** 在其权限卡片的属性中，点击 **Application** 旁的 **Change**（或 **Assign application**），或在管理标签页的行菜单中使用 **Assign application**。
- **多个权限项：** 在管理标签页中选中权限项，并在选择栏上点击 **Assign application**。任何当前有效的权限项都可选；**Open for requests** 适用于所选权限项中尚未开放申请的那些。

**Catalog** 与管理标签页的 **Application** 筛选器会显示某个应用下的权限项。导入本身不会关联应用；API 可按名称与路径把导入的群组匹配到某个应用（[API.md](../API.md#applications)）。

### 资源链接

资源属性中的 **Link** 字段控制资源卡片与 **Home** 磁贴上显示的访问地址：

- **Automatic：** 使用最近一次系统快照中的地址。表单会展示地址来源或说明缺失原因；若存在多个候选地址，选择其中一个会自动切换为 **Custom link** 并填入该地址。新建资源或修改目标对象后需先保存才能看到自动解析的地址。
- **Custom link：** 手动输入 HTTP 或 HTTPS 地址。表单仍会提示自动地址或缺失原因。所有可见该资源的人均能看到该链接，请勿在链接（含查询参数）中包含密码、令牌或其他密钥。
- **Hide link：** 在资源卡片上隐藏链接，并使该资源不出现在 **Home** 页面；有效授权仍在 **My access** 中展示。

### 群组、角色与目标对象

- **Keycloak：** 指定 **Group path**（例如 `/dev-team/backend`），并从最近一次系统快照中选择 **Realm roles** 与 **Client roles**（若快照缺失或过期可点击 **Refresh**）。在连接器内置或自定义的 `forbiddenRoles` 禁用列表中的角色会被禁用不可选。Keycloak 目录项始终面向群组；无法通过权限目录直接申请或授予独立的 Realm 或 Client 角色，只能通过群组授予。
  - 若目标群组在 Keycloak 中尚不存在，保存后会创建一条 `apply_entitlement` 任务（`Applying` -> `Applied`）以创建群组并分配所选角色。
  - 一旦资源拥有有效授权，其群组路径将被锁定，但仍可编辑角色。从拥有有效成员的群组中移除角色需要二次确认，并会提示受影响人数。
  - 如需提供自动应用链接，请在 Keycloak Realm 中打开 **Clients**，选择该群组所分配角色对应的客户端，并在 **Settings** 下设置其 **Home URL**（填写完整的 HTTP(S) URL 如 `https://tools.example.com/dashboard`，或搭配完整 **Root URL** 填写以 `/` 开头的路径）。`dopusk` 会在下一次刷新快照时采集变更。若群组本身未直接关联客户端角色，则沿用最近的上级群组；若群组及上级均无客户端角色，或最佳候选指向了多个不同地址，请手动配置链接。
- **GitLab：** 指定已存在的目标对象（`group:<path>` 或 `project:<path>`）与 **Access level**（`guest`、`reporter`、`developer`、`maintainer`、`owner`）。一个群组或项目对应一个目录项。可通过管理员 API 设置 `externalRef.maxLevel`，以允许申请人从最低支持级别到该上限之间自由选择；否则只能申请目录项设定的固定级别。
- **PostgreSQL：** 通过目录 API 使用 `externalRef: { "object": "app_ro" }` 注册系统 `connection.roles` 中已存在的只读分组角色。当首次为某人授予权限且账号尚不存在时，`worker` 会自动创建个人角色。如果 `connection.auth.provider` 为 `yandex_mdb`，在 IAM 方式下集群用户名来自[用户的 IAM 主体 ID](./INSTALL.md#用户的-yandex-iam-主体-id)，在 `method: password` 时则为 `dopusk_` 加上小写登录名（[密码登录](./INSTALL.md#yandex-managed-postgresql-密码登录)）；只有 IAM 方式下缺少可用的 IAM 主体 ID 时，创建个人角色或授予访问才会以 `yandex_mdb_iam_subject_missing` 失败。在属性路径中，有效值包含 1 至 63 个可见 ASCII 字符，不含 `:`，且在 Realm 中唯一。除非已核实每个同名的 PostgreSQL 登录角色确实归属于对应人员，否则请保持 `adoptExisting` 关闭。参见 [接入 PostgreSQL 目标库](./INSTALL.md#接入-postgresql-目标库)。

对于处于 `jit` 模式的 PostgreSQL 目标库，请设置固定的有效天数。首次授权会启用登录；当回收访问角色列表中的最后一条直接成员关系时，连接器会禁用登录并终止活动会话，而个人角色本身及其 `accountRoles` 认证角色成员关系会保留供下次授权复用。

### Yandex Managed PostgreSQL：将旧账号迁移到 IAM 主体 ID

在切换到 IAM 主体 ID 之前，dopusk 使用小写登录名创建 `yandex_mdb` 用户。这些用户无法使用 IAM 令牌登录。迁移前，属性没有有效值时，新授权和重新启用会返回 `yandex_mdb_iam_subject_missing`；有效 ID 与已保存的名称不同时，则返回 `yandex_mdb_iam_subject_conflict`；延长现有授权也会在提交时即拒绝。已有权限继续有效，撤销和禁用仍按已保存的名称执行。dopusk 不会自动迁移账号。对每名人员执行以下步骤：

1. 在人员卡片的 **Accounts** 标签页定位按登录名命名的集群账号。
2. 按[安装指南](./INSTALL.md#用户的-yandex-iam-主体-id)填写登录系统中的属性并刷新其快照。
3. 撤销此人在目标系统中的有效授权，以移除旧集群用户的群组角色。
4. 在 Yandex Cloud 管理界面删除旧用户，然后刷新系统快照。该账号会标记为 **Not in system**。在人员卡片中点击 **Unlink account**。若该账号属于你，请由另一位管理员解除关联。
5. 重新提交权限申请。`worker` 会用 ID 创建并关联集群用户。

第 3 步完成后再删除旧用户。第 5 步完成前，该人员无法登录数据库。

### Yandex Managed PostgreSQL：迁移到身份联合

通过受保护属性获取 ID 的部署以属性值命名集群用户。设置 `connection.auth.federationId` 后，新用户以其联合用户 ID 命名。原有账号须分别迁移。

1. 按[通过身份联合](./INSTALL.md#通过身份联合)配置联合、Keycloak SAML 客户端、角色与配置项，然后应用配置。
2. 若人员的 Keycloak 账号受保护，请先手动设置 NameID 属性，再按[旧账号迁移](#yandex-managed-postgresql将旧账号迁移到-iam-主体-id)的第 3 至 5 步撤销有效授权、删除并解除旧账号的关联，然后重新授权。`worker` 会写入 NameID、添加联合用户并按其 ID 创建集群用户。无需再填写原先的 IAM 主体 ID 属性。
3. 让人员使用 `yc init --federation-id=<federation-id>` 登录。

为联合系统群组绑定的 `managed-postgresql.clusters.connector` 涵盖新集群用户，可移除旧账号的绑定。只要还有 `yandex_mdb` 系统未配置 `federationId`，就应保留 `personAttributes.yandexIamSubjectId`。

迁移之前，属性路径创建的旧账号仍保留已有权限，撤销与禁用按已保存的名称执行。由于保存的 ID 来自属性且未对应联合用户，新授权和重新启用会返回 `yandex_mdb_iam_subject_conflict`。失败的操作不会在集群中创建第二个用户。

### Yandex Managed PostgreSQL：密码登录

设置了 `connection.auth.method: password` 的 `yandex_mdb` 系统会将每个集群用户创建为 `dopusk_<lowercased login>`，并管理由 dopusk 生成的密码；人员无需 Yandex Cloud 账号，也无需 IAM 绑定。请按 [Yandex Managed PostgreSQL 密码登录](./INSTALL.md#yandex-managed-postgresql-密码登录)配置该系统及其账号、角色和服务账号权限。

**密码重新签发（`connection.auth.reissue`）。** 该按系统设置仅在密码方式下生效。`repeatable`（默认）允许持有人在该系统存在有效授权期间随时订购新密码，但同一时间只能有一个未关闭的订单：通过同一授权或另一授权为该账号下的第二个订单会返回 `409 password_order_pending`。`once` 在每个访问周期交付一个密码：一次领取提交后，同一周期内的后续订单会返回 `409 password_reissue_off`，持有人只有在访问结束并再次被授予后才能获得新密码。在两种设置下，领取过期且未被领取的签发都不计入。下单要求已启用邮件投递（[邮件](./INSTALL.md#邮件通知)），且持有人有一个可用的邮箱地址；否则订单会以 `409 mail_not_configured` 或 `409 email_missing` 被拒绝。任务在写入密码前会检查同样的条件。写入成功后，保存密封的领取数据与入队发给持有人的通知（一条 `pending` 通知记录及其 `notify` 任务）会在一个事务中完成；若无法入队邮件通知，则不保存领取数据。通知任务稍后发送邮件，因此通知入队后若 SMTP 不可用，签发和领取仍可成功，而邮件尚未发出。连接详情会显示当前是否可以订购新密码（`canOrder`）。每次签发与领取分别写入 `database_password.issued` 或 `database_password.delivered` 审计事件，每次拒绝则会在 `api` 返回 `409` 之前提交的事务中写入 `database_password.refused`。密码只向持有人展示一次，邮件仅写明系统、用户名和签发时间，绝不包含密码。

**在登录方式之间迁移。** 在运行中的系统上更改 `connection.auth.method` 不会转换任何内容。已关联账号保留其保存的名称和方式，并留在快照中；具体出现哪个错误取决于切换方向和检查顺序。在从人员属性获取主体 ID 的 IAM 系统上，新授权首先检查人员的 IAM 主体 ID，可能在那里以 `yandex_mdb_iam_subject_missing` 或 `yandex_mdb_iam_subject_conflict` 失败；JIT 没有单独的启用操作，授予权限即启用登录，而在个人账号系统上启用其他方式的账号会以 `yandex_mdb_auth_method_mismatch` 失败。在密码方式一侧，授予其他方式的账号会以 `yandex_mdb_auth_method_mismatch` 失败；为已关联的 IAM 账号订购密码会返回 `409 yandex_mdb_user_conflict`，因为该账号没有记录的密码状态；而在当前已改为 IAM 方式的系统上订购会以 `yandex_mdb_auth_method_mismatch` 失败。回收与禁用仍按保存的名称执行。更改方式会关闭未关闭的订单：`worker` 启动时会关闭所在系统不再使用 `method: password` 的账号的未关闭订单。已保存的领取数据不能再被领取：领取端点返回 `404`；当 API 配置不再使用 `method: password` 时，该端点还会关闭仍处于打开状态的订单并删除其领取数据，清理任务也会删除已关闭订单的领取数据；已经完成的任务结果不会被改写。即使之后把方式改回密码，订单仍保持关闭。系统使用 IAM 方式时运行的排队任务会以 `yandex_mdb_auth_method_mismatch` 失败；如果先把方式改回密码，任务会发现订单已关闭并以 `grant_not_active` 失败。如需迁移人员，请在同一集群上添加一个使用另一方式的第二个系统，使其 `roles` 与第一个系统的 `roles` 和 `accountRoles` 分开（[角色规则](./INSTALL.md#yandex-managed-postgresql-密码登录)），在那里授予访问权限并回收旧访问权限。密码系统不能使用 `federationId`，IAM 系统不能设置 `reissue`。

**各对账模式下的访问结束。** 当密码账号的最后一个授权因回收、到期、离职回收或服务身份停用而结束时，`worker` 会在一次 `users.update` 中写入 `login: false` 以及一个无人接收的新随机密码，然后在 `secrets.urlEnv` 所到达的主机上使用 `pg_terminate_backend` 终止该用户的会话。只有当该写入无错误完成且会话终止成功时，访问才算已结束；若会话终止失败，授权会保持 `revoking` 状态，或离职回收步骤保持未完成，重试时只终止会话。已结束授权的订单和领取数据会在授权离开 `active` 时关闭。在实际生效的 `enforce` 模式下，到期会将授权移至 `revoking` 并执行此访问结束流程。在 `observe` 和 `off` 模式下（包括[已验证的恢复](../runbooks/database-restore.md)的全局 `observe` 上限），到期只在本地将授权移至 `revoked`，不会更改集群，因此登录和已交付的密码继续有效。恢复到 `enforce` 后的恢复流程有两条独立检查。对于在 `observe` 或 `off` 中延后的到期，到期会在密码状态中记录该权限项；当系统上限为 `enforce`，每个延后的权限项在系统中存在且未停用并处于实际生效的 `enforce`，此人在该系统上没有任何 `pending` 或 `revoking` 的授权，没有任何有效授权生效（已到达 `valid_from` 且 `expires_at` 未设置或晚于当前时间），并且访问结束写入尚未连同会话终止一起成功完成时，对账会入队一个密码结束恢复任务。对于已经开始的访问结束流程，一旦系统回到 `enforce` 且同样不存在 `pending`、`revoking` 或生效中的授权，已记录的 `end_requested` 角色会通过保存的 `end_role` 恢复。恢复不依赖成员关系：当成员关系仍在集群中时，对账会入队 `resolve_drift`，并独立入队恢复任务。两条路径都只有在确认写入（`login: false` 及无人接收的新密码）无错误完成，且 `secrets.urlEnv` 所到达主机上的会话终止成功时，才会结束访问。会话结束后连接池是否会拒绝已有客户端连接的新服务端会话，将在发布后于真实安装环境中验证。

**手动删除集群用户。** dopusk 从不删除集群用户：用户、其对象及其名称都会保留，因此数据库日志中每人始终对应一个名称。访问结束后，集群管理员可以在 Yandex Cloud 控制台中删除该用户。再次授予访问前，请先在人员卡片上解除账号关联：解除关联会清除已记录的实例，下一次授权会按密码命名规则创建并关联一个新用户。若账号仍处于关联状态而用户已被删除，新授权会以 `account_missing` 失败，密码写入和登录状态写入会以 `yandex_mdb_user_conflict` 失败；在仍记录着旧角色 OID 时，订单仍可能被接受（`202`），但其任务会以 `yandex_mdb_user_conflict` 失败。遇到这种情况，请解除账号关联并重新授予访问，以便 dopusk 创建并关联新用户。回收仍会从已保存的密码用户中移除访问群组，即使其记录的实例未得到确认；禁用会从实例未确认的密码用户中移除配置的 `roles` 群组，并在对受保护账号做任何更改之前拒绝该操作。

**所有权冲突（`yandex_mdb_user_conflict`）。** dopusk 只在其关联的实例上更改密码或开启、关闭登录：该集群用户应具有 dopusk 创建的形式，在关联时得到确认，并记录当时角色的 OID。仅有 `dopusk_` 名称并不能作为证明；在包含密码系统的集群中，该前缀保留给 dopusk。手动关联的账号，以及通过合并以外的任何路径解除关联后重新关联的账号，都没有记录角色 OID：订单会返回 `409 yandex_mdb_user_conflict`，密码和登录状态写入会以 `yandex_mdb_user_conflict` 失败且不更改用户。在 dopusk 创建之前就已存在的同名用户不会被关联。由 dopusk 关联、之后被其他人在 dopusk 之外替换的用户仍保留先前记录的角色 OID，因此订单仍可能被接受（`202`），任务会比较当前角色 OID，并在不写入集群的情况下以 `yandex_mdb_user_conflict` 失败；新授权也会以 `yandex_mdb_user_conflict` 失败。因此，立即返回的 `409 yandex_mdb_user_conflict` 表示没有记录的密码状态或角色 OID，而已记录的 OID 由任务与当前角色进行比较。集群管理员会在解除账号关联并重新授权之前，通过检查和删除该用户来解决冲突。已接受的残余风险是有限的：在一次已确认的创建尝试和形式检查之后，符合 dopusk 创建形式的 `dopusk_` 用户，以及在角色 OID 检查与写入之间被替换的用户，会被视为 dopusk 自己的用户，因为 `users.update` 按名称寻址用户而不接收 OID；请勿手动创建或替换 `dopusk_` 用户。合并启用中的人员会连同其记录的实例和密码状态一起迁移账号；合并已禁用的源人员会删除源人员遗留的任何密码领取数据，而在源人员的密码任务排队期间，合并会以 `409 merge_blocked` 被拒绝，并记录 `merge_in_progress` 阻塞项。

**其他主机上的会话（#629）。** 访问结束会写入 `login: false`，并在 `secrets.urlEnv` 所到达的那一台主机上使用 `pg_terminate_backend` 终止会话。集群其他主机上的会话（例如客户端直接连接的副本）不会被终止，并会持续到其客户端断开连接。`login: false` 是否会在其他主机上以及通过 Odyssey 拒绝新连接，以及 Odyssey 客户端连接在其服务端会话结束后是否会获得新的服务端会话，将在发布后于真实安装环境中检查（[ADR-0022 实机检查](../adr/0022-yandex-mdb-password-credentials.md#verification-on-a-live-installation)）。IAM 用户也有同样的限制；为两种方式在所有主机上终止会话的工作记录在 [#629](https://github.com/nottoad/dopusk/issues/629)。

在控制台、CLI 或其他 API 客户端中于 dopusk 之外更改的密码不会被察觉：用户资源既不携带密码，也不携带其更改时间，且 dopusk 不读取集群的操作历史。[ADR-0022](../adr/0022-yandex-mdb-password-credentials.md)

### SSH 权限项

每个 `ssh-ca` 系统代表一个信任域。在 **Catalog management** 中为希望成员申请的每个主机组与本地账号组合创建权限项：选择对应的 SSH 系统，并将目标对象设为精确的 principal（例如 `web-prod.deploy`），同时在主机上 `deploy` 账号的 `AuthorizedPrincipalsFile` 中配置相同的 principal。本地账号、主机组与 `sudo` 规则通过基础设施配置工具管理。详见 [SSH CA 安装指南](./INSTALL.md#接入-ssh-证书颁发机构)。

按常规权限项配置负责人、审批流程与有效期。对于特权本地账号，请使用 `privileged` 审批类别。`forbiddenLogins` 默认为 `[root]`。手动回收或离职回收会立即停止签发新证书；已签发的证书在其有效期内仍可继续使用。

如需审计某次 SSH 登录，请从主机认证日志中提取证书序号（serial），并通过 [SSH 证书历史 API](../API.md#ssh-certificates) 按 `serial`、系统编码或人员 ID 查询。记录中包含 CA 与用户密钥指纹、principals 与有效期窗口，并可将序号关联至签发时对应授权的 `ssh_certificate.issued` 审计事件。

### 权限项之间的包含关系

GitLab 群组授权会自动以继承级别覆盖子群组与项目；对于配置了命名模式（name-based hierarchy）的系统，同一名称组内的高权限角色会覆盖低权限角色。已停用权限项上的有效授权依然可以提供覆盖关系。

在支持该功能的系统详情页，打开 **Name-based hierarchy → Edit**，最多可添加三条命名模式（可选内置模式或自定义如 `{app}-{env}-{role}`），系统会应用第一条命中的模式。点击 **Preview changes** 可查看识别出的名称组、被跳过的条目及原因、新增和移除的包含链路，以及因此获得覆盖关系的持有人数量；预览当前草稿后即可点击 **Save**。如需关闭名称匹配，删除所有模式、预览变更并保存即可。命名模式绑定于部署配置中的系统编码。

打开 **Settings → Role levels → Edit** 可维护共享角色层级字典：每行一个级别，从最低级别开始，同一行内用逗号分隔等效角色名。点击 **Check impact** 可在保存前预览每个受影响系统的链路变化。两个编辑器在修改内容或重新加载新修订版本后均需重新执行预览才能保存。

[管理员权限项 API](../API.md#catalog) 会列出每个权限项所包含的其他项、被哪些项包含以及管理员手动移除的推导链路。对于未内置权限级别阶梯的同系统权限项，管理员可手动替换基于名称的链路或添加手动链路；GitLab 的继承链路为只读。系统允许申请已被其他授权覆盖的权限项；若存在在所申请全部期限内均满足所需级别的可见覆盖授权，则提交单独申请必须填写申请理由（GitLab 申请还需至少达到继承级别）。他人覆盖提示的可见性取决于对覆盖方权限项持有人列表的查看权限设置。已保存的基于命名模式的链路与手动链路仅影响目录/卡片的覆盖提示以及申请理由要求，不会改变对账逻辑（目标系统中未由授权覆盖的成员关系仍会上报 `extra` 漂移）。

### 生命周期：应用、停用、恢复与删除

- 若 Keycloak 资源应用失败（`Not applied`），请查看资源页面显示的失败原因，修复后点击 **Retry**。
- **Retire（停用）：** 设置 `retired_at`。该权限项会从员工权限目录中下线，所有针对它的待审批申请项与待审批延期申请均会以固定原因 `access retired` 自动撤回（并通知申请人）。已批准的申请项仍会完成授予，已生效的授权则继续有效直至到期或被回收。
- **Restore（恢复）：** 清除 `retired_at` 使其重新开放申请（已被自动撤回的历史条目不会恢复）。
- **Delete（删除）：** 仅当权限项没有任何授权记录、申请记录、漂移项且无运行中的应用任务时，才允许永久删除。

### 权限包

权限包将多个目录权限组合起来，可一并申请和延期。管理员在 **Catalog → Access packages**（`/catalog?tab=bundles`）中配置。

- 每个包至少包含一个有效目录权限项，也可包含未开放直接申请的权限。对于具有权限层级的权限项，请选择该包授予的级别。同一层级内的不兼容级别会返回 `bundle_level_conflict`。
- 整包使用同一个有效期，最长有效期取各项的最严格限制。
- 一份权限包申请包含每个权限对应的申请项，各项沿用各自的审批规则。审批人一次批准或驳回自己负责的所有申请项。所有项通过后统一发放。任何一项被驳回将取消其余申请项。
- 一个有效授权可以来自直接申请、导入或多个有效权限包，采用所有来源中的最高级别和最长有效期。管理员在人员卡片上填写理由撤销权限包、用户主动放弃或整包到期时，其他来源仍授予的权限将保留。
- 若部分权限发放失败，权限包将显示为已部分发放或发放失败。管理员可在人员卡片（`/people/:id`）查看各项状态，并在修复原因后重试失败项。
- 修改包的组成只影响新申请。停用后，目录隐藏该包，未结束的申请被取消，已授权的包保持有效。只有没有申请或授权记录时才可删除（`bundle_has_history`）。导入仍按单项授权。离职回收撤销所有授权。

## 按登录名关联外部账号

1. 打开 **People**，选择目标人员，进入 **Accounts** → **Link account**。
2. 选择目标系统并输入完整的外部登录名，点击 **Find account** 核对登录名与外部 ID。若未找到该账号，请刷新该系统快照。
3. 点击 **Link account**，随后重新执行相关权限项的成员导入。对账报告会立即将该账号归属到已关联人员。

该操作仅在查看他人人员卡片时对管理员可用。若该登录名已关联给其他人员，必须先解除原关联。每位人员在每个系统中只能关联一个账号。如需修正手动关联或清理非身份系统中已标记为 **Not in system**（在最新快照中已消失）的陈旧账号关联，请在 **Accounts** 中点击其旁的 **Unlink account**。现有授权记录仍保留在当前持有人名下，后续请通过常规授权操作管理目标权限——解除已删除账号的关联后，下一次授权同步或点击 **Grant again** 会在支持创建账号的连接器上重建账号，或者在下一次快照时按常规匹配规则关联重建后的账号。若外部账号拥有匹配的邮箱或身份标识，后续快照也可能自动完成关联。当前配置为登录系统的系统（`auth.identitySystem`）不支持手动关联与解绑。在切换 `auth.identitySystem` 之前，请先清除新系统中的所有手动关联，因为该系统的账号将直接作为登录身份使用。关联与解绑操作均会将执行管理员写入审计日志。

## 合并两名人员

当同一位员工或外部访客在 `dopusk` 中存在两条人员记录时（例如一条来自导入、另一条来自首次登录），打开希望保留的人员记录（`/people/:id`）并点击 **Merge**。按姓名或登录名搜索待合并的另一条人员记录（至少输入 2 个字符），查看合并预览：`dopusk` 会列出将被迁移的账号、权限项、申请、审批与负责人身份数量，以及所有阻塞合并的规则和对应对象链接。待所有阻塞条件清除后点击 **Merge people**：所有记录将在单个事务中迁移至保留人员名下，不产生队列任务也不调用目标系统，并写入一条 `person.merged` 审计事件。被合并的原记录在 `dopusk` 中保持禁用状态，且无法重新激活。

- 已拥有登录账号的活跃人员不能作为被合并方：请保留该人员，将另一条记录合并进来。如果两条重复记录在同一系统（例如登录系统）中都持有账号，请先对重复副本执行离职回收，再将该已禁用副本合并至保留人员名下：其已禁用的外部账号和登录用户会留在已合并的禁用记录上（因此无法登录，也不会在保留人员名下重新生效，预览中迁移账号数显示为 `0`），而其已关闭的授权、申请、审批与历史记录会迁移至保留人员。若已禁用来源仍持有未关闭的授权、生效中的权限包、资源或系统负责人身份，或名下仍有活跃的服务身份，则在清理前仍会被阻塞。
- 以下卡片会隐藏 **Merge** 按钮：管理员本人卡片、已禁用人员、正在执行离职回收的人员，以及已被合并至其他人员的记录。
- 在 **People**（`/people`）页面，当未合并且非服务账号的人员记录之间存在相同的标准化邮箱（跨人员资料及已关联系统账号比对）或相同的标准化全名时，管理员还会看到 **Possible duplicates** 提示面板。每组候选均会说明匹配原因，并提供一键打开预填充合并界面的 **Merge** 链接。完成重复副本（包括离职回收后的禁用副本）的合并后，该组候选会从 **Possible duplicates** 中消失。

- 已有所有者的服务身份无法合并（`merge_service_identity`）。合并两名人员时，合并源所拥有的服务身份会移交给保留的人员，并记录 `service_identity.owner_changed`（`source: "merge"`）。

## 通过导入初始化目录与授权

使用 **Import groups and memberships**（**Catalog** → **Management** → **Import groups**，或 `/admin/import`），可在不修改任何外部目标系统的前提下从现有系统初始化权限目录：

1. **第 1 步 —— 群组：** 选择目标系统并按需刷新快照。查看标记为 `New`、`Already in catalog` 或 `Excluded`（携带 `forbidden_role` 的群组会自动跳过）的群组，勾选所需群组并点击 **Import**，创建初始目录草稿（`isRequestable: false`、`reconcileMode: observe`）。
2. **第 2 步 —— 成员：** 预览将为每个导入资源生成的授权记录。当权限项由团队负责人管理或目录有效期设为长期有效时，导入的授权不设到期时间；其他授权则使用默认有效期。重点检查 **Unlinked accounts**，并对源系统中已禁用、缺少必需邮箱或持有超出允许范围 GitLab 级别的账号进行复核，同时处理[成员导入期间的潜在重复项](#成员导入期间的潜在重复项)。点击 **Import members** 生成来源为 `imported` 的有效授权。
3. **第 3 步 —— 汇总：** 查看统计计数（`Drafts created`、`Groups skipped`、`Disappeared from snapshot`、`Grants created`、`Grants skipped`、`Unlinked accounts`），并可按需下载 CSV 报告。

对于 GitLab，导入前必须至少配置 `connection.scope.groups`、`connection.scope.projects` 或 `connection.scope.groupTrees` 之一。群组树会自动包含根群组及其所有子群组（包括后续快照刷新中新发现的子群组）；设置 `connection.scope.treeProjects: true` 可一并纳入树内项目，也可在 `connection.scope.projects` 中单独列出项目。

预览列表会在最近可见的上级群组下方展示子群组与项目。**Direct** 列统计直接成员数，其余列说明符合条件的直接成员关系：**Covered by parent** 表示上级已授予相同或更高级别，**Above parent** 表示成员在此处拥有更高级别，**Only here** 表示成员在上级没有匹配权限。标记为 **Recommended** 的新对象会默认勾选，您可在导入前手动调整。

当勾选某个顶级群组同时连带选中其下推荐的子群组时，预览会在该群组旁显示连带选中的子群组数量并提供 **Top level only** 按钮，点击可清除自动连带勾选的子群组，同时保留您手动勾选的子群组。

预览会以超出上级权限的最常见有效级别作为目录建议默认级别；对于未给出建议级别的对象，请在导入前手动指定。若配置了 `connection.scope.usernamePrefix`，则推荐级别、覆盖统计与导入均仅统计符合该前缀的成员登录名。不支持 GitLab 的 Planner 与 Security Manager 角色。

成员导入会自动跳过 GitLab 标记为机器人（bot）或内部用户的账号，以及列在 `connection.import.excludeAccounts` 中的账号（按登录名或外部 ID 匹配），这些账号计入 **Grants skipped**；权限对账同样会跳过它们的成员关系。

当 GitLab 成员的现有级别在目录项允许范围内时，导入会按实际级别记录在授权上；超出范围的成员会在对账时显示为多余权限。

对账中点击 **Accept**（纳管）会在目录项允许的范围内按实际级别记录多余的 GitLab 权限；若级别超出允许范围，`dopusk` 会返回 `level_not_allowed`。

VPN 快照不包含账号对象，也没有邮箱，因此导入会把每个成员与登录名和成员登录名相同的人员匹配。比较时完全精确，包括大小写，因为人员在网关上的账号就是其登录名。导入会在授权及其设备所在的同一事务中，把账号关联到该人员。若成员的登录名不属于任何人、仅大小写不同、属于已禁用的人员，或该人员在同一 VPN 系统中已有另一个账号，则该成员会作为 **No linked person** 列在 **Unlinked accounts** 下。人员的登录名无法修改。对于 `dopusk` 中尚不存在的人员，请导入其所在登录系统群组的成员来添加，或在[注册模式](#注册模式)允许时由其首次登录面板来添加；已禁用的人员请重新启用。再次导入前，请确认人员登录名与 VPN 成员的登录名完全一致。没有账号的证书（`unmanaged`）仍作为 **No email** 列在 **Unlinked accounts** 下。

对于 `personal` 模式的 PostgreSQL 目标库，导入依据当前 `connection.roles` 列表及最新快照中的直接成员关系执行，会跳过 `NOLOGIN` 角色、受保护账号及连接器自身账号。已关联人员的 PostgreSQL 账号即使没有邮箱也可导入；未关联人员的账号则会因缺少邮箱而出现在 **Unlinked accounts** 中（即使账号与人员同名，导入仍要求先存在关联关系）。

对账中的 **Link to person** 操作要求邮箱一致。如需通过常规授权流程建立 PostgreSQL 账号关联，请先核实已有数据库角色确实归属于目标人员、为该目标库开启 `adoptExisting`，并为该人员提交并批准一条权限申请：`worker` 会在账号配置阶段自动关联该已有角色，之后刷新快照并导入其余成员关系即可。导入仅在 `dopusk` 中补录授权记录；对于非 `dopusk` 授予的已有成员关系，其原始授权方（grantor）保持不变，回收该授权时必须由原授权方在数据库中移除对应成员关系。对于 `yandex_mdb`，用户必须使用 IAM 主体 ID 命名，且已经使用 IAM 认证的集群用户才能被关联。若同名用户未使用 IAM 认证，则返回 `yandex_mdb_iam_subject_conflict`。

导入完成后，请在 **Catalog management** 中打开这些草稿权限项，指定负责人与有效期，启用 **Can be requested in the catalog**，并在启用 `enforce` 前先在 `observe` 模式下观察对账结果。

如需批量开放大量导入的权限项，可在 **Catalog management** 中使用 **Not open for requests** 筛选器，勾选多行（或表头全选框）并点击 **Open for requests (N)**。确认弹窗会提示其中尚无负责人的项数（无负责人项目的申请将由管理员审批）。每个条目独立更新：若其中某条在此期间被他人修改导致修订版本过期，该行会被保留选中并单独报错，其余条目仍会正常开放。初始设置向导的汇总页也直接链接到同一筛选视图。

### 成员导入期间的潜在重复项

成员导入会先按账号关联、再按邮箱查找成员对应的人员。当两者均未命中、且新建人员所需的登录名已被他人占用时，导入不会创建人员或授权，而是将该账号作为 **Possible duplicate** 列在 **Unlinked accounts** 下，并附带指向占用该登录名人员的链接。

第 2 步会针对所选权限项列出 **People to create** 与 **Held back as possible duplicates**。请针对每个被暂缓的账号确认其与页面所指人员的关系：

- **同一人：** 打开该人员卡片，[按登录名关联外部账号](#按登录名关联外部账号)，随后重新运行成员导入，授权就会记入该人员名下。
- **同一人，且账号位于登录系统**（`auth.identitySystem`）：登录系统不支持手动关联。请在身份提供方中确认其邮箱地址、刷新快照后再重新导入——仅当外部账号邮箱与 `dopusk` 中人员邮箱完全一致时，快照才会自动关联。
- **不同人员**（或同一人在已有账号的系统中拥有第二个账号）：勾选 **Create separate people for possible duplicates** 后导入，系统会为每个账号创建独立人员并分配带编号后缀的登录名（如 `name-2`）。

该复选框会作用于所选权限项下的所有被暂缓账号，因此请先将属于已有人员的账号关联完毕再勾选。

## Tailscale 与 Headscale

1. 将目标系统添加至 `dopusk` 并提供 `worker` 凭据。对于 Tailscale，创建一个专用 OAuth 客户端，授予 `policy_file`（用于更新策略）与 `users`（用于停用用户），并一并勾选 [Tailscale 权限范围文档](https://tailscale.com/docs/reference/trust-credentials)中列出的 `policy_file` 前置权限 `devices:core:read` 与 `devices:posture_attributes`。对于 Headscale，请使用 0.29.5 或更高版本，设置 `policy.mode: database`，并使用 `headscale apikeys create --expiration 90d` 创建带有过期时间的专用 API 密钥（该密钥拥有服务端全局管理权限）。配置示例参见 [INSTALL.md](./INSTALL.md#接入-tailscale-与-headscale)。
2. 在 HuJSON 策略文件中声明每个受管群组（例如 `"groups": {"group:staff": []}`），并在管理员维护的 `grants` 或 `acls` 中引用 `group:staff`。配置 `connection.scope.groups: [staff]`，在权限目录中使用 `externalRef: { object: "group:staff", level: "member" }`。连接器仅会修改所列群组的成员关系。请使用 `protectedAccounts` 保护服务账号或应急账号免遭离职回收。
3. 保留用于验证预期连通性与拒绝非预期访问的策略测试。若控制面拒绝某次策略更新，请检查失败任务日志与策略测试，修正策略或申请的权限后重试；被拒绝的更新会保留原有策略不变。
4. 在 **Systems** 中点击 **Test connection**、检查告警并刷新快照。在 **Import** 中核对群组及其直接成员，并在导入成员前检查 **Unlinked accounts**。可通过 `connection.import.excludeAccounts` 跳过指定地址的导入与对账。Tailscale 使用标准化登录邮箱地址，Headscale 同时支持本地用户的 `<name>@` 形式。自动推导账号需要人员档案中存在邮箱。

### 由 GitOps 或 Terraform 管理的策略

若希望由 GitOps 或 Terraform 维护策略文件，请将系统上限保持在 `observe`，仅使用连接器进行快照拉取、导入和漂移审查；同时保持目录项不可申请，在策略仓库中变更成员关系。该上限约束对账与到期自动回收，而显式授予、回收和账号离职回收仍走各自独立路径。

若仅需在 Tailscale 中进行只读观察，可仅为 OAuth 客户端授予 `policy_file:read`、`users:read`、`devices:core:read` 与 `devices:posture_attributes:read`。此时 **Test connection** 会报告缺少写权限，但读取功能仍正常可用。当 Tailscale 将策略标记为外部托管时，连接器会拒绝写入策略；Headscale 的 file 模式同样禁止写入策略（但其 API 密钥仍保有包括使节点与预授权密钥过期的全部服务端权限）。

### 通过身份提供方管理成员关系

当应由身份提供方掌控成员关系时，可将现有的身份提供方群组直接作为 `dopusk` 权限目录项。对于 Tailscale，启用 [Google Workspace 群组同步](https://tailscale.com/docs/integrations/google-sync)或 [Microsoft Entra ID SCIM](https://tailscale.com/docs/integrations/identity/entra/entra-id-scim)，并在 tailnet 策略中引用同步后的群组，成员变更将在同步完成后生效。对于 Headscale，在 OIDC 的 `groups` 声明中暴露该群组并加入 [`oidc.allowed_groups`](https://headscale.net/stable/ref/oidc/#authorize-users-with-filters)（Headscale 会在登录时校验该过滤条件）；如需紧急撤销访问权限，请在 Headscale 中手动使现有节点与预授权密钥过期。

## 入职配置与离职回收

### 入职配置

打开 **Onboarding**（`/onboarding`）可在同一表单中创建新人员（`Employee` 或 `Guest`）并申请其首批权限：

- 填写 `login`、`fullName`、`email`、人员类型、申请理由，并选择一个或多个权限项及其有效期。表单会实时校验 `login` 与 `email` 在 `dopusk` 及最新系统快照中的唯一性。
- 提交后会创建一条入职申请。**仅当第一个权限项通过全部所需审批后**（例如需要两次审批时为 2/2），系统才会创建外部账号（`ensure_account`）并触发 IdP 的设置密码邮件；其余权限项随各自审批通过陆续授予；若所有权限项均被驳回，则不会创建任何账号。
- 若账号创建失败（`Account not created: ...`）或用户遗漏了入职邮件，可在入职申请或人员详情页点击 **Retry** 或 **Send email again**。

### 离职回收

打开目标人员详情页（`/people/:id`）并点击 **Offboard person**：

1. 检查受影响的账号、有效权限、所负责的系统和权限项，以及拥有的有效服务身份。可逐个或批量选择接任者。未指定接任者的服务身份会随所有者一起停用。填写必填理由，并输入该人员的 `login` 确认。不能回收自己的权限或最后一位管理员的权限。
2. 在单个事务中，`dopusk` 会将该人员标记为已离职、封禁登录、删除所有活动会话、撤回所有待审批申请项、将所有有效授权置为 `revoking`，并入队高优先级的 `disable_account` 与权限回收任务。
3. 在 `/people/:id?tab=offboarding` 或离职回收申请卡片（`/requests/:id`）查看账号、群组成员关系、直接角色和授权的回收步骤。步骤失败时，卡片显示原因，例如 VPN 端点只读，或 `observe` 上限阻止自动重试。活动记录显示每次完成、失败和重试。目标系统恢复写入后，在申请卡片（`POST /api/requests/:id/offboarding/retry`）或人员卡片上点击 **Retry**，只会重新排队失败的步骤。
4. 若误操作执行了离职回收，请参阅[首位管理员与应急 CLI](#首位管理员与应急-cli)。

#### 审批与预约日期

默认情况下离职回收立即开始。以下两个选项可以改变这一行为：

- **第二位管理员批准。** 在 **Settings → Offboarding** 中启用 **Require a second admin to approve offboarding**（`offboardingRequiresApproval`）。此后弹窗提交的是审批请求而非立即回收：该人员保持在职并保留全部权限，其卡片上显示带 **Approve** 与 **Reject** 按钮的横幅。发起请求的管理员无法批准或驳回，改期的管理员也无法批准。如果发起和改期由两名不同管理员操作，必须由第三名管理员批准，或者取消后重新发起。批准时会核对页面上显示的计划、日期和移交内容。若发生变更，请再次查看计划。除离职人员本人外，管理员都可点击 **Cancel offboarding**。
- **预约日期。** 在弹窗中选择 **Schedule date and time**，按您本地时区选定时间点。在此之前该人员保持在职；到点后 `dopusk` 按上述步骤 1–3 执行离职回收。启用审批时，预约日期在审批通过后才生效；若届时该日期已过，则立即执行。

对已预约或暂缓的计划，点击横幅上的 **Reschedule** 可改期并按需替换移交内容。要求审批时，计划重新等待批准，即使新日期已过。关闭审批时，已过的日期会触发立即回收。**Cancel offboarding** 可取消待审批或已预约的计划，人员仍保持启用。

预约执行前，dopusk 会再次检查最后一位管理员规则以及选定的接任者。接任者被禁用、已合并，或原移交内容已失效或无法读取时，会暂缓计划。请查看横幅中的原因并在处理后改期。若原移交内容已失效，请为该人员拥有的所有资源选择一名新负责人。计划尚未关闭时隐藏 **Offboard person** 和 **Merge**。各步骤均写入审计日志（`person.offboarding.requested`、`approved`、`rejected`、`scheduled`、`cancelled`、`blocked`）。

离职回收属于显式操作，不受对账模式上限（`systems[].reconcileCeiling` 或 `DOPUSK_RECONCILE_CEILING`）限制。`dopusk` 从不删除外部账号：Keycloak 会禁用账号并终止其会话，GitLab 会封禁用户，从而完整保留历史与审计记录。禁用账号后，`dopusk` 会从最新快照中移除该账号在系统配置作用域内的全部成员关系（包括并非通过 `dopusk` 授予的成员关系）。在 Keycloak 中，接着还会移除该账号的所有直接分配角色（包括 Realm 角色和 Client 角色），仅保留 Realm 默认角色（`default-roles-<realm>` 及其包含角色）与 `connection.directRoles.keep` 中列出的角色。`/people/:id?tab=offboarding` 上的账号步骤会显示已移除的成员关系数量和直接角色数量，并列出任何移除失败的群组或角色及其原因；在已禁用的账号上点击 **Retry** 会继续移除剩余项。已移除的角色还会记入该步骤的审计事件以及 `worker` 日志（`connector-keycloak`、`Removed direct Keycloak roles on offboarding`）。

如需在某个系统的离职回收过程中保留未纳管的成员关系以及（Keycloak 中的）直接角色（例如由 GitOps 或 Terraform 维护策略的场景），请在部署配置中为该系统设置 `systems[].offboardingUnmanagedAccess: keep`。仅在目录导入中排除群组或团队（`connection.import.excludeGroups` 或 `connection.import.excludeTeams`）并不会阻止离职回收移除其成员关系；控制保留未纳管权限的开关只有每个系统各自的 `systems[].offboardingUnmanagedAccess: keep`。设为 `keep` 时，在 `dopusk` 中没有对应授权的成员关系会留在目标系统中（直到 `enforce` 对账移除它们或管理员在 **Reconciliation** 中点击 **Remove all access (N)**），直接角色也会留在账号上（人员重新激活后会重新生效）。即使在默认的 `remove` 模式下，以下内容也始终保持不变：

- 超出系统配置作用域的成员关系（例如 `connection.scope` 之外的群组或项目，或 PostgreSQL `connection.roles` 之外的角色）；
- Realm 默认角色、`connection.directRoles.keep` 中的角色，以及当 `connection.directRoles.mode` 为 `ignore` 时的全部直接角色；
- 受保护账号、连接器自身服务账号、机器人账号以及 `connection.import.excludeAccounts` 所列账号的成员关系与直接角色；
- 连接器不支持禁用账号的系统，以及移除失败的任何群组或角色（会保留在离职回收步骤中等待重试）。

在 Keycloak 中，当处于默认的 `connection.directRoles.mode: remove` 时，日常回收授权也会移除被回收权限项对应的用户直接角色（详见 [ADOPTION.md](../ADOPTION.md)），而离职回收则会按上述规则清理其余直接角色。离职回收完成后，账号仅保留 Realm 默认角色和 `connection.directRoles.keep` 中的角色；若设置了 `connection.directRoles.mode: ignore` 或 `systems[].offboardingUnmanagedAccess: keep`，则会保留所有直接角色——虽然账号处于禁用状态时这些角色不会产生实际权限，但在重新激活该人员前仍应先予核查。

`dopusk` 绝不会禁用持有 `realm-management` 客户端任意角色的 Keycloak 账号，也不会修改其直接角色：对应账号步骤会以 `account is protected`（`protected_account`）原因失败，账号及其成员关系与角色保持启用状态不变。如需离职该账号，请先在 Keycloak 中移除该角色后再点击 **Retry**。

对于 PostgreSQL，离职回收保留数据库角色及其审计身份，将其切换为 `NOLOGIN`（`connection.auth.provider` 为 `yandex_mdb` 时通过 API 设置 `login: false`；使用密码方式时还会将密码替换为从不交付的随机值，见[密码登录](#yandex-managed-postgresql密码登录)），并终止活跃会话。对于普通 PostgreSQL 与 AWS RDS，数据库管理员须先向连接器账号授予该既有角色的 `ADMIN OPTION`。在 `yandex_mdb` 个人账号模式下，重新激活人员时会通过提供方 API 设置 `login: true`，即使登录系统账号尚未恢复。[旧账号](#yandex-managed-postgresql将旧账号迁移到-iam-主体-id)会因 `yandex_mdb_iam_subject_conflict` 而拒绝启用，属性没有有效值时则返回 `yandex_mdb_iam_subject_missing`。

只要任一集群中此人仍有一个以相同 ID 命名的启用账号，[联合用户](./INSTALL.md#通过身份联合)就保持启用。禁用最后一个同名账号时会暂停联合用户。在使用联合的集群上重新授予权限或启用账号可以恢复联合用户。在未设置 `federationId` 的集群中，新账号使用属性中的 ID。若该 ID 对应联合用户，则通过此人已有同 ID 账号且设置了 `federationId` 的另一 `yandex_mdb` 系统暂停或恢复。若恢复联合用户时返回 `yandex_mdb_iam_subject_conflict`，集群账号仍会启用并记录审计事件。暂停失败也记录在审计日志中，集群账号仍会停用。

对于 Tailscale，离职回收会挂起（suspend）该用户；对于 Headscale，则会使该用户的个人节点与预授权密钥过期并保留用户记录。请单独处置带标签（tagged）的设备，并在身份提供方中封禁登录以防 Headscale 用户重新注册。误离职后的恢复步骤见[误离职恢复手册](../runbooks/mistaken-offboarding.md)。

## 权限对账与漂移

`dopusk` 会定期从各目标系统刷新快照（`snapshot.interval`，默认 `15m`），并运行权限对账以比对目标系统实际成员关系与 `dopusk` 中的有效授权记录。处于 `pending` 或 `revoking` 途中的授权组合会被暂时排除。每次快照成功刷新后，对账还会检查目录中每个群组是否存在，并对 Keycloak 群组比对直接 Realm 与 Client 角色（跳过已停用项、处于 `off` 模式的项以及存在排队中或在快照后完成的应用任务的项）。

### 模式、系统上限与 `DOPUSK_RECONCILE_CEILING`

目录项的 `managedBy` 字段标识该权限项由谁管理：

- **由 dopusk 管理（`dopusk`，默认）：** 对账会报告已知成员关系与授权级别之间的任何差异，并在漂移通知中计入新增的多余权限。支持 `Off`、`Observe` 与 `Enforce` 模式。
- **由团队负责人管理（`leads`）：** 适用于由团队负责人直接授予权限的群组或项目。仅支持 `Off` 与 `Observe` 模式。当实际级别低于连接器权限阶梯中记录的级别时会报告漂移；比对成员级别时会忽略更高级别以及阶梯之外的级别。多余权限仍在漂移列表中展示但不发送通知。成员导入会为该类条目生成长期有效的授权。

新安装或升级后的环境默认关闭 **Allow leads to manage access**。如需在创建或编辑目录项时可选 **Leads manage**，请在 **Settings → Catalog** 中启用并保存；如需重新关闭，请先将所有（包括已停用的）由团队负责人管理的条目切回 **dopusk manages**，设置页会显示尚待切换的条目数。

通过目录 API 将条目从 `Enforce` 切换为由团队负责人管理时，必须在同一更新请求中同时发送 `managedBy: "leads"` 与 `reconcileMode: "observe"` 或 `"off"`。可调用 `GET /api/drift?managedBy=leads` 或 `GET /api/drift?managedBy=dopusk` 按管理模式筛选漂移项。

单个权限项最终生效的对账模式取以下三层中的最低级别（`off < observe < enforce`）：

1. **权限项模式**（**Catalog management** 中的 `reconcileMode`）：`Off`、`Observe` 或 `Enforce`。
2. **系统上限**（部署配置中的 `systems[].reconcileCeiling`，默认 `observe`）：限制该系统内所有权限项的最高模式。在核查被成员导入跳过的成员期间，请将由 `dopusk` 管理的 GitLab 条目保持在 `observe`（这些成员因无授权而显示为 `extra`）。
3. **全局对账限制**（环境变量 `DOPUSK_RECONCILE_CEILING` / 配置文件 `reconcileCeiling`）：`observe` 或 `off`（不能设为 `enforce`）。在不修改单个系统或目录项配置的情况下，将全站最高对账模式限制为不超过该值。生效时，**Reconciliation** 页面顶部会显示横幅提示。

> [!WARNING]
> 在将任何群组或系统切换为 `enforce` 模式前，请务必先在 `observe` 模式下运行观察（首批试点群组至少观察 3 天），并处理完毕全部未决漂移项。`enforce` 模式没有安全缓冲：在下一次对账执行时，它会自动移除目标系统中的多余权限并重新授予缺失权限。

在生效的 `enforce` 模式下，`dopusk` 会按目录路径重建被删除的 Keycloak 群组、补全缺失的直接 Realm 与 Client 角色，并移除多余的直接角色；成员关系则会在下一次包含该群组的快照成功刷新后通过权限对账恢复。若应用群组设置永久失败或耗尽重试次数，漂移项会显示具体原因并暂停自动重试，直至观测到的群组详情发生变化。在执行版本升级前，建议设置 `DOPUSK_RECONCILE_CEILING=observe`，等待一次成功快照并核查 **Group settings** 漂移项后再移除限制。

当某条授权到期时，`dopusk` 会取消尚未生效的级别变更并在审计日志中记录到期事件。若处于生效的 `enforce` 模式，`dopusk` 会在目标系统中排队执行回收；若处于 `observe` 或 `off` 模式，`dopusk` 仅在本地关闭该授权记录，由目标系统或其管理员自行清理外部成员关系（若下一次快照中仍存在该成员关系，将在 `observe` 模式下显示为多余权限）。设为 `Off` 则完全禁用该权限项的对账。

### 审查权限漂移

打开 **Reconciliation**（`/drift`）可查看各系统摘要及未决漂移项（包含标签页：**Drift**、**Closed**、**Runs**）：

- **多余权限（`extra`）：** 用户在目标系统中拥有成员关系，但 `dopusk` 中没有对应的有效授权。
  - **Accept（纳管）：** 保留目标系统中的现有权限，并在 `dopusk` 中以默认有效期创建一条来源为 `imported` 的授权记录。若账号尚未关联人员（`Unlinked account`），该按钮不可用：请先点击 **Link to person**（对于带状态徽章和邮箱的未关联账号，**Link to person** 位于行操作菜单 `⋯` 中；`dopusk` 仅关联至邮箱完全一致的人员）。
  - **Enforce（强制移除）：** 从目标系统中移除该成员关系（入队任务执行，并将漂移项标记为 `enforced` 关闭）。即使在 `observe` 模式下也可手动点击执行。
  - **账号状态与批量移除全部权限：** 漂移列表行会标记账号状态：**Disabled in `<system>`**（快照中 `enabled: false` 且非 `dopusk` 离职回收所致；PostgreSQL JIT 模式下无离职记录的 `NOLOGIN` 属于正常状态，不会显示此徽章）、**Disabled by dopusk**（由离职回收禁用；当在其禁用之后开始拉取的快照报告该账号恢复启用——即 Keycloak/GitLab/GitHub 中 `enabled: true`、PostgreSQL 中 `canLogin: true` 或 Tailscale 中 `status` 不再为 `suspended` 时清除；Headscale 快照不含启用状态，故徽章保留），或 **Not in system**（在拥有账号目录的系统如 Keycloak 或 GitLab 的最新快照中，该账号既不在账号列表也不在成员列表中；VPN 或 Kubernetes 等无账号目录的系统不显示）。对于已禁用的未关联账号（显示 **Disabled in `<system>`** 或 **Disabled by dopusk** 且未关联人员），**Remove all access**（`POST /api/drift/accounts/:id/remove-all-access`）会入队一条 `remove_account_access` 任务，在无需关联人员的前提下移除该账号在快照中位于系统作用域内的全部成员关系（包括目录外成员关系），将匹配的未决多余权限漂移标记为 `enforced` 关闭，适用于所有对账模式并写入审计事件，同时拒绝受保护/管理员/排除/机器人/令牌账号（`409 protected_account`）、已关联账号（`409 account_linked`）、未禁用账号（`409 account_not_disabled`）以及操作者本人账号（`403 own_account`）。对于已关联账号、活跃账号以及标记为 **Not in system** 的账号，**Remove all access (N)**（`POST /api/drift/accounts/:id/enforce`，带状态徽章时显示为主行按钮，活跃账号下即使 `N = 1` 也位于行操作菜单 `⋯` 中）会在无需关联人员的前提下排队移除该账号在该系统中的全部未决多余权限项，适用于所有对账模式（没有独立的自动规则；`observe` 模式下 `dopusk` 不会自行移除权限），写入一条包含行数的汇总审计事件，并拒绝受保护/排除账号（`409 protected_account`，含最新快照中的机器人账号）及操作者本人账号（`403 own_account`）。对于带有状态徽章和邮箱的未关联账号，行操作菜单 `⋯` 中仍保留 **Link to person**。
- **缺失权限（`missing`）：** `dopusk` 中存在有效授权，但用户缺少目标系统中的成员关系，或其级别不符合当前管理模式下的预期。
  - **Grant again（重新授予）：** 入队 `sync_grant` 任务恢复成员关系（或在 GitLab 中恢复至授权记录上的级别——可能会将偏低级别提升或将人工调高级别降回）。
  - **Accept（接受当前级别）：** 仅当该行显示级别差异时（例如 `level Owner, expected Maintainer`），在行操作菜单 `⋯` 中提供。它保留该人员在目标系统中的现有级别：`dopusk` 将有效授权的级别设为该级别，把该漂移项标记为已接受并关闭，并写入一条包含两个级别的审计事件。必须由另一位管理员操作：处理自己的账号会返回 `403 own_account`。若成员关系或授权级别在漂移项检测之后发生了变化（请重新加载列表），`dopusk` 以 `409 level_changed` 拒绝；若该级别超出目录项的允许范围，以 `409 level_not_allowed` 拒绝；若授权已不再有效，以 `409 grant_not_active` 拒绝。没有级别差异的漂移项（缺少成员关系、账号或群组）不提供 **Accept**（`409 missing_not_acceptable`）。**Reconciliation** 中不提供 **Revoke**：若不再需要该权限，请在人员页面或权限页面执行回收。
- **组设置（`object`）：** 群组在目标系统中不存在，或其直接角色与权限目录配置不一致。对账会为每个目录项记录一条漂移并在后续快照恢复一致时关闭，新漂移项计入漂移通知。点击 **Enforce** 可在支持的系统上应用目录设置：在 Keycloak 中可重建缺失群组并增删直接角色分配；若目录中引用了缺失或被禁止的角色，会显示为应用错误。
- **直接角色（`direct_role`）：** 在 Keycloak 中（除非 `connection.directRoles.mode` 为 `ignore`），对账会为每个持有直接分配目录角色的账号记录一条漂移——包括嵌套在直接分配复合角色内的目录角色——但排除 `default-roles-<realm>`、`connection.directRoles.keep`、在职 `dopusk` 管理员以及受保护/排除/令牌/机器人账号。直接角色漂移无法被纳管（`409 direct_role_not_acceptable`）。执行 **Enforce**（生效 `enforce` 下自动执行、受 `DOPUSK_RECONCILE_CEILING=observe` 暂停，且在 `observe` 模式下可手动触发）仅移除这些命中目录的直接角色，保留不相关的非目录角色、`default-roles-<realm>` 及 `connection.directRoles.keep` 原样不动。新增的 `direct_role` 漂移不会计入 `drift.detected` 通知，因此仅发现直接角色漂移（包括 `enforce` 下自动移除）的轮次不会发送 `drift.detected` 通知。批量操作 **Remove all access (N)**（`POST /api/drift/accounts/:id/enforce`）会将未决 `direct_role` 行与 `extra` 行一并包含在内，而针对已禁用未关联 Keycloak 账号的 **Remove all access**（`POST /api/drift/accounts/:id/remove-all-access`）也会移除直接角色并关闭对应的未决 `direct_role` 漂移。当任一有效目录角色与 `default-roles-<realm>` 相同或嵌套于其中时，**Reconciliation** 会在 **Mode by system** 上方显示警告横幅。
- **未授予成功（`lastError`）：** 当重新授予永久失败（或耗尽重试次数）时，授权保持 `active`，漂移项保持未决并显示具体原因（如 `Not granted: group not found in the system` 或 `Not granted: no account in the system`）以及 **Retry** 按钮，自动重试会在快照更新前暂停。若提示群组缺失，请在 **Catalog management** 修复资源后点击 **Retry**；若为非身份系统中已删除的外部账号（人员卡片 **Accounts** 标签页及漂移行上标记为 **Not in system**），请在人员卡片点击 **Unlink account**，随后通过 **Grant again** / **Retry** 重新创建账号（在支持建号的系统中）或等待下次快照自动关联重建的账号——若不再需要该权限，请直接回收授权或离职回收该人员。登录系统（`auth.identitySystem`）中的账号无法通过该按钮解绑，需先恢复登录/身份提供方账号再重试。登录系统之外的系统永久拒绝创建账号时，待授予项以目标系统提供的原因失败，请求时间线和 `grant.failed` 通知均会显示相同原因。若已有有效授权且存在开放的漂移项，原因会显示在该漂移项上，通知为 `drift.regrant_failed`。点击 **Retry**，或漂移项所用快照发生变化后，才会开始新的账号创建尝试。暂时失败时，等待中的申请仍处于授权中并会自动重试。
- **本人账号：** 您无法处理涉及自己账号的漂移项（`another admin decides`）。
- **受保护账号：** 在职 `dopusk` 管理员及 `systems[].connection.protectedAccounts` 所列账号免于账号禁用与密码邮件操作，但其普通群组成员关系仍参与对账和调整。GitLab `root` 与连接器自身服务账号则完全免于成员关系变更。列在 `systems[].connection.import.excludeAccounts` 中的账号（每条仅按登录名和外部 ID 忽略大小写比对，规则与成员导入完全一致，从不比对快照邮箱；纯数字条目亦匹配该外部 ID）会被成员导入与对账同时跳过：不会产生多余或缺失漂移，此前未决的漂移行会在下一次运行时以 `disappeared` 关闭，`enforce` 不会入队移除任务，手动 **Enforce** 也会以 `409 protected_account` 拒绝。Keycloak 服务客户端权限同样会保护持有高权限角色的用户和配置账号，并拒绝修改高权限群组成员关系——变更角色、群组或管理员后请重新运行 `keycloak-setup`。请谨慎审视登录 `dopusk` 所依赖群组的对账模式。

在 PostgreSQL 中，`protectedAccounts` 会阻止下发新授权并将这些账号排除在自动对账之外，但定时或手动回收仍可移除账号成为受保护或高权限角色之前由 `dopusk` 授予的成员关系。请在启用强制执行前将服务角色列入 `protectedAccounts`。快照会报告直接成员关系（包括嵌套在其中的群组作为直接成员）。连接器必须是其所管理成员关系的唯一授权方：若回收后仍残留其他授权方授予的成员关系，`dopusk` 会报错，需由数据库管理员在库内移除残留授权。在将某分组从 `connection.roles` 移除之前，请先停用对应权限项并回收所有存量授权。

若在 JIT 模式下回收最后一条由 `dopusk` 授予的成员关系后，`roles` 中仍存在外部授予的成员关系，该授权会停留在 `revoking` 状态，错误信息会指明残留角色与授权方；请在 PostgreSQL 中移除这些残留成员关系后调用 `POST /api/grants/:id/retry` 完成禁用登录与会话终止。

若 JIT 回收在移除最后一条成员关系后报告受保护错误或角色管理权限不足，则需由数据库管理员手动将该账号设为 `NOLOGIN` 并终止其会话，完成后再重试回收。此类账号可继续留在受保护列表中。

### 账号状态

在对账上限不为 `off` 且连接器会报告账号启用状态（`attrs.enabled`，不含 VPN 或 Kubernetes 等衍生目录系统）的系统上，每次刷新快照后，`dopusk` 会将每个已关联账号与其在 `dopusk` 中的人员状态进行比对：

- 若人员在 `dopusk` 中处于有效状态（`pending` 或 `active`）而快照中其关联账号已被禁用（`enabled: false`），或人员在 `dopusk` 中已为 `disabled` 而快照中其关联账号仍处于启用状态（`enabled: true`），对账会为该账号创建一条 `account` 类型的漂移项。后续重复运行会保持该条唯一未决项，不会重复创建或再次发送通知。
- 当后续快照报告状态恢复一致时，对账会以 `disappeared` 解决状态自动关闭该漂移项。
- 以下情况不会记录账号状态漂移：未关联账号、在职 `dopusk` 管理员、匹配 `systems[].connection.protectedAccounts` 的账号、机器人（`bot: true`）、令牌账号（`tokenAccount: true`）、`connection.import.excludeAccounts` 所列账号、存在排队中（或在快照开始后完成）的 `enable_account` / `disable_account` 任务的账号，以及快照不携带启用状态的系统。
- **强制执行与人工操作：** 在生效的 `enforce` 模式下（即 `systems[].reconcileCeiling` 与 `DOPUSK_RECONCILE_CEILING` 中的较低者），只要连接器支持对应能力，对账会自动为“在职人员但账号被外部禁用”的情况入队 `enable_account`，为“已离职人员但账号被外部启用”的情况入队 `disable_account`。任务完成（`changed` 或 `already`）后，`dopusk` 将漂移项标记为 `enforced` 关闭、写入审计事件并发送通知（`drift.account_enabled` 或 `drift.account_disabled`）。若任务永久失败或耗尽重试次数，`dopusk` 会在漂移项记录 `last_error`、发送 `drift.account_failed` 通知，并暂停自动重试直至观测状态发生变化或管理员手动重试。在 `observe` 模式下（包括全局 `DOPUSK_RECONCILE_CEILING=observe` 覆盖系统 `enforce` 的情况），对账不会自动入队任何账号状态任务。在任何模式下，管理员均可通过 `POST /api/drift/:id/enforce` 从漂移项手动入队 `enable_account` 或 `disable_account`（本人账号 `403 own_account`、受保护账号 `409 protected_account` 及不支持该操作的连接器 `409 account_action_not_supported` 除外）。通过漂移管理禁用被外部重新启用的账号时，即使人员在早先离职时已设置 `disabled_at`，`dopusk` 仍会下发至目标系统执行禁用。
- **`enforce` 模式下已删除账号的自动重建：** 在拥有账号目录的非身份系统（除 `auth.identitySystem` 外）中，当某已关联账号从最新快照（账号列表与成员列表均无该账号）中消失时，`dopusk` 会在人员卡片与漂移行上将其标记为 **Not in system**。在支持创建账号（且 `connection.createAccounts` 不为 `false`）的非身份系统上处于生效 `enforce` 模式且开启 `systems[].reconcileRestoreDeletedAccounts`（默认 `true`）时，若未合并的在职人员在该系统上仍持有至少一条 `enforce` 权限项的有效授权，对账会自动解除该失效账号的关联（遵循在职管理员、`protectedAccounts`、`import.excludeAccounts`、`disabled_at` 与在途任务保护），写入 `external_account.unlinked`（`method: "reconcile_deleted_restore"`）审计事件，并通过 `sync_grant` → `ensure_account` 重建账号与成员关系。可设置 `systems[].reconcileRestoreDeletedAccounts: false` 按系统关闭自动重建。在 `observe` 模式、全局 `DOPUSK_RECONCILE_CEILING=observe`、已关闭自动重建的系统或 `auth.identitySystem` 上，`dopusk` 绝不会自动解绑或重建已删除账号——请改用 **Unlink account** 或离职回收/回收授权。

> [!WARNING]
> 当系统处于有效 `enforce` 模式且人员在 `dopusk` 中仍为在职状态时，若直接在目标系统中禁用该账号，`dopusk` 会在下一次对账周期（`snapshot.interval` 内）自动重新启用它。如需执行紧急封号并禁用人员全部外部账号，请直接在 `dopusk` 中对该人员执行离职回收，而不要仅在目标系统单方面禁用账号。

## Kubernetes 访问权限

每个 Kubernetes 权限目录项对应一个命名空间（`externalRef.object: ns:team-a`）或整个集群（`externalRef.object: cluster`，需启用 `connection.scope.cluster: true` 时可选 **Entire cluster**）。Kubernetes 使用与 `dopusk` 登录相同的 OIDC 签发方验证用户身份，`dopusk` 则通过命名空间 RoleBinding 或集群 ClusterRoleBinding 将权限授予映射后的用户名。ServiceAccount 与准入策略的配置见 [INSTALL.md](./INSTALL.md#接入-kubernetes-集群)。

命名空间级别的 `level` 与可选 `maxLevel` 取自 `connection.levels`（默认 `[view, edit, admin]`），全集群级别的则取自 `connection.clusterLevels`（默认 `[view]`）。该顺序由集群运维人员定义并负责：请审查包含聚合规则在内的实际权限，确保每个更高级别的 ClusterRole 都包含低级别的角色权限，`dopusk` 严格按声明顺序使用。在内置命名空间阶梯中，建议将普通申请上限设为 `maxLevel: edit`，并将 `admin` 放入需要高权限（`privileged`）审批的独立目录项中。在全集群作用域下，内置的 `edit`、`admin` 以及任何可读取 Secret 或创建 Pod 的角色均等效于集群管理员，务必将可授予这些角色的目录项全部设为高权限审批类别。在从任一阶梯移除级别或关闭集群作用域前，请先回收或迁移现有有效授权。

请为 API Server 的 `--authentication-config` 配置集群登录客户端使用的签发方、受众（audience）与用户名映射规则。以下示例采用 Kubernetes 1.34 及以上版本的稳定版配置 API：

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
  - issuer:
      url: https://idp.example.com/realms/main
      audiences: [kubernetes]
    claimMappings:
      username:
        claim: sub
        prefix: "oidc:"
    userValidationRules:
      - expression: '!user.username.startsWith("system:")'
        message: Usernames with the system prefix are reserved
```

请使用与您 Kubernetes 版本匹配的认证配置 API 版本；若使用传统的 OIDC 启动参数，请显式配置 `--oidc-username-claim` 与 `--oidc-username-prefix`。务必保持 `connection.subject.claim` 与 `connection.subject.prefix` 和集群映射完全一致。建议优先选用 `sub`（邮箱变更时仍保持稳定）；若选用 `email`，必须在认证器中要求 `email_verified: true` 并确保大小写与 `dopusk` 记录完全一致（邮箱变更会映射为不同用户名）。在正式发放权限前，请先让试点用户执行 `kubectl auth whoami` 核对 `Username` 是否与前缀及声明值相符。详见 [Kubernetes 认证参考](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#openid-connect-tokens)。

导入向导会列出作用域内的命名空间以及（若启用）集群对象，为已关联人员按目录项允许的观测级别导入直接用户绑定，并创建由 `dopusk` 接管的绑定对象。请在确认替换绑定生效后再移除原有手工绑定。

若快照中仍保留已停用权限级别对应的 `dopusk` 绑定，后续授权变更或回收会尝试删除这些绑定；若准入策略拒绝删除，`dopusk` 会报 `system_denied`，此时请由集群管理员手动移除旧绑定后再重试操作。若回收后外部仍存在授予当前阶梯角色的直接绑定，`dopusk` 会报 `unmanaged_access`，同样需由集群管理员移除外部绑定后重试回收。

### 通过身份提供方群组管理访问权限

若希望继续将集群 RBAC 完全保留在集群管理员手中，也可为每个命名空间与权限级别创建一个 IdP 群组，在集群中映射 OIDC `groups` 声明，并提前创建以加前缀的群组名为 `Group` 主体的静态 RoleBinding（例如在 `team-a` 中将 `oidc:k8s-example-team-a-view` 绑定至 `view`）。随后将该 IdP 群组通过对应的 IdP 连接器作为普通 `dopusk` 目录项发布，由 `dopusk` 对 IdP 群组成员关系进行对账。需注意，Kubernetes 在既有令牌过期前仍可能继续接受携带旧群组的令牌。

## 接入 VPN 网关

`worker` 连接器与独立运行在网关上的代理协同管理 WireGuard / AmneziaWG 对等节点以及 OpenVPN 客户端证书、吊销状态与活动会话。请在直接管理应用 `config.yaml` 的部署方式中配置该连接器（例如使用 `deploy/compose/minimal/compose.vpn.yaml` 与 `deploy/compose/minimal/config.vpn.example.yaml` 的 Docker Compose 部署）；Helm chart 的 `systems` 校验拒绝 `type: vpn`。

### 下载并验证 `dopusk-vpn-agent`

选择与 worker 相同的发行版本和网关架构（`x64` 或 `arm64`）。发行版提供适用于 glibc 的 Linux 二进制文件。在安装了 Git、GitHub CLI 和 `sha256sum` 的空目录中运行以下命令，替换版本和架构。先通过 `gh auth login` 或安全提供的 `GH_TOKEN` 登录 GitHub CLI。附注标签确定预期的提交。

```sh
set -eu
version=YYYY.M.MICRO
arch=x64
tag="v${version}"
asset="dopusk-vpn-agent-${version}-linux-${arch}"
sha=$(git ls-remote https://github.com/nottoad/dopusk.git "refs/tags/${tag}^{}" | cut -f1)
test -n "$sha"
gh release download "$tag" -R nottoad/dopusk -p "$asset" -p SHA256SUMS
for file in "$asset" SHA256SUMS; do
  gh attestation verify "$file" -R nottoad/dopusk \
    --signer-workflow nottoad/dopusk/.github/workflows/image.yml --source-digest "$sha"
done
awk -v name="$asset" '$2 == name { print; n++ } END { if (n != 1) exit 1 }' SHA256SUMS > selected.sha256
sha256sum -c selected.sha256
install -m 0755 "$asset" /usr/local/bin/dopusk-vpn-agent
test "$(/usr/local/bin/dopusk-vpn-agent --version)" = "$version"
```

如果已下载两个二进制文件，`sha256sum -c SHA256SUMS` 会检查两者；请先验证每个文件的来源。旧发行版没有附件时，可按下文从源码构建。

### 从发行版源码构建 `dopusk-vpn-agent`

请使用与 `dopusk` worker 镜像完全相同的发布标签构建网关二进制文件，以使 `worker` 的版本校验通过且不产生 `vpn_agent_version_mismatch` 告警。将下方 `<release tag>` 替换为 GitHub Releases 中列出的对应标签（即 `v` 加 CalVer 版本号 `YYYY.M.MICRO`）。

**方式 A —— 在网关本机（或相同操作系统与架构的主机）直接构建：**

```sh
git clone --depth 1 --branch <release tag> https://github.com/nottoad/dopusk.git
cd dopusk
bun install --frozen-lockfile
bun run vpn-agent:build
./apps/vpn-agent/dist/dopusk-vpn-agent --version
```

构建脚本会使用 `--no-compile-autoload-dotenv --no-compile-autoload-bunfig` 将版本号（不含前导 `v` 的 `YYYY.M.MICRO`）编译进 `./apps/vpn-agent/dist/dopusk-vpn-agent`。若在另一台同架构主机上构建，请先将其拷贝至网关，例如：

```sh
scp -o User=root ./apps/vpn-agent/dist/dopusk-vpn-agent vpn-eu.example.com:/tmp/dopusk-vpn-agent
```

**方式 B —— 在其他主机为 Linux 网关交叉编译：**

```sh
git clone --depth 1 --branch <release tag> https://github.com/nottoad/dopusk.git
cd dopusk
bun install --frozen-lockfile
bun run vpn-agent:build -- --version <release tag> --target bun-linux-x64 --outfile ./dist/dopusk-vpn-agent-linux-x64
```

由于 `vpn-agent:build` 在 `apps/vpn-agent` 目录中执行，`--outfile ./dist/...` 会输出至 `./apps/vpn-agent/dist/dopusk-vpn-agent-linux-x64`。安装前请将其拷贝至网关主机，例如：

```sh
scp -o User=root ./apps/vpn-agent/dist/dopusk-vpn-agent-linux-x64 vpn-eu.example.com:/tmp/dopusk-vpn-agent
```

### 生成固定指纹的 mTLS 证书

通信双方相互固定（pin）自签名的 ECDSA P-384 叶子证书（`CA:FALSE`）。请在每张证书的 `CN` 中包含日期以便在零停机轮换期间在证书包中共存两张证书，并在网关证书的 `subjectAltName` 中设置与 `connection.agentUrl` 一致的主机名或 IP：

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes -days 365 \
  -subj "/CN=vpn-eu-agent-2026-12" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=serverAuth" \
  -addext "subjectAltName=DNS:vpn-eu.example.com" \
  -keyout agent.key -out agent.crt

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes -days 365 \
  -subj "/CN=dopusk-worker-2026-12" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=clientAuth" \
  -keyout worker-client.key -out worker-client.crt
```

请将 `agent.key` 仅保留在网关主机上（权限 `0600`，属主 `root`），并将 `worker-client.key` 仅保存在 `worker` 的密钥存储中（`secrets.agentClientKeyEnv`）。

### 初始化 OpenVPN 客户端 CA

对于 OpenVPN 端点，可生成专用客户端 CA 或纳管（adopt）已有 CA：

- **专用客户端 CA（推荐）：** 在安全主机上使用 `dopusk` CLI 运行一次 `dopusk vpn-ca init`：

  ```sh
  dopusk vpn-ca init --cn "dopusk-openvpn-ca" --key-out openvpn-ca.key > openvpn-ca.crt
  ```

  该命令默认采用 `--curve p384` 与 `--days 3650`（也支持 `--curve p256`），以 `0600` 权限生成 `openvpn-ca.key`（`PKCS#8` PEM），仅向 `stdout` 输出 CA 证书 PEM，并在写入失败时自动删除密钥文件。请将 `openvpn-ca.key` 保存在 `worker` 的环境中（`secrets.openvpnCaKeyEnv`），切勿放置在网关主机上。
- **纳管已有 CA：** 如需复用现有 CA（例如 easy-rsa CA），请通过 `secrets.openvpnCaKeyEnv` 提供其私钥，并按需通过 `secrets.openvpnCaKeyPassphraseEnv` 提供解密口令。签发证书要求一张包含 `keyCertSign` 用途（`keyUsage`）的 X.509 v3 CA 证书（`basicConstraints: CA:TRUE`）以及匹配的 RSA、ECDSA P-256 或 ECDSA P-384 私钥（`PKCS#1`、`PKCS#8` 或 `SEC1`）。使用缺少 `keyUsage` 的 OpenSSL `v3_ca` 默认模板生成的 CA 会被拒绝，必须重新签发或改用专用客户端 CA。

在为已有活跃用户的网关选择 CA 模式前，请先阅读[纳管现有 VPN 网关](../ADOPTION.md#4-adopt-existing-vpn-gateways)。

### 在网关上安装代理与 systemd 服务

1. 若从源码构建，请将上述步骤产出的二进制文件安装到网关主机，并确认其编译版本号。经过验证的发行版二进制文件已在上面的下载步骤中安装：

   ```sh
   # 若直接在网关的仓库检出目录中构建：
   install -m 0755 ./apps/vpn-agent/dist/dopusk-vpn-agent /usr/local/bin/dopusk-vpn-agent

   # 若在其他主机（方式 A 或 B）构建并拷贝到 /tmp/dopusk-vpn-agent：
   # install -m 0755 /tmp/dopusk-vpn-agent /usr/local/bin/dopusk-vpn-agent && rm -f /tmp/dopusk-vpn-agent

   /usr/local/bin/dopusk-vpn-agent --version
   ```

2. 创建配置与状态目录、各 OpenVPN 端点的吊销标记目录，并安装证书。在本部署方案中，请保持 `agent.key` 权限为 `0600`、`/var/lib/dopusk-vpn-agent` 权限为 `0700`，属主均为 `root`（运行时代理要求 TLS 私钥与状态文件归服务用户所有且无组或其他用户权限，状态目录归服务用户所有且不可被组或其他用户写入）。对于 OpenVPN，请将吊销目录权限设为 `0755` 以便 OpenVPN 守护进程在降权后仍能遍历目录并读取 `0644` 的吊销标记文件，并保持路径足够简短，使 `<revocationDir>/<decimal-serial>` 能够容纳在 OpenVPN 2.6 的 256 字节路径缓冲区内：

   ```sh
   install -d -m 0755 /etc/dopusk-vpn-agent
   install -d -m 0700 /var/lib/dopusk-vpn-agent
   install -d -m 0755 /var/lib/openvpn/revoked
   install -m 0644 agent.crt /etc/dopusk-vpn-agent/agent.crt
   install -m 0600 agent.key /etc/dopusk-vpn-agent/agent.key
   install -m 0644 worker-client.crt /etc/dopusk-vpn-agent/worker-clients.pem
   ```

3. 编写 `/etc/dopusk-vpn-agent/config.json`（纳管既有网关时请以 `mode: "readOnly"` 起步，待导入与零漂移校验通过后再切换为 `"enforce"`；为每个 OpenVPN 实例配置独立的 `revocationDir` 与 `management` socket，并保持端点 `id` 稳定）：

   ```json
   {
     "listen": "198.51.100.10:7443",
     "tls": {
       "certFile": "/etc/dopusk-vpn-agent/agent.crt",
       "keyFile": "/etc/dopusk-vpn-agent/agent.key"
     },
     "trustedClientsFile": "/etc/dopusk-vpn-agent/worker-clients.pem",
     "stateFile": "/var/lib/dopusk-vpn-agent/state.json",
     "endpoints": [
       { "id": "wg", "protocol": "wireguard", "interface": "wg0", "mode": "readOnly" },
       { "id": "awg", "protocol": "amneziawg", "interface": "awg0", "mode": "readOnly" },
       {
         "id": "ovpn",
         "protocol": "openvpn",
         "mode": "readOnly",
         "revocationDir": "/var/lib/openvpn/revoked",
         "management": "/run/openvpn/management.sock",
         "serverCaFile": "/etc/openvpn/server-ca.pem"
       }
     ]
   }
   ```

   `serverCaFile` 保存 OpenVPN 客户端用于校验 OpenVPN 服务端证书的公共 CA 证书包。

4. 安装 `/etc/systemd/system/dopusk-vpn-agent.service`（务必将每个 OpenVPN 端点的 `revocationDir` 加入 `ReadWritePaths`，以便代理创建并维护吊销标记文件）：

   ```ini
   [Unit]
   Description=dopusk VPN gateway agent
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/var/lib/dopusk-vpn-agent
   ExecStart=/usr/local/bin/dopusk-vpn-agent serve --config /etc/dopusk-vpn-agent/config.json
   Restart=on-failure
   RestartSec=5s
   CapabilityBoundingSet=CAP_NET_ADMIN
   AmbientCapabilities=CAP_NET_ADMIN
   NoNewPrivileges=yes
   ProtectSystem=strict
   ReadWritePaths=/var/lib/dopusk-vpn-agent /var/lib/openvpn/revoked
   ProtectHome=yes
   PrivateTmp=yes
   RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

   [Install]
   WantedBy=multi-user.target
   ```

5. 对于 WireGuard 与 AmneziaWG 接口，请在各受管接口的 `[Interface]` 节（`wg-quick` / `awg-quick`）中添加对等节点恢复指令，使网关重启时无需访问 `dopusk` 即可从 `state.json` 恢复节点：

   ```ini
   PostUp = /usr/local/bin/dopusk-vpn-agent restore %i
   ```

6. 对于 OpenVPN 端点，一次性更新 `server.conf` 并执行一次计划内重启：
   - 在专用 CA 模式下，将 `ca` 指向同时包含旧 CA 与新 `dopusk` 客户端 CA 的 PEM 证书包（若为单 CA 纳管模式则保留原有 CA 即可）：
     `ca /etc/openvpn/ca-bundle.pem`
   - 将 CRL 校验指向吊销目录而非单个 `crl.pem` 文件：
     `crl-verify /var/lib/openvpn/revoked dir`
   - 启用限定为 `root`（与 `dopusk-vpn-agent` 运行用户一致）的无密码管理 Unix socket：
     ```text
     management /run/openvpn/management.sock unix
     management-client-user root
     ```
   - 确保 `tls-crypt`（或服务端方向 `0` / 客户端方向 `1` 的 `tls-auth`）与端点的 `controlChannel` 及 `secrets.openvpnTlsCryptKeyEnv` 一致。
   - **重启 OpenVPN 一次**。现有客户端使用原配置即可重连，此后 `dopusk` 的所有吊销操作均通过 `revocationDir` 标记与管理 socket `kill` 命令即时生效，无需再次重启 OpenVPN。
   - 若正在纳管既有 OpenVPN PKI，请在切换 `server.conf` 前保持端点处于 `readOnly` 且 `dopusk` 处于 `observe`：`dopusk-vpn-agent import` 在启用 `management` socket 之前即可工作，而 **Refresh snapshot** 与 `dopusk-vpn-agent status` 则依赖该 socket，因此目录成员导入与零漂移校验应在完成本次 `server.conf` 切换之后、切入 `enforce` 之前执行（参见[纳管现有 VPN 网关](../ADOPTION.md#4-adopt-existing-vpn-gateways)）。

7. 在主机防火墙中仅允许来自 `dopusk` `worker` 子网访问 TCP `7443` 端口，随后启动并检查服务状态：

   ```sh
   systemctl daemon-reload
   systemctl enable --now dopusk-vpn-agent
   systemctl status dopusk-vpn-agent
   /usr/local/bin/dopusk-vpn-agent status --json
   ```

### 配置 worker 连接器

为每个网关配置一条 `type: vpn` 的 `systems[]` 条目。将 `connection.agentUrl` 设为代理的 HTTPS 源地址，`connection.agentServerCertificates` 设为代理的 PEM 证书或轮换证书包，`connection.agentClientCertificate` 设为 `worker` 的 mTLS 公钥证书，并将 `secrets.agentClientKeyEnv` 设为保存其私钥的环境变量名。详见 [VPN 网关代理 ADR](../adr/0011-vpn-agent-on-gateway.md)。

在 `connection.endpoints` 下声明受管端点 ID。每个端点需指定 `protocol: wireguard`、`protocol: amneziawg` 或 `protocol: openvpn`。权限目录项以端点 ID 作为 `externalRef.object`。

对于 WireGuard 或 AmneziaWG 配置文件分发，需在端点上配置 `addressPool`（预留给客户端设备的 IPv4 CIDR）、`publicAddress`（客户端可访问的公网主机与端口）以及 `routes`（需经隧道路由的 CIDR 列表）。`worker` 会自动跳过已分配给未吊销设备（含导入设备）的地址；请勿将网关地址或其他保留地址放入地址池。也可按需配置 `dns`（DNS 解析器 IP 列表）与 `keepalive`（心跳间隔秒数）。

对于 OpenVPN 配置文件分发，需在端点上配置：

- `caCertificate`：用于签发的客户端 CA 证书单块 PEM（来自 `dopusk vpn-ca init` 输出，或拥有 `keyUsage: keyCertSign` 的既有纳管 CA）。
- `publicAddress`：客户端可访问的 `host:port`。
- `proto`：传输协议（默认 `udp`；还支持 `udp4`、`udp6`、`tcp`、`tcp4`、`tcp6`、`tcp-client`、`tcp4-client`、`tcp6-client`）。
- `controlChannel`：`tls-crypt`（默认）或 `tls-auth`（渲染带 `key-direction 1` 的 `<tls-auth>` 块）。
- `certLifetimeDays`：客户端证书有效天数（`1`–`3650`，默认 `365`），上限受 CA 自身到期时间制约；授权仍按到期/回收规则终止。
- `maxDevicesPerPerson`：每人在此端点上的最大有效设备数（默认 `3`；WireGuard 与 AmneziaWG 端点同样支持此项）。
- 可选 `serverName`（渲染 `verify-x509-name <serverName> name`）与 `clientOptions`（白名单内的客户端指令，如 `persist-key`、`persist-tun`）。
- 在 `secrets` 下配置 `openvpnCaKeyEnv`（例如 `DOPUSK_VPN_OPENVPN_CA_KEY`）与 `openvpnTlsCryptKeyEnv`（例如 `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY`）；仅当纳管了带口令加密的既有 CA 私钥时才添加 `openvpnCaKeyPassphraseEnv`（例如 `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE`）。

通过邮件发送配置文件需要启用 `notify.email`，且生产环境中邮件中继必须使用 TLS 或 STARTTLS。建议在 `notify.routes` 中将 `vpn.profile_failed` 路由至管理员渠道，以便在配置签发最终失败时及时收到告警。

### 配置 Compose 并运行首次同步

对于 Docker Compose 部署，请在 `deploy/compose/minimal/` 目录中执行所有 Compose 命令，确保 `config.yaml`、`.env`、`compose.yaml` 与 `compose.vpn.yaml` 处于同一目录：

1. 进入 `deploy/compose/minimal` 并从 VPN 示例复制生成 `config.yaml`：

   ```sh
   cd deploy/compose/minimal
   install -m 644 config.vpn.example.yaml config.yaml
   ```

   将 `agent.crt` 填入 `agentServerCertificates`，将 `worker-client.crt` 填入 `agentClientCertificate`，并在 `config.yaml` 中配置好端点、CIDR 与 SMTP 中继（若使用 OpenVPN，取消注释 `ovpn` 端点以及 `openvpnCaKeyEnv` / `openvpnTlsCryptKeyEnv`）。
2. 在同一 `deploy/compose/minimal` 目录中，若尚未复制 `.env`，请从 `.env.example` 创建 `.env`（`chmod 600 .env`），并在 `.env` 中填入 `DOPUSK_VPN_CLIENT_KEY`（将 `worker-client.key` 的 PEM 内容格式化为带 `\n` 转义的单行双引号字符串）、`DOPUSK_SMTP_USER` 与 `DOPUSK_SMTP_PASSWORD`；若启用 OpenVPN，还需按相同格式填入 `DOPUSK_VPN_OPENVPN_CA_KEY` 与 `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY`，仅当配置了 `openvpnCaKeyPassphraseEnv` 时再添加 `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE`。覆盖配置 `compose.vpn.yaml` 仅将这些变量传递给 `worker`，`api` 与 `migrate` 不会接收任何连接器或 SMTP 密钥。
3. 仍在 `deploy/compose/minimal` 目录中校验并启动服务栈：

   ```sh
   docker compose -f compose.yaml -f compose.vpn.yaml config -q
   docker compose -f compose.yaml -f compose.vpn.yaml up -d
   ```

4. 验证首次同步，并在启用 OpenVPN 时走通完整生命周期：
   - 在网关上执行 `/usr/local/bin/dopusk-vpn-agent --version`，确认二进制版本与 `worker` 发行版本一致。
   - 在面板 **Systems** 中对 VPN 系统点击 **Test connection**，确认状态为 **Connected** 且无 `vpn_agent_version_mismatch`、`vpn_endpoint_missing`、`vpn_revocation_dir_missing` 或 `vpn_management_unavailable` 告警（端点尚处于 `readOnly` 时出现 `vpn_endpoint_read_only` 告警属正常现象）。
   - 点击 **Refresh snapshot** 并等待快照时间戳更新；此步会加载各隧道端点的服务端公钥、监听端口与 AmneziaWG 参数，以及各 OpenVPN 端点的 `serverCa` 证书包。
   - 将端点导入权限目录，在 `/etc/dopusk-vpn-agent/config.json` 中将各个受管端点由 `readOnly` 切换为 `enforce`，并执行 `systemctl restart dopusk-vpn-agent` 重启代理。
   - 再次运行 **Test connection** 并等待结果：确认状态为 **Connected** 且无任何告警（包括不再出现 `vpn_endpoint_read_only`、`vpn_endpoint_missing`、`vpn_agent_version_mismatch` 或 `no_response`），随后通过一次试点授权验证能下发可用配置文件并在回收时移除对等节点或吊销证书。
   - 若使用 OpenVPN，建议在试点授权上完整验证以下路径：
     - **邮件发放：** 授权生效（或请求通过邮件发送）时，WireGuard/AmneziaWG 会发送 `.conf` 文件与二维码，OpenVPN 则发送 `.ovpn` 附件（无二维码）。
     - **浏览器领取：** 已登录的持有人在 **My access → VPN profile** 中可下载 `.conf` 文件并查看 SVG 二维码（WireGuard/AmneziaWG），或下载 `.ovpn` 文件（OpenVPN，无二维码），并成功连接网关。
     - **回收吊销：** 回收设备或授权会在 `<revocationDir>/<decimal-serial>` 创建吊销标记（权限 `0644`），并通过管理 Unix socket 的 `kill` 命令立即断开活动会话而无需重启 OpenVPN；使用已吊销的 `.ovpn` 重连会失败，且 OpenVPN 日志中会记录 `VERIFY CRL: ... is revoked`。
     - **权限对账：** 同步完成后，**Refresh snapshot** 与 **Reconciliation** 应显示零漂移。网关上遗留的未纳管证书会在 **Reconciliation** 中显示为 `extra` 漂移，对账不会自动吊销它们（`unmanaged_access`），请在网关上使用 `dopusk-vpn-agent revoke` 手动吊销。若 `revocationDir` 中的吊销标记被意外删除，对账不会报告此项，但在 `enforce` 模式下代理自身的 60 秒循环会自动重建该标记。

### 分发 VPN 配置文件

`worker` 负责配置 WireGuard 与 AmneziaWG 对等节点、签发 OpenVPN 客户端证书，并可将配置文件发送至持有人的邮箱（WireGuard 与 AmneziaWG 发送 `.conf` 及二维码；OpenVPN 发送 `.ovpn` 附件且无二维码）。VPN 设备 API 支持列出与吊销设备，以及发起再次邮件发送配置的请求。在 **My access** 中，已登录的持有人可通过 **VPN profile** 下载 `.conf` 并显示 SVG 二维码（WireGuard 与 AmneziaWG）或下载 `.ovpn` 文件（OpenVPN）。Web 面板会在浏览器标签页内生成密钥（WireGuard 与 AmneziaWG 使用 X25519；OpenVPN 使用 ECDSA P-384），通过带 `Cache-Control: no-store` 的请求一次性领取加密封装的其余配置并在标签页内组装最终文件；若浏览器不支持 ML-KEM-768，仍可使用邮件发送。`worker` 在创建设备时会排队向持有人发送通知，并自动清理过期的未领取记录和回收长期未领取的设备。隧道更新时要求代理启用 `preservePublicKeys`，以保留尚在领取途中的已安装对等节点。

如需吊销单个不由 `dopusk` 管理的遗留证书，请在网关上执行 `dopusk-vpn-agent revoke --endpoint <id> --serial <hex>`；端点处于 `readOnly` 模式时该命令会被拒绝（见[纳管现有 VPN 网关](../ADOPTION.md#4-adopt-existing-vpn-gateways)）。相关参考：[VPN 设备 API](../API.md#vpn-devices) · [OpenVPN CA 纳管](../adr/0009-vpn-module.md#7-openvpn-pki-revocation-and-one-restart-migration) · [配置文件分发](../adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)

## 从面板接入系统

**Systems** 列出每个目标系统及其来源：**Configuration** 表示来自部署配置的系统，**Panel** 表示由管理员在此接入的系统。GitLab、GitHub App、Google Workspace、Tailscale 与 Headscale 可以从面板接入；其他类型仍保留在配置中，并在界面上保留其指南链接。运维人员需先开启该路径并挂载凭据目录（见 [INSTALL.md](./INSTALL.md#从面板接入系统)）。

**Connect a system** 共分五步：

1. **Type。** 选择系统类型。
2. **Connection。** 选择 `code`（小写字母、数字、`-` 或 `_`）与名称。已被其他系统使用的 code 会被拒绝。填写系统地址与设置，并为凭据填写其在 `worker` 凭据目录中的**文件名**。凭据值在面板中没有输入框，也绝不会进入数据库。
3. **Scope。** 将系统限定到群组、项目或团队，每行一个；留空则覆盖整个系统。选择模式上限 `Observe` 或 `Off`。自动强制执行仍由配置控制。
4. **Connection check。** **Check connection** 会将系统保存为草稿并在 `worker` 中运行检查。界面会将每个凭据文件显示为 **Found** 或 **Missing**，并给出检查结果；已重命名的文件在检查查看新名称之前显示为 **Not checked yet**。对于缺失的文件，请在 `worker` 主机的该目录中创建后再次检查。
5. **Enable。** 检查通过后，**Enable system** 才会启用该草稿。检查失败则系统保持草稿状态。

- 面板系统有 **Draft**、**Enabled** 或 **Disabled** 三种状态。修改连接、范围或凭据文件名会使其回到草稿并丢弃检查结果：启用前请重新检查。
- **Edit** 会带着已保存的值回到第 2 步。如需回退变更，请重新输入之前的值。
- 如需断开某个系统，请打开它并选择 **Disable**。系统会保留其记录与历史，之后可再次启用；面板不会删除系统。
- 在系统发生变更之前启动的检查会被丢弃：请重新运行。
- 当配置中的 `panelSystems.enabled` 为 `false` 时，面板拒绝接入、修改或启用系统；查看与停用仍然可用。
- 接入、修改、启用与停用会向审计日志写入 `panel_system.created`、`panel_system.changed`、`panel_system.enabled` 与 `panel_system.disabled`，其中包含变更前后的值，不含凭据。

此后若某个面板系统在配置的 `systems[]` 中以相同的 code 出现，它会在下一次 `dopusk migrate` 时变为配置系统。在本版本中，面板系统只能在面板中接入、检查、启用与停用；其快照、目录与授权尚未接通。

## 连接器密钥轮换

连接器密钥保存在部署方的密钥管理系统中，且**仅**注入 `worker`（`api` 与 PostgreSQL 从不持有连接器密钥）。请配置 `systems[].secretExpiresAt`（`YYYY-MM-DD`），以便 `dopusk` 在到期前 30 天与 7 天发出告警。

### GitLab 管理员令牌

GitLab 不允许移除或修改顶级群组的唯一所有者，包括仅修改到期时间。dopusk 在更改级别、撤销和续期前检查最新快照，发现此情况时返回 `last_group_owner`。请先在 GitLab 中添加另一位真人所有者并刷新快照，然后重试。快照可能过期；这些申请路径之外的操作仍由 GitLab 自身限制。

遵循 [ADR-0003](../adr/0003-gitlab-admin-token.md) 中关于专用管理员账号与权限作用域的约定：

1. 以专用的服务管理员账号（绝不使用员工个人账号）登录 GitLab，创建一个带 `api` scope（若实例开启 Admin Mode，还需 `admin_mode`）且有效期不超过 **1 年**的新个人访问令牌。
2. 将新令牌存入密钥管理系统中映射至 `GITLAB_ADMIN_TOKEN`（或 `systems[].secrets.tokenEnv`）的键下。
3. 重启 `worker` 使 Pod 加载更新后的 Secret（运行中的 Pod 会保持启动时的环境变量）。
4. 在部署配置中更新 `systems[].secretExpiresAt` 并应用。
5. 在 `dopusk` 的 **Systems**（`/admin/systems`）中对 GitLab 点击 **Test connection**，确认状态显示 **Connected**。
6. 在 GitLab 中吊销旧令牌。

### Keycloak 服务客户端密钥

遵循 [ADR-0002](../adr/0002-keycloak-service-client.md) 中的服务客户端配置规范：

1. 在目标 Keycloak Realm 中打开机密服务客户端（例如 `dopusk-service`）-> **Credentials**，重新生成（或新增）一个客户端密钥。
2. 将新密钥存入密钥管理系统中映射至 `DOPUSK_KEYCLOAK_CLIENT_SECRET`（或 `systems[].secrets.clientSecretEnv`）的键下。
3. 重启 `worker` 使 Pod 加载更新后的 Secret。
4. 在部署配置中更新 `systems[].secretExpiresAt` 并应用。
5. 在 `dopusk` 的 **Systems**（`/admin/systems`）中对 Keycloak 点击 **Test connection**，确认状态显示 **Connected**。

> [!NOTE]
> 轮换 OIDC 登录客户端密钥（`DOPUSK_OIDC_CLIENT_SECRET`）或会话密钥（`DOPUSK_AUTH_SECRET`）影响的是 `api` 而非 `worker`：更新对应 Secret 后请重启 `api`。

### `keycloak-setup` 配置凭据

`dopusk keycloak-setup` 使用管理员账号（`DOPUSK_KC_SETUP_ADMIN_USER`、`DOPUSK_KC_SETUP_ADMIN_PASSWORD`）或为其创建的专用客户端（`DOPUSK_KC_SETUP_CLIENT_ID`、`DOPUSK_KC_SETUP_CLIENT_SECRET`）登录 `master` Realm，二者不可同时设置；该客户端及其权限要求见[安装 dopusk 第 2 步](./INSTALL.md#2-keycloak-realm)。这些凭据仅放入配置 Job 的 Secret 中，切勿写入 `api`、`worker` 或 `migrate` 的 Secret。轮换配置客户端密钥的步骤如下：

1. 在 Keycloak 的 `master` Realm 中打开配置客户端 -> **Credentials**，重新生成（或新增）客户端密钥。该客户端需保持其服务账号上的 `admin` 角色以及 `kc-admin-api` 客户端作用域；新建客户端必须同时配置这两项。
2. 将新密钥存入映射至 `DOPUSK_KC_SETUP_CLIENT_SECRET` 的键下，并更新 Job 的 Secret。
3. 删除原有 Job 并使用 `--dry-run` 重新应用清单：仅当登录校验成功时才会打印执行计划，且不会写入任何变更。

### SSH CA 密钥轮换

1. 为目标信任域生成一对新的 Ed25519 CA 密钥，并将新私钥存入部署方的密钥管理系统。
2. 将新公钥加入 `additionalTrustedKeys`，并将新旧两把公钥同时部署到信任域内主机的 `TrustedUserCAKeys` 文件；在切换签发密钥前，验证并重载每台主机的 `sshd`。
3. 将新公钥提升为 `caPublicKey`，将旧公钥移至 `additionalTrustedKeys`。通过 `caPrivateKeyEnv` 向 `worker` 注入新私钥并重新部署 `dopusk`。在面板中对该 SSH 系统运行 **Test connection**，并确认新签发的证书通过 `ssh-keygen -L` 检查显示新 CA 指纹。
4. 待旧密钥签发的最后一张证书到期后，从主机的信任文件以及 `additionalTrustedKeys` 中移除旧公钥。若无法确定最后到期时间，请在最后一次使用旧密钥签名后等待 24 小时（即最大证书有效期）。

若怀疑私钥泄露，请立即按照[凭据泄露应急手册](../runbooks/credential-compromise.md#compromised-ssh-certificate-authority)撤销信任。

### Sentry 内部集成令牌

内部集成令牌本身不会过期。请按照 `systems[].secretExpiresAt` 中记录的周期轮换令牌。

1. 在 Sentry 中打开组织的 **Settings → Developer Settings → Custom Integrations**，创建一个新的 **Custom Internal Integration**，并授予 [接入 Sentry](./INSTALL.md#接入-sentry) 中列出的权限。
2. 将新令牌存入密钥管理系统中映射至 `DOPUSK_SENTRY_TOKEN`（或 `systems[].secrets.tokenEnv`）的键下。
3. 重启 `worker` 使 Pod 加载更新后的 Secret。
4. 在部署配置中更新 `systems[].secretExpiresAt` 并应用。
5. 在 `dopusk` 的 **Systems**（`/admin/systems`）中对 Sentry 点击 **Test connection**，确认状态显示 **Connected**。
6. 在 Sentry 中吊销旧令牌。

## 指标报告与编辑人员信息

### 指标报告

打开 **Metrics**（`/admin/metrics`，仅限管理员）可将某时间段内的[生命周期指标](../API.md#audit-and-metrics)与您的基线数据进行对比。可选择统计周期（最近 7、30 或 90 天，或自定义起止日期，默认最近 30 天）。指标表按领域分组（申请到授予、审批到授予、有效授权、审批人覆盖、回收、按周漂移、权限目录、导入、人工操作步骤）。**After** 列展示所选周期的实际指标，可在 **Before** 列填入基线数值。基线数据会保存在页面 URL 中以便作为链接分享，点击 **Download CSV** 可将报告保存为文件。

脚本也可使用已认证的管理员会话 Cookie（通过面板登录后保存，如 `-b cookies.txt`）通过 HTTP 获取同一报告。`GET /api/metrics/report` 返回指定时间段（`from` 与 `to` 可为 `YYYY-MM-DD` 或 ISO 8601 时间戳，默认最近 30 天）的汇总生命周期指标；传入 `format=csv` 可下载 `metric,before,after` 格式 CSV，并可通过可选参数 `baseline.<metric>=<number>` 填充 `before` 列：

```sh
curl -fsS -b cookies.txt \
  "https://dopusk.example.com/api/metrics/report?from=2026-11-01&to=2026-11-30&format=csv&baseline.manualStepsPerRequest=3" \
  -o metrics-report.csv
```

省略 `format=csv`（或指定 `format=json`）则返回 JSON 数据。完整的 `<metric>` 名称列表见 [API.md](../API.md#audit-and-metrics)。

### 编辑人员信息

在人员详情页（`/people/:id`）中，管理员点击 **Edit** 可打开 **Edit person** 对话框，编辑 **Full name**（必填）、**Title** 与 **Department**。**Save** 仅提交发生变更的字段；清空 **Title** 或 **Department** 会清除对应字段值，每次修改均会写入 `person.updated` 审计事件。除已被合并至其他人员的记录外，所有人员卡片（包括管理员本人卡片、已禁用人员以及正在离职回收的人员）均可使用该对话框。请注意，若手动修改的姓名与身份账号不一致，下一次[从身份账号同步人员资料](#从身份账号同步人员资料)时会再次将其覆盖。

同一更新操作也可通过 HTTP 调用 `PATCH /api/admin/people/:id` 完成，支持 `fullName`、`title` 或 `team`（传入 `null` 可清空 `title` 与 `team`）：

```sh
curl -fsS -X PATCH -b cookies.txt \
  -H "Content-Type: application/json" \
  -d '{"fullName":"Elena Sokolova","title":"Lead Engineer","team":"Platform"}' \
  "https://dopusk.example.com/api/admin/people/42"
```

### 从身份账号同步人员资料

在登录系统（`auth.identitySystem`）每次刷新快照后，以及每次通过绑定到 `auth.identitySystem` 的提供方进行 OIDC 登录时，`dopusk` 会将该系统中已关联账号的每位人员的资料同步为账号当前信息：

- **邮箱：** 已确认的邮箱地址（登录时遵循 `provider.emailTrust`）会替换原有地址，并在登录时保持 `auth_user.email` / `/api/me` 同步。未验证或空邮箱会被忽略：保留人员当前邮箱、不会提升 `email_verified`，也不会用其匹配任何人员。若该邮箱已被其他员工或外部访客占用，则跳过更新，快照或登录仍正常完成；如需修复重复占用，可参照[合并两名人员](#合并两名人员)。若新邮箱始终未同步，请检查身份提供方中的邮箱是否已标记为已验证。
- **全名：** 根据账号的名与姓（登录时取 `given_name` 与 `family_name`，两者皆缺失时回退至标准化后的 `name`）按连接配置的 `nameFormat` 拼接（默认为 `lastFirst`，即“Ivanova Anna”；`firstLast` 则为“Anna Ivanova”）。若账号本身无姓名信息，则保留人员现有姓名不变。通过 `PATCH /api/admin/people/:id` 手工修改的姓名若与拼接结果不同，会在下次快照或登录时被覆盖。
- **职位与部门：** 仅在当前值为空时从快照自动填充。
- 已禁用或已合并的人员不会同步变更。在登录系统中没有账号的人员保留其创建时设置的资料；通过次要 OIDC 提供方登录不会修改人员资料。

每次资料变更均由 `system` 执行者记录一条 `person.updated` 审计事件，携带 `source: identity_account`（来自快照）或 `source: oidc_sign_in`（来自 OIDC 登录）以及变更字段的 `before`/`after` 值。未产生任何字段变化的快照或登录不会写入审计事件。

> [!WARNING]
> 升级后的首次快照刷新会将所有“已关联且处于启用状态、但存储姓名与按 `nameFormat` 拼接的姓名不一致”的人员重命名（例如此前导入创建了“Anna Ivanova”，而连接配置使用默认的 `lastFirst`）。请在升级前将登录系统的 `nameFormat` 调整为您现有姓名所用的顺序，并在首次快照后检查 `person.updated` 审计事件。已禁用人员的姓名保持不变。

## 数据库备份与恢复

任何生产或试点部署**必须**配置每日自动 **PostgreSQL 备份**，并在上线前完成**至少一次经过验证的恢复演练**。

从备份恢复时，请严格遵循 [INSTALL.md](./INSTALL.md#运维操作) 中的安全恢复流程：先设置 `DOPUSK_RECONCILE_CEILING=observe` 与 `worker.replicas: 0`，在仅运行 `api` 的状态下检查排队中的 `outbox_task` 任务与已到期的授权，随后启动 `worker`、审查权限漂移，并在全部漂移处理完毕后再移除全局限制。

## 校验审计日志

请使用与 `dopusk migrate` 相同的配置及 Schema 拥有者数据库凭据运行校验（需已应用 `007_audit_hash_chain` 迁移）：

```sh
dopusk audit verify
```

校验会读取审计日志及已保存链头的一致性快照。哈希链完整时退出码为 `0`；若链条断裂，会向 stderr 打印一条 `audit_event` ID 并以退出码 `1` 退出；若存在单个缺失事件，则会报告缺失的事件 ID。请将报告的 ID 与结构化审计日志及备份进行比对。能够同时篡改日志表与已保存链头的攻击者可以替换整条哈希链，因此务必另行留存外部日志与备份。

[//]: # (dopusk-en-source: cd62d5996e7f52c61f4bbe8bce1f328c2f0e8814cee0200a6c0f560f611198d5)
