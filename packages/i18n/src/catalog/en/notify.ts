export const notify = {
  // Channel notifications (docs/WRITING.md, section 3.3 and 4.2)
  "notify.term.perpetual": "no expiry",
  "notify.term.until": "until {date}",

  "notify.link.openRequest": "Open request",
  "notify.link.openMyAccess": "Open My access",
  "notify.link.openDrift": "Open drift item",
  "notify.link.openReconciliation": "Open reconciliation",
  "notify.link.openPerson": "Open person card",
  "notify.link.openCatalog": "Open catalog",
  "notify.link.openUsers": "Open users",
  "notify.link.openSettings": "Open settings",
  "notify.link.openSystems": "Open systems",
  "notify.link.openSecretRunbook": "Open rotation guide",

  "notify.request.awaiting_approval.title": "Request awaits approval: {resource}",
  "notify.request.awaiting_approval.body":
    "Requester: {person}, duration: {term}. Step {step} of {total}.",

  "notify.item.approved.title": "Item approved: {resource}",
  "notify.item.approved.body": "Approver: {person}, {date}. Granting starts automatically.",

  "notify.item.rejected.title": "Item rejected: {resource}",
  "notify.item.rejected.body": "Approver: {person}, {date}. Comment: “{comment}”.",

  "notify.grant.active.title": "Access granted: {resource}",
  "notify.grant.active.body": "Recipient: {person}, duration: {term}. Check it in My access.",

  "notify.grant.level_change_failed.title": "Access level change failed: {resource}",
  "notify.grant.level_change_failed.body": "The access level stays the same. {reason}.",
  "notify.item.cancelled_grant_revoked.title": "Access change cancelled: {resource}",
  "notify.item.cancelled_grant_revoked.body": "{reason}.",
  "notify.grant.failed.title": "Access not granted: {resource}",
  "notify.grant.failed.body": "Recipient: {person}, {date}: {reason}. {action}.",

  "notify.revoke.failed.title": "Access not revoked: {resource}",
  "notify.revoke.failed.body": "Holder: {person}, {date}: {reason}. {action}.",

  "notify.grant.expiry_reminder.title": "Access expires in {days}: {resource}",
  "notify.grant.expiry_reminder.body":
    "Holder: {person}, expires on {date}. Extend it if the access is still needed.",

  "notify.grant.revoked.title": "Access revoked: {resource}",
  "notify.grant.revoked.body":
    "Holder: {person}, {date}: {reason}. Send a new request if access is needed again.",

  "notify.request.auto_cancelled.title": "Request cancelled: #{request}",
  "notify.request.auto_cancelled.body": "Requester: {person}, {date}: {reason}. {action}.",

  "notify.offboarding.completed.title": "Person offboarded: {person}",
  "notify.offboarding.completed.body":
    "Completed on {date}: revoked access items: {revokedCount}, failed: {failedCount}.",

  "notify.drift.detected.title": "Drift detected: {system}",
  "notify.drift.detected.body":
    "Run on {date}: extra access: {extraCount}, missing access: {missingCount}, group settings: {objectCount}, accounts: {accountCount}. Review items in Reconciliation.",

  "notify.drift.extra_removed.title": "Extra access removed: {resource}",
  "notify.drift.extra_removed.body":
    "Reconciliation on {date} removed extra access for {person} in {system}.",

  "notify.drift.regrant_failed.title": "Access not granted: {resource}",
  "notify.drift.regrant_failed.body":
    "Reconciliation on {date}: {reason} in {system}. The access stays active, there is no automatic retry. {action}.",

  "notify.drift.account_enabled.title": "Account enabled: {person}",
  "notify.drift.account_enabled.body": "Reconciliation on {date} enabled the account in {system}.",

  "notify.drift.account_disabled.title": "Account disabled: {person}",
  "notify.drift.account_disabled.body":
    "Reconciliation on {date} disabled the account in {system}.",

  "notify.drift.account_failed.title": "Account state not updated: {person}",
  "notify.drift.account_failed.body":
    "Reconciliation on {date}: {reason} in {system}. There is no automatic retry. {action}.",

  "notify.secret.expiring.title": "Secret expires in {days}: {system}",
  "notify.secret.expiring.body":
    "Credential {credentialName} expires on {date}. Rotate it before expiry.",

  "notify.secret.rejected.title": "Secret not accepted: {system}",
  "notify.secret.rejected.body":
    "System {system} rejected {credentialName} on {date}. Rotate the credential and retry.",

  "notify.vpn.device_created.title": "VPN device created: {resource}",
  "notify.database_password.issued.title": "Database password issued: {system}",
  "notify.database_password.issued.body":
    "A password for {username} was issued on {date}. If you did not request it, contact an administrator.",
  "notify.vpn.device_created.body":
    "Device “{deviceName}” was added on {date}. If you don’t recognize it, revoke it in My access.",

  "notify.vpn.profile_failed.title": "VPN profile not sent: {resource}",
  "notify.vpn.profile_failed.body": "Delivery failed on {date}: {reason}. {action}.",

  "notify.role.granted.title": "Admin role granted: {person}",
  "notify.role.granted.body":
    "Granted by {actor} on {date}. The role has no expiry; review Users and roles.",

  "notify.role.removed.title": "Admin role removed: {person}",
  "notify.role.removed.body": "Removed by {actor} on {date}. Review Users and roles if unexpected.",

  "notify.role.first_admin.title": "First admin created: {person}",
  "notify.role.first_admin.body":
    "Bootstrapped on {date}. Add a second admin so privileged requests have an approver.",

  "notify.cli.role_changed.title": "Role changed via CLI: {person}",
  "notify.cli.role_changed.body": "Role set to {role} on {date}. Review Users and roles.",

  "notify.cli.person_reactivated.title": "Person reactivated via CLI: {person}",
  "notify.cli.person_reactivated.body":
    "Reactivated on {date}. Grants were not restored. dopusk enables the accounts it disabled where it can; in other systems enable them per the runbook.",

  "notify.account.linked.title": "Account linked to person: {person}",
  "notify.account.linked.body": "{actor} linked account {account} in {system} on {date}.",

  "notify.account.failed.title": "Account not created: {person}",
  "notify.account.failed.body": "Onboarding in {system} on {date}: {reason}. {action}.",

  "notify.drift.accepted.title": "Drift accepted: {resource}",
  "notify.drift.accepted.body":
    "{actor} accepted extra access for {person} on {date}. An imported access record was created.",

  "notify.entitlement.apply_failed.title": "Resource not applied: {resource}",
  "notify.entitlement.apply_failed.body": "System {system}, {date}: {reason}. {action}.",

  "notify.entitlement.roles_changed.title": "Group roles changed: {resource}",
  "notify.entitlement.roles_changed.body":
    "{actor} updated roles in {system} on {date}. Changes apply automatically.",

  "notify.settings.changed.title": "Settings changed: {actor}",
  "notify.settings.changed.body":
    "Admin rules updated on {date} (changes: {count}). Review the Settings page.",

  "notify.request.for_recipient.title": "Access requested for you: {resource}",
  "notify.request.for_recipient.body":
    "Requester: {person}, duration: {term}, {date}. Neither of you can approve this request.",

  "notify.item.cancelled_by_requester.title": "Item cancelled: {resource}",
  "notify.item.cancelled_by_requester.body": "Request #{request} cancelled by {person} on {date}.",

  "notify.item.cancelled_retired.title": "Item cancelled: {resource}",
  "notify.item.cancelled_retired.body":
    "Access retired on {date}, it can no longer be requested. Request #{request}: other items continue as usual.",

  "notify.extension.cancelled_retired.title": "Extension cancelled: {resource}",
  "notify.extension.cancelled_retired.body":
    "Access retired on {date}. The current access stays until {expires} and cannot be extended.",

  "notify.extension.cancelled_grant_revoked.title": "Extension cancelled: {resource}",
  "notify.extension.cancelled_grant_revoked.body":
    "Request #{request} on {date}: {reason}. {action}.",

  "notify.request.submitted.title": "Request submitted: #{request}",
  "notify.request.submitted.body":
    "Recipient: {person}, {date}. Access: {resources}. You get an email on each item decision.",

  "notify.email.footer":
    "Sent automatically: you take part in a request or hold access in dopusk. No reply is needed.",
} as const;
