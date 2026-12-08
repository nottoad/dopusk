export const drift = {
  // Reconciliation & drift (/drift)
  "drift.title": "Reconciliation",
  "drift.lead": "Reconciliation runs and drift between dopusk and target systems.",
  "drift.summary.unit": "open drift",
  "drift.summary.aria": "Open drift summary",
  "drift.summary.extra": "extra",
  "drift.summary.missing": "missing",
  "drift.summary.object": "group settings",
  "drift.summary.account": "account state",
  "drift.summary.directRole": "direct roles",
  "drift.tabs.aria": "Reconciliation views",
  "drift.tabs.drift": "Drift",
  "drift.tabs.closed": "Closed",
  "drift.tabs.runs": "Runs",

  "drift.banner.globalObserve":
    "Reconciliation is limited: all systems are in observe mode. Drift is recorded, no automatic enforcement. It can only be cleared in the installation configuration.",
  "drift.banner.globalOff":
    "Reconciliation is off for all systems. Drift is not recorded. It can only be cleared in the installation configuration.",

  "drift.systems.title": "Mode by system",
  "drift.systems.subtitle": "ceiling for all access in the system",
  "drift.systems.empty": "No systems configured for reconciliation.",
  "drift.systems.errorTitle": "Couldn’t load reconciliation summary",
  "drift.systems.ceilingObserve":
    "{system}: all of {system} is in observe mode — automatic enforcement is off",
  "drift.systems.ceilingOff": "Reconciliation is off",
  "drift.systems.modeObserve":
    "dopusk records drift. Requests, revocation, expiry and offboarding still run.",
  "drift.systems.modeEnforce":
    "Enforce: extra access is removed, missing access is granted again automatically",
  "drift.systems.lastRun": "Last run: {time}",
  "drift.systems.noRuns": "No runs yet",
  "drift.systems.runFailed": "Run failed",
  "drift.systems.runRunning": "Run in progress",
  "drift.systems.noDrift": "No drift",
  "drift.systems.openOne": "{count} drift item",
  "drift.systems.openFew": "{count} drift items",
  "drift.systems.openOther": "{count} drift items",
  "drift.systems.defaultRoleCatalogWarning":
    "{system}: the realm default role includes catalog roles ({roles}). New users receive them outside dopusk — remove them from the default role in {system}.",

  "drift.searchPlaceholder": "Access, account or person",
  "drift.searchAria": "Search drift items and runs",
  "drift.filterSystemAria": "Filter by system",
  "drift.filterAllSystems": "All systems",
  "drift.filterKindAria": "Filter by drift kind",
  "drift.filterAllManagement": "Any management mode",
  "drift.filterAllKinds": "All",
  "drift.filterExtra": "Extra",
  "drift.filterMissing": "Missing",
  "drift.filterObject": "Group settings",
  "drift.filterAccount": "Account state",
  "drift.filterDirectRole": "Direct roles",

  "drift.col.access": "Access",
  "drift.col.mode": "Effective mode",
  "drift.col.account": "Account & person",
  "drift.col.kind": "Kind",
  "drift.col.detected": "Detected",
  "drift.col.resolution": "Resolution",
  "drift.col.actions": "Actions",

  "drift.kind.extra": "extra",
  "drift.kind.missing": "missing",
  "drift.kind.object": "group settings",
  "drift.kind.account": "account state",
  "drift.kind.direct_role": "direct roles",
  "drift.kind.differentLevel": "different level",
  "drift.directRoles.catalog": "Catalog roles: {roles}",
  "drift.directRoles.viaComposite": "Via composite {role}: {catalogRoles}",
  "drift.note.noSuchAccess": "no such access in dopusk",
  "drift.note.accountDisabledInSystem": "Account disabled in {system}",
  "drift.note.accountEnabledOutside": "Account enabled outside dopusk",
  "drift.note.accountActionUnsupported": "Change account state in {system} manually",
  "drift.nextRun.enableAccount": "will be enabled on the next run",
  "drift.nextRun.disableAccount": "will be disabled on the next run",
  "drift.nextRun.account": "will be enforced on the next run",
  "drift.unlinkedAccount": "Unlinked account",
  "drift.unlinkedHint": "link it to a person first",
  "drift.accountState.disabledInSource": "Disabled in {system}",
  "drift.accountState.disabledByDopusk": "Disabled by dopusk",
  "drift.accountState.notInSystem": "Not in system",
  "drift.observeNoAutoRemove": "In observe mode, dopusk does not remove access automatically",
  "drift.ownAccountCaption": "another admin decides",
  "drift.status.inProgress": "In progress",
  "drift.status.notEnforced": "not enforced",
  "drift.fixInCatalog": "Open in catalog",
  "drift.resolvedAt": "Closed: {time}",

  "drift.resolution.enforced": "enforced",
  "drift.resolution.accepted": "accepted",
  "drift.resolution.disappeared": "resolved on its own",
  "drift.resolution.accountEnabled": "account enabled",
  "drift.resolution.accountDisabled": "account disabled",
  "drift.resolution.accountEnforced": "account state enforced",
  "drift.resolution.directRoleRemoved": "direct roles removed",

  "drift.action.accept": "Accept",
  "drift.action.enforce": "Enforce",
  "drift.action.removeAllAccess": "Remove all access ({count})",
  "drift.action.removeAllAccountAccess": "Remove all access",
  "drift.action.grantAgain": "Grant again",
  "drift.action.enableAccount": "Enable account",
  "drift.action.disableAccount": "Disable account",
  "drift.action.link": "Link to person",

  "drift.accept.title": "Accept {access} for {person}?",
  "drift.accept.description":
    "Access {code} stays in {system} for {account}. An imported access record is created in dopusk with default duration. The drift item will be closed.",
  "drift.accept.confirm": "Accept and create access",
  "drift.accept.toast": "Accepted: imported access record created",

  "drift.enforceExtra.title": "Remove {access} from {target}?",
  "drift.enforceExtra.description":
    "Access will be removed in {system} for {account}. dopusk has no such access — if it is needed, the person can send a request.",
  "drift.enforceExtra.confirm": "Remove access",
  "drift.enforceExtra.toast": "Enforced: {resource}",

  "drift.enforceDirectRole.title": "Remove direct roles from {target}?",
  "drift.enforceDirectRole.description":
    "Direct catalog roles will be removed in {system} for {account}. Kept roles and the default role stay.",
  "drift.enforceDirectRole.confirm": "Remove direct roles",
  "drift.enforceDirectRole.toast": "Enforced: {target}",

  "drift.enforceAccount.title": "Remove all extra access for {account}?",
  "drift.enforceAccount.descriptionOne":
    "{count} open extra access item in {system} for {account} will be removed. No link to a person is required.",
  "drift.enforceAccount.descriptionFew":
    "All {count} open extra access items in {system} for {account} will be removed. No link to a person is required.",
  "drift.enforceAccount.descriptionOther":
    "All {count} open extra access items in {system} for {account} will be removed. No link to a person is required.",
  "drift.enforceAccount.toast": "Removal queued for {account} ({count})",

  "drift.removeAccountAccess.title": "Remove all access for {account}?",
  "drift.removeAccountAccess.description":
    "All memberships of {account} in {system} within the snapshot scope will be removed, including access outside the catalog. No link to a person is required.",
  "drift.removeAccountAccess.confirm": "Remove all access",
  "drift.removeAccountAccess.queuedToast": "Removal of all access queued for {account}",
  "drift.removeAccountAccess.toast": "All access removed for {account}",

  "drift.enforceMissing.title": "Grant {access} again for {target}?",
  "drift.enforceMissing.description": "Access will be granted again in {system} for {account}.",
  "drift.enforceMissing.levelNote":
    "{levelText}. Restoring the level may downgrade current access in {system}.",
  "drift.enforceMissing.confirm": "Grant again",
  "drift.enforceMissing.toast": "Granted again: {resource}",
  "drift.enforceObject.title": "Restore group settings for {access}?",
  "drift.enforceObject.description":
    "dopusk will apply catalog roles in {system} and remove extra roles. If the group is missing, dopusk will create it.",
  "drift.enforceObject.toast": "Group settings applied for {resource}",

  "drift.enforceAccountState.enableTitle": "Enable account for {target}?",
  "drift.enforceAccountState.enableDescription": "Account {account} will be enabled in {system}.",
  "drift.enforceAccountState.enableToast": "Account enabled: {account}",
  "drift.enforceAccountState.disableTitle": "Disable account for {target}?",
  "drift.enforceAccountState.disableDescription":
    "Account {account} will be disabled in {system}. The person is already disabled in dopusk.",
  "drift.enforceAccountState.disableToast": "Account disabled: {account}",

  "drift.link.title": "Link account {account} to person",
  "drift.link.description":
    "Only people with the same email ({email}) can be linked to this account.",
  "drift.link.noEmailDescription":
    "This account has no email in the snapshot, so it cannot be linked by email.",
  "drift.link.fieldLabel": "People with the same email",
  "drift.link.noMatchesTitle": "No one to link to",
  "drift.link.noMatchesBody":
    "No person with the email {email} in dopusk. Onboard them or fix the account email in {system}.",
  "drift.link.noEmailBody":
    "Add or fix the account email in {system} and refresh the snapshot, or onboard the person.",
  "drift.link.openOnboarding": "Open onboarding",
  "drift.link.selectError": "Select a person to link",
  "drift.link.confirm": "Link",
  "drift.link.toast": "Account linked to {person}",

  "drift.runs.colSystem": "System",
  "drift.runs.colTime": "Time",
  "drift.runs.colCeiling": "System ceiling",
  "drift.runs.colChecked": "Checked",
  "drift.runs.colExtra": "Extra",
  "drift.runs.colMissing": "Missing",
  "drift.runs.colObject": "Objects",
  "drift.runs.colEnforced": "Enforced",
  "drift.runs.colStatus": "Status",
  "drift.runs.statusDone": "Done",
  "drift.runs.statusRunning": "Running",
  "drift.runs.statusFailed": "Failed",

  "drift.empty.title": "No drift",
  "drift.empty.lastRun": "Last run: {time}, systems checked: {count}.",
  "drift.empty.noRuns": "No reconciliation runs have completed yet.",
  "drift.closedEmpty.title": "No closed drift items",
  "drift.closedEmpty.body": "Accepted, enforced and self-resolved drift items will appear here.",
  "drift.runsEmpty.title": "No runs yet",
  "drift.runsEmpty.body": "Scheduled and manual reconciliation runs will appear here.",
  "drift.errorTitle": "Couldn’t load drift items",
  "drift.runsErrorTitle": "Couldn’t load reconciliation runs",

  "drift.footerCountOne": "{count} item",
  "drift.footerCountFew": "{count} items",
  "drift.footerCountOther": "{count} items",
  "drift.footerCountMore": "{count} items",
  "drift.footerNotePrefix":
    "Extra access: Accept keeps it and creates an imported access record; Enforce removes it. Missing access: Grant again restores it. Access no longer needed? Revoke it on the ",
  "drift.footerPersonLink": "people",
  "drift.footerOr": " or ",
  "drift.footerCatalogLink": "catalog",
  "drift.footerNoteMiddle": " page. Reconciliation mode is set in ",
  "drift.footerCatalogAdminLink": "Catalog management",
  "drift.footerNoteSuffix": ".",
} as const;
