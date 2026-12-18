type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";

export type RouteAccess =
  | "public"
  | "authenticated"
  | "visibility"
  | "request_visibility"
  | "owner_or_admin"
  | "admin"
  | "requester"
  | "approver"
  | "holder_or_owner_or_admin"
  | "holder_or_admin"
  | "holder"
  | "requester_or_admin";

export interface RouteMeta {
  readonly method: RouteMethod;
  readonly path: string;
  readonly access: RouteAccess;
  readonly caller: string;
}

export const ROUTES = {
  "probes.healthz": {
    method: "GET",
    path: "/healthz",
    access: "public",
    caller: "public",
  },
  "probes.readyz": {
    method: "GET",
    path: "/readyz",
    access: "public",
    caller: "public",
  },
  "auth.providers": {
    method: "GET",
    path: "/api/auth/providers",
    access: "public",
    caller: "public",
  },
  "auth.redeemLoginLink": {
    method: "POST",
    path: "/api/auth/login-link",
    access: "public",
    caller: "public",
  },
  "auth.handler": {
    method: "*",
    path: "/api/auth/*",
    access: "public",
    caller: "public",
  },
  "me.get": {
    method: "GET",
    path: "/api/me",
    access: "authenticated",
    caller: "all",
  },
  "me.update": {
    method: "PATCH",
    path: "/api/me",
    access: "authenticated",
    caller: "all",
  },
  "me.sessions": {
    method: "GET",
    path: "/api/me/sessions",
    access: "authenticated",
    caller: "all",
  },
  "me.revokeSession": {
    method: "POST",
    path: "/api/me/sessions/:id/revoke",
    access: "authenticated",
    caller: "all",
  },
  "me.revokeOtherSessions": {
    method: "POST",
    path: "/api/me/sessions/revoke-others",
    access: "authenticated",
    caller: "all",
  },
  "me.signInMethods": {
    method: "GET",
    path: "/api/me/sign-in-methods",
    access: "authenticated",
    caller: "all",
  },
  "me.connectSignInMethod": {
    method: "POST",
    path: "/api/me/sign-in-methods/:providerId/connect",
    access: "authenticated",
    caller: "all",
  },
  "me.unlinkSignInMethod": {
    method: "DELETE",
    path: "/api/me/sign-in-methods/:id",
    access: "authenticated",
    caller: "all",
  },
  "me.agentCredentials": {
    method: "GET",
    path: "/api/me/agent-credentials",
    access: "authenticated",
    caller: "all",
  },
  "me.createAgentCredential": {
    method: "POST",
    path: "/api/me/agent-credentials",
    access: "authenticated",
    caller: "all",
  },
  "me.revokeAgentCredential": {
    method: "DELETE",
    path: "/api/me/agent-credentials/:id",
    access: "authenticated",
    caller: "all",
  },
  "me.serviceIdentities": {
    method: "GET",
    path: "/api/me/service-identities",
    access: "authenticated",
    caller: "all",
  },
  "me.createServiceIdentity": {
    method: "POST",
    path: "/api/me/service-identities",
    access: "authenticated",
    caller: "all",
  },
  "me.retireServiceIdentity": {
    method: "POST",
    path: "/api/me/service-identities/:id/retire",
    access: "authenticated",
    caller: "all",
  },
  "tasks.get": {
    method: "GET",
    path: "/api/tasks/:id",
    access: "requester_or_admin",
    caller: "requester, admin",
  },
  "ssh.create": {
    method: "POST",
    path: "/api/ssh/certificates",
    access: "authenticated",
    caller: "all",
  },
  "ssh.list": {
    method: "GET",
    path: "/api/ssh/certificates",
    access: "authenticated",
    caller: "all",
  },

  "catalog.list": {
    method: "GET",
    path: "/api/catalog",
    access: "authenticated",
    caller: "all",
  },
  "catalog.tags": {
    method: "GET",
    path: "/api/catalog/tags",
    access: "authenticated",
    caller: "all",
  },
  "catalog.applications": {
    method: "GET",
    path: "/api/catalog/applications",
    access: "authenticated",
    caller: "all",
  },
  "catalogBundles.list": {
    method: "GET",
    path: "/api/catalog/bundles",
    access: "authenticated",
    caller: "all",
  },
  "catalogBundles.get": {
    method: "GET",
    path: "/api/catalog/bundles/:id",
    access: "authenticated",
    caller: "all",
  },
  "catalog.get": {
    method: "GET",
    path: "/api/catalog/:id",
    access: "authenticated",
    caller: "all",
  },
  "entitlements.holders": {
    method: "GET",
    path: "/api/entitlements/:id/holders",
    access: "visibility",
    caller: "visibility",
  },
  "adminCatalog.list": {
    method: "GET",
    path: "/api/admin/catalog",
    access: "owner_or_admin",
    caller: "admin, owner",
  },
  "adminCatalog.tags": {
    method: "GET",
    path: "/api/admin/catalog/tags",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.get": {
    method: "GET",
    path: "/api/admin/entitlements/:id",
    access: "owner_or_admin",
    caller: "admin, owner",
  },
  "adminEntitlements.create": {
    method: "POST",
    path: "/api/admin/entitlements",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.update": {
    method: "PATCH",
    path: "/api/admin/entitlements/:id",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.retire": {
    method: "POST",
    path: "/api/admin/entitlements/:id/retire",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.restore": {
    method: "POST",
    path: "/api/admin/entitlements/:id/restore",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.delete": {
    method: "DELETE",
    path: "/api/admin/entitlements/:id",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.apply": {
    method: "POST",
    path: "/api/admin/entitlements/:id/apply",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.setOwners": {
    method: "PUT",
    path: "/api/admin/entitlements/:id/owners",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.setCovers": {
    method: "PUT",
    path: "/api/admin/entitlements/:id/covers",
    access: "admin",
    caller: "admin",
  },
  "applications.list": {
    method: "GET",
    path: "/api/admin/applications",
    access: "admin",
    caller: "admin",
  },
  "applications.match": {
    method: "GET",
    path: "/api/admin/applications/match",
    access: "admin",
    caller: "admin",
  },
  "applications.create": {
    method: "POST",
    path: "/api/admin/applications",
    access: "admin",
    caller: "admin",
  },
  "applications.get": {
    method: "GET",
    path: "/api/admin/applications/:id",
    access: "admin",
    caller: "admin",
  },
  "applications.update": {
    method: "PATCH",
    path: "/api/admin/applications/:id",
    access: "admin",
    caller: "admin",
  },
  "applications.assign": {
    method: "POST",
    path: "/api/admin/applications/assign",
    access: "admin",
    caller: "admin",
  },
  "adminEntitlements.setApplication": {
    method: "PUT",
    path: "/api/admin/entitlements/:id/application",
    access: "admin",
    caller: "admin",
  },
  "applications.delete": {
    method: "DELETE",
    path: "/api/admin/applications/:id",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.list": {
    method: "GET",
    path: "/api/admin/bundles",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.get": {
    method: "GET",
    path: "/api/admin/bundles/:id",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.create": {
    method: "POST",
    path: "/api/admin/bundles",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.update": {
    method: "PATCH",
    path: "/api/admin/bundles/:id",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.retire": {
    method: "POST",
    path: "/api/admin/bundles/:id/retire",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.restore": {
    method: "POST",
    path: "/api/admin/bundles/:id/restore",
    access: "admin",
    caller: "admin",
  },
  "adminBundles.delete": {
    method: "DELETE",
    path: "/api/admin/bundles/:id",
    access: "admin",
    caller: "admin",
  },
  "adminSystems.setOwners": {
    method: "PUT",
    path: "/api/admin/systems/:code/owners",
    access: "admin",
    caller: "admin",
  },
  "systems.list": {
    method: "GET",
    path: "/api/systems",
    access: "authenticated",
    caller: "all",
  },
  "systems.icon": {
    method: "GET",
    path: "/api/systems/:code/icon",
    access: "authenticated",
    caller: "all",
  },
  "systems.sshCa": {
    method: "GET",
    path: "/api/systems/:code/ssh-ca",
    access: "admin",
    caller: "admin",
  },

  "requests.create": {
    method: "POST",
    path: "/api/requests",
    access: "authenticated",
    caller: "all; for others per setting",
  },
  "bundleRequests.create": {
    method: "POST",
    path: "/api/bundle-requests",
    access: "authenticated",
    caller: "all; for others per setting",
  },
  "requests.list": {
    method: "GET",
    path: "/api/requests",
    access: "request_visibility",
    caller: "all (mine); others per request visibility",
  },
  "requests.get": {
    method: "GET",
    path: "/api/requests/:id",
    access: "request_visibility",
    caller: "request visibility (participant and admin always)",
  },
  "requests.cancel": {
    method: "POST",
    path: "/api/requests/:id/cancel",
    access: "requester",
    caller: "author",
  },
  "requests.archive": {
    method: "POST",
    path: "/api/requests/:id/archive",
    access: "request_visibility",
    caller: "author, beneficiary, admin",
  },
  "requests.offboardingRetry": {
    method: "POST",
    path: "/api/requests/:id/offboarding/retry",
    access: "admin",
    caller: "admin",
  },
  "requestItems.cancel": {
    method: "POST",
    path: "/api/request-items/:id/cancel",
    access: "requester",
    caller: "author (before decision on item)",
  },
  "approvals.list": {
    method: "GET",
    path: "/api/approvals",
    access: "owner_or_admin",
    caller: "owner, admin",
  },
  "approvals.decided": {
    method: "GET",
    path: "/api/approvals/decided",
    access: "owner_or_admin",
    caller: "owner, admin",
  },
  "requestItems.decision": {
    method: "POST",
    path: "/api/request-items/:id/decision",
    access: "approver",
    caller: "current step approver (not author, not beneficiary, not prior step)",
  },
  "recertificationTasks.list": {
    method: "GET",
    path: "/api/recertification/tasks",
    access: "authenticated",
    caller: "all",
  },
  "recertificationItems.decide": {
    method: "POST",
    path: "/api/recertification/items/:id/decide",
    access: "owner_or_admin",
    caller: "owner, admin",
  },
  "recertificationCampaigns.list": {
    method: "GET",
    path: "/api/recertification/campaigns",
    access: "admin",
    caller: "admin",
  },
  "recertificationCampaigns.create": {
    method: "POST",
    path: "/api/recertification/campaigns",
    access: "admin",
    caller: "admin",
  },
  "recertificationCampaigns.cancel": {
    method: "POST",
    path: "/api/recertification/campaigns/:id/cancel",
    access: "admin",
    caller: "admin",
  },

  "grants.mine": {
    method: "GET",
    path: "/api/grants/mine",
    access: "authenticated",
    caller: "all",
  },
  "grants.revoke": {
    method: "POST",
    path: "/api/grants/:id/revoke",
    access: "holder_or_owner_or_admin",
    caller: "admin, owner, holder",
  },
  "grants.changeLevel": {
    method: "POST",
    path: "/api/grants/:id/level",
    access: "holder_or_owner_or_admin",
    caller: "admin, owner, holder",
  },
  "grants.extend": {
    method: "POST",
    path: "/api/grants/:id/extend",
    access: "holder",
    caller: "holder of term grant",
  },
  "grants.retry": {
    method: "POST",
    path: "/api/grants/:id/retry",
    access: "admin",
    caller: "admin",
  },
  "grants.close": {
    method: "POST",
    path: "/api/grants/:id/close",
    access: "admin",
    caller: "admin",
  },
  "bundleGrants.mine": {
    method: "GET",
    path: "/api/bundle-grants/mine",
    access: "authenticated",
    caller: "all",
  },
  "bundleGrants.get": {
    method: "GET",
    path: "/api/bundle-grants/:id",
    access: "holder_or_admin",
    caller: "holder, admin; others per access visibility",
  },
  "bundleGrants.revoke": {
    method: "POST",
    path: "/api/bundle-grants/:id/revoke",
    access: "holder_or_admin",
    caller: "holder, admin",
  },
  "bundleGrants.extend": {
    method: "POST",
    path: "/api/bundle-grants/:id/extend",
    access: "holder",
    caller: "holder",
  },
  "vpn.sendProfile": {
    method: "POST",
    path: "/api/grants/:id/vpn-profile",
    access: "holder_or_admin",
    caller: "holder, admin",
  },
  "vpn.pickupProfile": {
    method: "POST",
    path: "/api/vpn/devices/:id/pickup",
    access: "holder",
    caller: "holder",
  },
  "vpn.grantDevices": {
    method: "GET",
    path: "/api/grants/:id/devices",
    access: "holder_or_admin",
    caller: "holder, admin",
  },
  "vpn.personDevices": {
    method: "GET",
    path: "/api/people/:id/vpn-devices",
    access: "admin",
    caller: "admin",
  },
  "vpn.revokeDevice": {
    method: "DELETE",
    path: "/api/vpn/devices/:id",
    access: "holder_or_admin",
    caller: "holder, admin",
  },
  "databasePassword.order": {
    method: "POST",
    path: "/api/grants/:id/database-password",
    access: "holder",
    caller: "holder",
  },
  "databasePassword.pickup": {
    method: "POST",
    path: "/api/database-passwords/:id/pickup",
    access: "holder",
    caller: "holder",
  },
  "serviceCredentials.issue": {
    method: "POST",
    path: "/api/grants/:id/credential",
    access: "holder",
    caller: "service identity owner",
  },
  "serviceCredentials.pickup": {
    method: "POST",
    path: "/api/service-credentials/:id/pickup",
    access: "holder",
    caller: "service identity owner",
  },
  "serviceCredentials.list": {
    method: "GET",
    path: "/api/grants/:id/credentials",
    access: "holder_or_admin",
    caller: "service identity owner, admin",
  },

  "people.list": {
    method: "GET",
    path: "/api/people",
    access: "authenticated",
    caller: "all",
  },
  "people.duplicates": {
    method: "GET",
    path: "/api/people/duplicates",
    access: "admin",
    caller: "admin",
  },
  "people.reactivate": {
    method: "POST",
    path: "/api/people/:id/reactivate",
    access: "admin",
    caller: "admin (not self)",
  },
  "people.mergePreview": {
    method: "GET",
    path: "/api/people/:id/merge-preview",
    access: "admin",
    caller: "admin (not self)",
  },
  "people.merge": {
    method: "POST",
    path: "/api/people/:id/merge",
    access: "admin",
    caller: "admin (not self)",
  },
  "adminPeople.update": {
    method: "PATCH",
    path: "/api/admin/people/:id",
    access: "admin",
    caller: "admin",
  },
  "people.get": {
    method: "GET",
    path: "/api/people/:id",
    access: "authenticated",
    caller: "all (grants/history per visibility settings; self and admin always)",
  },
  "people.signInMethods": {
    method: "GET",
    path: "/api/people/:id/sign-in-methods",
    access: "admin",
    caller: "admin",
  },
  "people.unlinkSignInMethod": {
    method: "DELETE",
    path: "/api/people/:id/sign-in-methods/:accountId",
    access: "admin",
    caller: "admin",
  },
  "onboarding.create": {
    method: "POST",
    path: "/api/onboarding",
    access: "admin",
    caller: "admin",
  },
  "onboarding.check": {
    method: "GET",
    path: "/api/onboarding/check",
    access: "admin",
    caller: "admin",
  },
  "onboarding.retryAccount": {
    method: "POST",
    path: "/api/onboarding/:requestId/retry-account",
    access: "admin",
    caller: "admin",
  },
  "people.resendInvite": {
    method: "POST",
    path: "/api/people/:id/resend-invite",
    access: "admin",
    caller: "admin",
  },
  "people.offboard": {
    method: "POST",
    path: "/api/people/:id/offboard",
    access: "admin",
    caller: "admin (not self, not last admin)",
  },
  "people.offboardApprove": {
    method: "POST",
    path: "/api/people/:id/offboard/approve",
    access: "admin",
    caller: "admin (not the initiator, not the person)",
  },
  "people.offboardReject": {
    method: "POST",
    path: "/api/people/:id/offboard/reject",
    access: "admin",
    caller: "admin (not the initiator, not the person)",
  },
  "people.offboardCancel": {
    method: "POST",
    path: "/api/people/:id/offboard/cancel",
    access: "admin",
    caller: "admin (not the person)",
  },
  "people.offboardReschedule": {
    method: "POST",
    path: "/api/people/:id/offboard/reschedule",
    access: "admin",
    caller: "admin (not the person)",
  },
  "people.offboardRetry": {
    method: "POST",
    path: "/api/people/:id/offboard/retry",
    access: "admin",
    caller: "admin",
  },

  "adminAgentCredentials.list": {
    method: "GET",
    path: "/api/admin/agent-credentials",
    access: "admin",
    caller: "admin",
  },
  "adminAgentCredentials.revoke": {
    method: "DELETE",
    path: "/api/admin/agent-credentials/:id",
    access: "admin",
    caller: "admin",
  },
  "adminServiceIdentities.list": {
    method: "GET",
    path: "/api/admin/service-identities",
    access: "admin",
    caller: "admin",
  },
  "adminServiceIdentities.setOwner": {
    method: "PUT",
    path: "/api/admin/service-identities/:id/owner",
    access: "admin",
    caller: "admin",
  },
  "adminServiceIdentities.retire": {
    method: "POST",
    path: "/api/admin/service-identities/:id/retire",
    access: "admin",
    caller: "admin",
  },
  "adminUsers.list": {
    method: "GET",
    path: "/api/admin/users",
    access: "admin",
    caller: "admin",
  },
  "adminUsers.sessions": {
    method: "GET",
    path: "/api/admin/users/:id/sessions",
    access: "admin",
    caller: "admin",
  },
  "adminUsers.grantAdmin": {
    method: "POST",
    path: "/api/admin/users/:id/grant-admin",
    access: "admin",
    caller: "admin (not self)",
  },
  "adminUsers.revokeAdmin": {
    method: "POST",
    path: "/api/admin/users/:id/revoke-admin",
    access: "admin",
    caller: "admin (not self, not last admin)",
  },
  "adminUsers.ban": {
    method: "POST",
    path: "/api/admin/users/:id/ban",
    access: "admin",
    caller: "admin (not self, not last admin)",
  },
  "adminUsers.unban": {
    method: "POST",
    path: "/api/admin/users/:id/unban",
    access: "admin",
    caller: "admin (not self, not last admin)",
  },
  "adminUsers.revokeSessions": {
    method: "POST",
    path: "/api/admin/users/:id/sessions/revoke",
    access: "admin",
    caller: "admin",
  },

  "adminSystems.list": {
    method: "GET",
    path: "/api/admin/systems",
    access: "admin",
    caller: "admin",
  },
  "adminSystems.refresh": {
    method: "POST",
    path: "/api/admin/systems/:code/refresh",
    access: "admin",
    caller: "admin",
  },
  "adminSystems.check": {
    method: "POST",
    path: "/api/admin/systems/:code/check",
    access: "admin",
    caller: "admin",
  },
  "adminSystems.objects": {
    method: "GET",
    path: "/api/admin/systems/:code/objects",
    access: "admin",
    caller: "admin",
  },

  "governance.list": {
    method: "GET",
    path: "/api/admin/governance",
    access: "admin",
    caller: "admin",
  },
  "governance.approve": {
    method: "POST",
    path: "/api/admin/governance/:id/approve",
    access: "admin",
    caller: "second admin",
  },
  "governance.reject": {
    method: "POST",
    path: "/api/admin/governance/:id/reject",
    access: "admin",
    caller: "second admin",
  },
  "governance.cancel": {
    method: "POST",
    path: "/api/admin/governance/:id/cancel",
    access: "admin",
    caller: "admin",
  },

  "adminPanelSystems.list": {
    method: "GET",
    path: "/api/admin/panel-systems",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.create": {
    method: "POST",
    path: "/api/admin/panel-systems",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.get": {
    method: "GET",
    path: "/api/admin/panel-systems/:id",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.update": {
    method: "PATCH",
    path: "/api/admin/panel-systems/:id",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.check": {
    method: "POST",
    path: "/api/admin/panel-systems/:id/check",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.enable": {
    method: "POST",
    path: "/api/admin/panel-systems/:id/enable",
    access: "admin",
    caller: "admin",
  },
  "adminPanelSystems.disable": {
    method: "POST",
    path: "/api/admin/panel-systems/:id/disable",
    access: "admin",
    caller: "admin",
  },

  "import.groupsPreview": {
    method: "GET",
    path: "/api/admin/catalog/import/preview",
    access: "admin",
    caller: "admin",
  },
  "peopleImport.preview": {
    method: "GET",
    path: "/api/admin/people/import/preview",
    access: "admin",
    caller: "admin",
  },
  "peopleImport.apply": {
    method: "POST",
    path: "/api/admin/people/import/apply",
    access: "admin",
    caller: "admin",
  },
  "import.groupsApply": {
    method: "POST",
    path: "/api/admin/catalog/import/apply",
    access: "admin",
    caller: "admin",
  },
  "import.membersPreview": {
    method: "GET",
    path: "/api/admin/catalog/import/members/preview",
    access: "admin",
    caller: "admin",
  },
  "import.membersApply": {
    method: "POST",
    path: "/api/admin/catalog/import/members/apply",
    access: "admin",
    caller: "admin",
  },

  "drift.list": {
    method: "GET",
    path: "/api/drift",
    access: "admin",
    caller: "admin",
  },
  "reconcile.runs": {
    method: "GET",
    path: "/api/reconcile/runs",
    access: "admin",
    caller: "admin",
  },
  "reconcile.summary": {
    method: "GET",
    path: "/api/reconcile/summary",
    access: "admin",
    caller: "admin",
  },
  "drift.accept": {
    method: "POST",
    path: "/api/drift/:id/accept",
    access: "admin",
    caller: "admin (not self)",
  },
  "drift.enforce": {
    method: "POST",
    path: "/api/drift/:id/enforce",
    access: "admin",
    caller: "admin (not self)",
  },
  "drift.enforceAccount": {
    method: "POST",
    path: "/api/drift/accounts/:id/enforce",
    access: "admin",
    caller: "admin (not self)",
  },
  "drift.removeAccountAccess": {
    method: "POST",
    path: "/api/drift/accounts/:id/remove-all-access",
    access: "admin",
    caller: "admin (not self)",
  },
  "externalAccounts.link": {
    method: "POST",
    path: "/api/external-accounts/:id/link",
    access: "admin",
    caller: "admin (not self, matching email)",
  },

  "adminExternalAccounts.lookup": {
    method: "GET",
    path: "/api/admin/external-accounts",
    access: "admin",
    caller: "admin",
  },
  "adminExternalAccounts.link": {
    method: "POST",
    path: "/api/admin/external-accounts/:id/link",
    access: "admin",
    caller: "admin (not self)",
  },
  "adminExternalAccounts.unlink": {
    method: "DELETE",
    path: "/api/admin/external-accounts/:id/link",
    access: "admin",
    caller: "admin (not self)",
  },

  "settings.effective": {
    method: "GET",
    path: "/api/settings/effective",
    access: "authenticated",
    caller: "all",
  },
  "adminSettings.get": {
    method: "GET",
    path: "/api/admin/settings",
    access: "admin",
    caller: "admin",
  },
  "adminSettings.update": {
    method: "PUT",
    path: "/api/admin/settings",
    access: "admin",
    caller: "admin",
  },

  "hierarchy.get": {
    method: "GET",
    path: "/api/admin/hierarchy",
    access: "admin",
    caller: "admin",
  },
  "hierarchy.update": {
    method: "PUT",
    path: "/api/admin/hierarchy",
    access: "admin",
    caller: "admin",
  },
  "hierarchy.preview": {
    method: "POST",
    path: "/api/admin/hierarchy/preview",
    access: "admin",
    caller: "admin",
  },

  "setup.get": {
    method: "GET",
    path: "/api/admin/setup",
    access: "admin",
    caller: "admin",
  },
  "setup.complete": {
    method: "POST",
    path: "/api/admin/setup/complete",
    access: "admin",
    caller: "admin",
  },

  "audit.list": {
    method: "GET",
    path: "/api/audit",
    access: "admin",
    caller: "admin",
  },
  "metrics.report": {
    method: "GET",
    path: "/api/metrics/report",
    access: "admin",
    caller: "admin",
  },
} as const satisfies Record<string, RouteMeta>;

export type RouteKey = keyof typeof ROUTES;
export const ROUTE_KEYS = Object.keys(ROUTES) as RouteKey[];
