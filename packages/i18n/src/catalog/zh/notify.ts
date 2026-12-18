export const notify = {
  // Channel notifications (docs/WRITING.md, section 3.3 and 4.2)
  "notify.term.perpetual": "长期有效",
  "notify.term.until": "至 {date}",

  "notify.link.openRequest": "打开申请",
  "notify.link.openMyAccess": "打开我的权限",
  "notify.link.openDrift": "打开漂移项",
  "notify.link.openReconciliation": "打开对账",
  "notify.link.openPerson": "打开人员卡片",
  "notify.link.openCatalog": "打开权限目录",
  "notify.link.openUsers": "打开用户",
  "notify.link.openSettings": "打开设置",
  "notify.link.openSystems": "打开系统",
  "notify.link.openSecretRunbook": "打开轮换指南",

  "notify.request.awaiting_approval.title": "申请待审批：{resource}",
  "notify.request.awaiting_approval.body":
    "申请人：{person}，有效期：{term}。第 {step} 步，共 {total} 步。",

  "notify.item.approved.title": "申请项已批准：{resource}",
  "notify.item.approved.body": "审批人：{person}，{date}。授予将自动开始。",

  "notify.item.rejected.title": "申请项已驳回：{resource}",
  "notify.item.rejected.body": "审批人：{person}，{date}。备注：“{comment}”。",

  "notify.grant.active.title": "已授予权限：{resource}",
  "notify.grant.active.body": "接收人：{person}，有效期：{term}。在“我的权限”中查看。",

  "notify.grant.level_change_failed.title": "权限级别变更失败：{resource}",
  "notify.grant.level_change_failed.body": "权限级别保持不变。{reason}。",
  "notify.item.cancelled_grant_revoked.title": "权限变更已撤回：{resource}",
  "notify.item.cancelled_grant_revoked.body": "{reason}。",
  "notify.grant.failed.title": "权限未授予：{resource}",
  "notify.grant.failed.body": "接收人：{person}，{date}：{reason}。{action}。",

  "notify.revoke.failed.title": "权限未回收：{resource}",
  "notify.revoke.failed.body": "持有人：{person}，{date}：{reason}。{action}。",

  "notify.grant.expiry_reminder.title": "权限将在 {days} 后到期：{resource}",
  "notify.grant.expiry_reminder.body":
    "持有人：{person}，将于 {date} 到期。如仍需要此权限，申请延期。",

  "notify.grant.revoked.title": "权限已回收：{resource}",
  "notify.grant.revoked.body": "持有人：{person}，{date}：{reason}。如再次需要此权限，提交新申请。",

  "notify.request.auto_cancelled.title": "申请已撤回：#{request}",
  "notify.request.auto_cancelled.body": "申请人：{person}，{date}：{reason}。{action}。",

  "notify.offboarding.completed.title": "人员已离职回收：{person}",
  "notify.offboarding.completed.body":
    "已于 {date} 完成：已回收权限项：{revokedCount}，失败：{failedCount}。",

  "notify.drift.detected.title": "检测到漂移：{system}",
  "notify.drift.detected.body":
    "{date} 的执行结果：多余权限：{extraCount}，缺失权限：{missingCount}，组设置：{objectCount}，账号：{accountCount}。在对账中审查相关项目。",

  "notify.drift.extra_removed.title": "多余权限已移除：{resource}",
  "notify.drift.extra_removed.body": "{date} 的权限对账移除了 {person} 在 {system} 中的多余权限。",

  "notify.drift.regrant_failed.title": "权限未授予：{resource}",
  "notify.drift.regrant_failed.body":
    "{date} 的权限对账：{reason}（系统：{system}）。该权限保持有效，不会自动重试。{action}。",

  "notify.drift.account_enabled.title": "账号已启用：{person}",
  "notify.drift.account_enabled.body": "{date} 的权限对账启用了 {system} 中的该账号。",

  "notify.drift.account_disabled.title": "账号已禁用：{person}",
  "notify.drift.account_disabled.body": "{date} 的权限对账禁用了 {system} 中的该账号。",

  "notify.drift.account_failed.title": "账号状态未更新：{person}",
  "notify.drift.account_failed.body":
    "{date} 的权限对账：{reason}（系统：{system}）。不会自动重试。{action}。",

  "notify.secret.expiring.title": "密钥将在 {days} 后到期：{system}",
  "notify.secret.expiring.body": "凭据 {credentialName} 将于 {date} 到期。在到期前轮换。",
  "notify.secret.rejected.title": "密钥被拒绝：{system}",
  "notify.secret.rejected.body":
    "系统 {system} 于 {date} 拒绝了 {credentialName}。轮换该凭据后重试。",

  "notify.vpn.device_created.title": "VPN 设备已创建：{resource}",
  "notify.database_password.issued.title": "数据库密码已签发：{system}",
  "notify.database_password.issued.body":
    "已于 {date} 为 {username} 签发密码。如果您没有申请，请联系管理员。",
  "notify.vpn.device_created.body":
    "设备“{deviceName}”已于 {date} 添加。如果不认识该设备，在“我的权限”中将其回收。",

  "notify.vpn.profile_failed.title": "VPN 配置文件未发送：{resource}",
  "notify.vpn.profile_failed.body": "{date} 发送失败：{reason}。{action}。",

  "notify.role.granted.title": "已授予管理员角色：{person}",
  "notify.role.granted.body": "由 {actor} 于 {date} 授予。该角色长期有效；检查“用户与角色”。",

  "notify.role.removed.title": "已移除管理员角色：{person}",
  "notify.role.removed.body": "由 {actor} 于 {date} 移除。如非预期，检查“用户与角色”。",

  "notify.role.first_admin.title": "已创建首位管理员：{person}",
  "notify.role.first_admin.body": "于 {date} 完成引导。再添加一位管理员，以便高权限申请有审批人。",

  "notify.cli.role_changed.title": "已通过 CLI 更改角色：{person}",
  "notify.cli.role_changed.body": "已于 {date} 将角色设为 {role}。检查“用户与角色”。",

  "notify.cli.person_reactivated.title": "已通过 CLI 重新激活人员：{person}",
  "notify.cli.person_reactivated.body":
    "已于 {date} 重新激活。授权记录未恢复。dopusk 会在支持的系统中重新启用由其禁用的账号；在其他系统中，按照运维手册启用。",

  "notify.account.linked.title": "账号已关联到人员：{person}",
  "notify.account.linked.body": "{actor} 于 {date} 关联了 {system} 中的账号 {account}。",

  "notify.account.failed.title": "账号未创建：{person}",
  "notify.account.failed.body": "{date} 在 {system} 中的入职配置：{reason}。{action}。",

  "notify.drift.accepted.title": "漂移已纳管：{resource}",
  "notify.drift.accepted.body":
    "{actor} 于 {date} 纳管了 {person} 的多余权限。已创建一条导入授权记录。",

  "notify.entitlement.apply_failed.title": "资源未应用：{resource}",
  "notify.entitlement.apply_failed.body": "系统 {system}，{date}：{reason}。{action}。",

  "notify.entitlement.roles_changed.title": "群组角色已变更：{resource}",
  "notify.entitlement.roles_changed.body":
    "{actor} 于 {date} 更新了 {system} 中的角色。更改将自动应用。",

  "notify.settings.changed.title": "设置已变更：{actor}",
  "notify.settings.changed.body": "管理规则已于 {date} 更新（变更数：{count}）。检查设置页面。",

  "notify.request.for_recipient.title": "有人为您申请了权限：{resource}",
  "notify.request.for_recipient.body":
    "申请人：{person}，有效期：{term}，{date}。您和对方均不能审批此申请。",

  "notify.item.cancelled_by_requester.title": "申请项已撤回：{resource}",
  "notify.item.cancelled_by_requester.body": "申请 #{request} 已由 {person} 于 {date} 撤回。",

  "notify.item.cancelled_retired.title": "申请项已撤回：{resource}",
  "notify.item.cancelled_retired.body":
    "该权限已于 {date} 停用，无法再申请。申请 #{request}：其他申请项照常进行。",

  "notify.extension.cancelled_retired.title": "延期已撤回：{resource}",
  "notify.extension.cancelled_retired.body":
    "该权限已于 {date} 停用。当前权限保持有效至 {expires}，且无法延期。",

  "notify.extension.cancelled_grant_revoked.title": "延期已撤回：{resource}",
  "notify.extension.cancelled_grant_revoked.body":
    "申请 #{request}（{date}）：{reason}。{action}。",

  "notify.request.submitted.title": "申请已提交：#{request}",
  "notify.request.submitted.body":
    "接收人：{person}，{date}。权限：{resources}。每个申请项作出决定后您都会收到一封邮件。",

  "notify.email.footer": "自动发送：您参与了某项申请或在 dopusk 中持有权限。无需回复。",
} as const;
