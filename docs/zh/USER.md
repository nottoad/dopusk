---
title: "使用 dopusk"
description: "登录、申请并跟踪权限、续期或放弃权限，以及以资源负责人身份审批申请。"
---

面向员工与资源负责人的简明使用指南。关于系统管理与权限目录配置，请参阅 [ADMIN.md](./ADMIN.md)。

## 登录与个人设置

通过所在组织的身份提供方（**Sign in with SSO**）登录：`dopusk` 本身不保存任何密码。首次登录时，界面语言取自浏览器（`Accept-Language`）或部署默认设置；可通过侧边栏底部的控件选择界面语言（English、Русский、简体中文、日本語，均以各自语言显示），并选择浅色（Light）、深色（Dark）或跟随系统（System）主题。相关偏好会保存在您的个人资料中，发给您的邮件也使用同一语言。

![登录界面](../screens/en/light/01-login.png)

打开页面顶栏的账号菜单并选择 **My sessions**，即可查看已登录设备、IP 地址、登录时间及会话到期时间。您可以终止单个会话，或在确认后终止除当前会话外的其他全部会话；当前会话会保持有效。

## 首页

**Home**（`/`）会在新标签页中打开工作资源。页面仅展示带有资源链接的有效授权，并将指向同一地址的多个角色合并为一张磁贴。可按资源名称、主机名或目标系统进行搜索，也可点击置顶按钮将常用磁贴固定在当前浏览器中您的账号视图顶部。

当有权限即将到期或有审批需要您处理时，页面顶部会出现 **Now**（当前待办）区块，并直接链接到 **My access** 或 **Approvals** 以便执行下一步操作。不带访问链接的权限可在 **My access** 中查看，申请新权限请前往 **Catalog**。

## 我的权限（My access）

**My access**（`/access`）列出了您当前持有的全部有效权限、授予时间及到期时间。

- **设有到期时间：** `dopusk` 会在权限到期前发送提醒（默认提前 14 天、7 天和 1 天）。点击 **Extend**（或在权限即将到期时打开 **Now** 区块），可在允许的最长期限内选择新的有效期并提交延期申请。提交后，该授权会显示为 **Extension pending**。
- **长期有效（No expiry）：** 无需申请延期。
- **主动放弃权限（Give up access）：** 打开有效权限项右侧的 `⋯` 菜单即可提前交还权限。交还后，该授权记录会移至 **History** 标签页。
- **历史记录（History）：** 展示已回收、已到期及主动放弃的权限及其回收原因。已被回收的权限只能通过提交新申请重新获取。

![我的权限](../screens/en/light/02-my-access.png)

对于包含多个级别的权限项，可在有效授权上申请变更级别。普通持有人申请升级或降级均需经过审批。目标系统确认变更后，`dopusk` 会记录新的权限级别。若授权在变更生效前到期，`dopusk` 会自动取消该级别变更，结果可在申请历史中查看。

权限到期后，`dopusk` 会在 **My access** 中关闭该授权记录。在 `observe`（仅观察）模式下，目标系统中的权限仍可能继续保留；如需移除，请联系资源负责人或管理员处理。

如果 **My access** 中显示 **Also granted via** 标签，说明您持有的另一条授权在当前级别和完整有效期内已覆盖该权限项。

### 接受 GitHub 邀请

当 GitHub 为已授予的组织或团队权限发送邀请时，请使用与 `dopusk` 关联的 GitHub 账号登录并接受邀请。在您尚未接受邀请期间，该授权可能已在 **My access** 中显示为生效状态。

### 登录 Kubernetes 集群

1. 向管理员获取集群的 kubeconfig 及登录说明。切换到授权记录中注明的集群 context，并使用与 `dopusk` 相同的组织账号登录。
2. 在该 context 下执行 [`kubectl auth whoami`](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_auth/kubectl_auth_whoami/)，将输出中的用户名与 **My access** 中该有效授权的 **Cluster username** 字段进行比对。
3. 如果两者不一致，请检查当前选中的 context 以及用于登录的账号。

### 通过 SSH 连接

1. 在 **Catalog** 中申请所需主机组与本地账号的 SSH 权限。
2. 审批通过后，在 **My access** 中打开生效的 SSH 授权并申请 SSH 证书。粘贴您的 OpenSSH 公钥（例如 `~/.ssh/id_ed25519.pub` 的内容），并将对应的私钥妥善保存在本地电脑中。
3. 将签发的证书保存为 `~/.ssh/dopusk-cert.pub`。检查证书有效期与允许的 principals 后，使用管理员提供的账号和主机地址进行连接：

   ```sh
   ssh-keygen -L -f ~/.ssh/dopusk-cert.pub
   ssh -l deploy -i ~/.ssh/id_ed25519 -o CertificateFile=~/.ssh/dopusk-cert.pub web.example.com
   ```

当前证书到期后，可再次申请新证书。证书有效期受系统配置的证书时长限制，且不超过所使用授权中最早的到期时间。主动放弃权限会立即停止新证书的签发；已签发的证书在其显示的有效期内仍可用于发起会话。

如需向生效的 WireGuard、AmneziaWG 或 OpenVPN 授权添加设备，请打开其 `⋯` 菜单并选择 **VPN profile**。

- 在支持 ML-KEM-768 的浏览器中，可使用 **Download to this device or phone**（WireGuard 与 AmneziaWG）或 **Download to this device**（OpenVPN）。输入设备名称并点击 **Prepare profile**，在配置文件准备就绪前不要关闭弹窗。对于 WireGuard 与 AmneziaWG，可点击 **Download .conf** 并导入 VPN 应用，或点击 **Show QR** 后使用手机端应用扫码导入；对于 OpenVPN，点击 **Download .ovpn** 并导入 OpenVPN 客户端（OpenVPN 仅提供配置文件，不提供二维码）。
- **Send by email** 会将配置文件发送至您人员卡片上登记的邮箱。

下载的配置文件仅展示一次。请在关闭弹窗前保存文件（或扫描 WireGuard / AmneziaWG 二维码）。请妥善保管配置文件和二维码，勿与他人共享，每个配置文件仅用于一台设备。

**VPN profile** 弹窗还会列出该授权下当前生效的设备。如需回收遗失或不再使用的设备，请点击对应设备旁的 **Revoke** 并确认 **Revoke device**。VPN 网关更新后该设备即会失去访问权限，如有需要可重新签发配置文件。管理员也可在人员详情页（`/people/:id`）查看并回收成员的 VPN 设备。

## 申请权限

打开 **Catalog**（`/catalog`）浏览已接入系统中的可申请权限项。点击权限项名称可打开权限卡片，查看属性、负责人以及（在可见性允许时）当前持有人列表。

权限项可以归属于某个应用。权限目录会按应用名称归类展示这些权限项，**Application** 筛选器会显示某个应用下的权限项，权限卡片也会注明该权限项所属的应用。

负责人和管理员可在 **Relationships** 中查看权限项之间的包含关系链路。管理员还可在该页面基于命名模式或手动规则添加、移除或恢复包含关系。GitLab 权限的继承关系遵循 GitLab 群组层级结构。

![权限卡片](../screens/en/light/12-resource-card.png)

提交申请分为三个步骤，在正式发送前，浏览器会为您保留当前草稿：

1. **选择人员与权限（`/catalog`）：** 搜索或按目标系统筛选，在一个或多个权限项上点击 **Add**，随后点击底部选择栏中的 **Continue to request**。在申请清单（cart）中选择 **For me**（为本人申请）或 **For someone else**（为他人申请，需系统设置已启用）。已有直接授权或处于待审批状态的项目会被标记并从本次提交中排除。当您有权查看其他权限项的持有人时，页面会通过 **Already granted via** 提示已覆盖该权限的另一项；若所需级别可用，您仍可单独申请一条独立授权。

![权限目录与申请清单](../screens/en/light/03-catalog.png)

2. **有效期与申请理由（`/requests/new`）：** 设置有效期（通过快捷选项或 **Until date**，不超过该权限项允许的上限；长期有效权限不显示有效期输入），并按要求填写申请理由。如果可见的已有覆盖权限在所申请的整个期限内均已达到申请级别，则单独申请时必须填写申请理由。对于 GitLab，可选择继承的权限级别或更高一级。

![申请第二步：有效期与申请理由](../screens/en/light/04-request-new.png)

3. **确认提交（`/requests/new/review`）：** 核对接收人、申请项、审批人及申请理由，确认无误后点击 **Send request**。

![申请第三步：确认提交](../screens/en/light/05-request-review.png)

## 跟踪与撤回申请

当所有项目均已结束且至少一项失败时，申请人、接收人或管理员可以填写必需的备注并归档申请。选择**已归档申请**可再次找到它；详情、审批决定和审计记录仍然保留。重新启动处理的重试会将申请移回工作列表。

打开 **Requests**（`/requests`），可在 **Sent by me**（我发起的）、**For me**（为我申请的）和 **All**（全部，他人申请的可见性取决于系统设置）视图中查看申请状态。

![申请列表](../screens/en/light/06-requests.png)

点开一条申请（`/requests/:id`），即可查看每个申请项的申请进度：已提交（submitted）-> 等待审批（awaiting approval，第 1 步或第 2 步）-> 已批准或已驳回（附审批意见）-> 正在授予（granting）-> 已授予（granted）。

- 在申请尚未作出审批决定前，申请人可点击 **Cancel request** 撤回整条申请（或对单个尚未决定的申请项点击 **Cancel item**）。
- 如果是他人为您提交的申请，仅原申请人可在审批前撤回待审批申请；一旦授予生效，您可在 **My access** 中通过 **Give up access** 主动放弃该权限。
- 对于已被驳回的申请项，点击 **Request again** 即可将该权限项重新加入申请清单。

![申请详情与进度](../screens/en/light/07-request-detail.png)

## 人员

打开 **People**（`/people`），可按姓名或登录账号搜索员工与外部访客（已执行离职回收的人员默认隐藏）。

![人员目录](../screens/en/light/09-people.png)

打开人员详情页（`/people/:id`），可查看该人员的详细信息、其负责的资源，以及（取决于可见性设置）其有效授权与申请历史。您始终可以查看自己的完整人员页面。当系统允许为他人申请权限时，可在某位成员的详情页点击 **Request access**，系统会以该成员作为预选接收人打开权限目录。

![人员详情页](../screens/en/light/10-person-detail.png)

## 资源负责人指南

如果您负责某个目标系统或特定权限项，导航栏中会出现 **Approvals**，且 **Catalog** 会新增 **My resources** 标签页（`/catalog?tab=manage`），以只读方式列出您负责的所有权限。打开 **Approvals**（`/approvals`）即可批准或驳回待审批申请项（驳回必须填写原因）。对于人工审批，只有申请人与接收人之外的合资格人员才能作出审批决定。若管理员启用了“负责人申请自动审批”，当您为他人申请自己负责的标准（standard）权限时，`dopusk` 可自动记录第一步批准。高权限（privileged）授权与升级申请由管理员负责审批。

![审批队列](../screens/en/light/08-approvals.png)

资源负责人可以直接发起权限回收或降级操作，包括对本人持有的权限执行该操作。如果持有人是该资源的另一位负责人，则变更必须由管理员或第三位负责人审批（高权限类别同样适用）。管理员可直接发起上述变更。

[//]: # (dopusk-en-source: 2e7c21801f3dc10e186e875d51c95643d3c8c4a33895121e32476893c310da8e)
