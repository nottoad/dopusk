import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { treaty } from "@elysiajs/eden";
import { getResponse, type HttpHandler } from "msw";
import type { z } from "zod";
import {
  type App,
  accountLinkResponseSchema,
  adminAgentCredentialsListResponseSchema,
  adminBundleSchema,
  adminBundlesResponseSchema,
  adminCatalogListResponseSchema,
  adminEntitlementDetailSchema,
  adminServiceIdentitiesListResponseSchema,
  adminSettingsResponseSchema,
  adminSystemsListResponseSchema,
  adminUserSchema,
  adminUsersListResponseSchema,
  applicationDetailSchema,
  applicationListResponseSchema,
  applicationMatchResponseSchema,
  approvalsDecidedResponseSchema,
  approvalsListResponseSchema,
  auditListResponseSchema,
  authProvidersResponseSchema,
  bulkAssignApplicationResponseSchema,
  bundleGrantSchema,
  bundleGrantSummarySchema,
  bundleGrantsMineResponseSchema,
  catalogApplicationsResponseSchema,
  catalogBundleDetailSchema,
  catalogBundlesResponseSchema,
  catalogDetailSchema,
  catalogListResponseSchema,
  catalogTagsResponseSchema,
  completeSetupResponseSchema,
  connectSignInMethodResponseSchema,
  createAgentCredentialResponseSchema,
  databasePasswordPickupResponseSchema,
  decideRecertificationItemResponseSchema,
  deleteApplicationResponseSchema,
  deleteBundleResponseSchema,
  deleteEntitlementResponseSchema,
  driftAcceptResponseSchema,
  driftEnforceAccountResponseSchema,
  driftListResponseSchema,
  effectiveSettingsResponseSchema,
  entitlementHoldersResponseSchema,
  entitlementOwnersResponseSchema,
  errorEnvelopeSchema,
  externalAccountLookupResponseSchema,
  externalAccountSchema,
  governanceListSchema,
  governanceRequestSchema,
  grantServiceCredentialsResponseSchema,
  grantsMineResponseSchema,
  hierarchyPreviewResponseSchema,
  hierarchyResponseSchema,
  importGroupsApplyResponseSchema,
  importGroupsPreviewResponseSchema,
  importMembersApplyResponseSchema,
  importMembersPreviewResponseSchema,
  itemDecisionResponseSchema,
  meResponseSchema,
  metricsReportResponseSchema,
  myAgentCredentialsResponseSchema,
  myServiceIdentitiesResponseSchema,
  mySessionsResponseSchema,
  offboardingPlanSchema,
  offboardRetryResponseSchema,
  onboardingCheckResponseSchema,
  panelSystemSchema,
  panelSystemsListResponseSchema,
  peopleDuplicatesResponseSchema,
  peopleImportApplyResponseSchema,
  peopleImportPreviewResponseSchema,
  peopleListResponseSchema,
  personCardSchema,
  personDirectoryItemSchema,
  personMergePreviewResponseSchema,
  ROUTE_KEYS,
  ROUTES,
  type RouteKey,
  reactivatePersonResponseSchema,
  recertificationCampaignSchema,
  recertificationCampaignsResponseSchema,
  recertificationTasksResponseSchema,
  reconcileRunsResponseSchema,
  reconcileSummaryResponseSchema,
  redeemLoginLinkResponseSchema,
  requestDetailSchema,
  requestItemDetailSchema,
  requestsListResponseSchema,
  retireBundleResponseSchema,
  retireEntitlementResponseSchema,
  revokeAgentCredentialResponseSchema,
  revokeGrantResponseSchema,
  revokeSessionsResponseSchema,
  serviceCredentialPickupResponseSchema,
  serviceIdentitySchema,
  setEntitlementCoversResponseSchema,
  setupStateResponseSchema,
  signInMethodsResponseSchema,
  signInMethodUnlinkResponseSchema,
  sshCaResponseSchema,
  sshCertificateListResponseSchema,
  systemObjectsResponseSchema,
  systemOwnersResponseSchema,
  systemsListResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
  updateAdminSettingsResponseSchema,
  userSessionsResponseSchema,
  vpnDevicesResponseSchema,
  vpnGrantDevicesResponseSchema,
  vpnProfilePickupResponseSchema,
} from "../src/index";
import {
  contractHandlerMap,
  contractHandlers,
  createContractMocks,
  MOCK_APPLICATION_ID,
} from "./index";

const RESPONSE_SCHEMAS: Record<RouteKey, { status: number; schema?: z.ZodType }> = {
  "probes.healthz": { status: 200 },
  "probes.readyz": { status: 200 },
  "auth.providers": { status: 200, schema: authProvidersResponseSchema },
  "auth.redeemLoginLink": { status: 200, schema: redeemLoginLinkResponseSchema },
  "auth.handler": { status: 200 },
  "me.get": { status: 200, schema: meResponseSchema },
  "me.update": { status: 200, schema: meResponseSchema },
  "me.agentCredentials": { status: 200, schema: myAgentCredentialsResponseSchema },
  "me.createAgentCredential": { status: 201, schema: createAgentCredentialResponseSchema },
  "me.revokeAgentCredential": { status: 200, schema: revokeAgentCredentialResponseSchema },
  "me.serviceIdentities": { status: 200, schema: myServiceIdentitiesResponseSchema },
  "me.createServiceIdentity": { status: 201, schema: serviceIdentitySchema },
  "me.retireServiceIdentity": { status: 201, schema: requestDetailSchema },
  "me.sessions": { status: 200, schema: mySessionsResponseSchema },
  "me.revokeSession": { status: 200, schema: revokeSessionsResponseSchema },
  "me.revokeOtherSessions": { status: 200, schema: revokeSessionsResponseSchema },
  "me.signInMethods": { status: 200, schema: signInMethodsResponseSchema },
  "me.connectSignInMethod": { status: 200, schema: connectSignInMethodResponseSchema },
  "me.unlinkSignInMethod": { status: 200, schema: signInMethodUnlinkResponseSchema },
  "tasks.get": { status: 200, schema: taskResponseSchema },
  "ssh.create": { status: 202, schema: taskAcceptedSchema },
  "ssh.list": { status: 200, schema: sshCertificateListResponseSchema },
  "catalog.list": { status: 200, schema: catalogListResponseSchema },
  "catalog.tags": { status: 200, schema: catalogTagsResponseSchema },
  "catalog.applications": { status: 200, schema: catalogApplicationsResponseSchema },
  "catalogBundles.list": { status: 200, schema: catalogBundlesResponseSchema },
  "catalogBundles.get": { status: 200, schema: catalogBundleDetailSchema },
  "catalog.get": { status: 200, schema: catalogDetailSchema },
  "entitlements.holders": { status: 200, schema: entitlementHoldersResponseSchema },
  "adminCatalog.list": { status: 200, schema: adminCatalogListResponseSchema },
  "adminCatalog.tags": { status: 200, schema: catalogTagsResponseSchema },
  "adminEntitlements.get": { status: 200, schema: adminEntitlementDetailSchema },
  "adminEntitlements.create": { status: 201, schema: adminEntitlementDetailSchema },
  "adminEntitlements.update": { status: 200, schema: adminEntitlementDetailSchema },
  "adminEntitlements.retire": { status: 200, schema: retireEntitlementResponseSchema },
  "adminEntitlements.restore": { status: 200, schema: adminEntitlementDetailSchema },
  "adminEntitlements.delete": { status: 200, schema: deleteEntitlementResponseSchema },
  "adminEntitlements.apply": { status: 202, schema: taskAcceptedSchema },
  "adminEntitlements.setOwners": { status: 200, schema: entitlementOwnersResponseSchema },
  "adminEntitlements.setCovers": { status: 200, schema: setEntitlementCoversResponseSchema },
  "applications.list": { status: 200, schema: applicationListResponseSchema },
  "applications.get": { status: 200, schema: applicationDetailSchema },
  "applications.create": { status: 201, schema: applicationDetailSchema },
  "applications.update": { status: 200, schema: applicationDetailSchema },
  "applications.delete": { status: 200, schema: deleteApplicationResponseSchema },
  "applications.assign": { status: 200, schema: bulkAssignApplicationResponseSchema },
  "applications.match": { status: 200, schema: applicationMatchResponseSchema },
  "adminEntitlements.setApplication": {
    status: 200,
    schema: bulkAssignApplicationResponseSchema,
  },
  "adminBundles.list": { status: 200, schema: adminBundlesResponseSchema },
  "adminBundles.get": { status: 200, schema: adminBundleSchema },
  "adminBundles.create": { status: 201, schema: adminBundleSchema },
  "adminBundles.update": { status: 200, schema: adminBundleSchema },
  "adminBundles.retire": { status: 200, schema: retireBundleResponseSchema },
  "adminBundles.restore": { status: 200, schema: adminBundleSchema },
  "adminBundles.delete": { status: 200, schema: deleteBundleResponseSchema },
  "adminSystems.setOwners": { status: 200, schema: systemOwnersResponseSchema },
  "systems.list": { status: 200, schema: systemsListResponseSchema },
  "systems.icon": { status: 200 },
  "systems.sshCa": { status: 200, schema: sshCaResponseSchema },
  "requests.create": { status: 201, schema: requestDetailSchema },
  "requests.list": { status: 200, schema: requestsListResponseSchema },
  "requests.get": { status: 200, schema: requestDetailSchema },
  "requests.cancel": { status: 200, schema: requestDetailSchema },
  "requests.archive": { status: 200, schema: requestDetailSchema },
  "bundleRequests.create": { status: 201, schema: requestDetailSchema },
  "requests.offboardingRetry": { status: 202, schema: offboardRetryResponseSchema },
  "requestItems.cancel": { status: 200, schema: requestItemDetailSchema },
  "approvals.list": { status: 200, schema: approvalsListResponseSchema },
  "approvals.decided": { status: 200, schema: approvalsDecidedResponseSchema },
  "requestItems.decision": { status: 200, schema: itemDecisionResponseSchema },
  "recertificationTasks.list": { status: 200, schema: recertificationTasksResponseSchema },
  "recertificationItems.decide": { status: 200, schema: decideRecertificationItemResponseSchema },
  "recertificationCampaigns.list": { status: 200, schema: recertificationCampaignsResponseSchema },
  "recertificationCampaigns.create": { status: 201, schema: recertificationCampaignSchema },
  "recertificationCampaigns.cancel": { status: 200, schema: recertificationCampaignSchema },
  "grants.mine": { status: 200, schema: grantsMineResponseSchema },
  "grants.revoke": { status: 200, schema: revokeGrantResponseSchema },
  "bundleGrants.mine": { status: 200, schema: bundleGrantsMineResponseSchema },
  "bundleGrants.get": { status: 200, schema: bundleGrantSchema },
  "bundleGrants.extend": { status: 201, schema: requestDetailSchema },
  "bundleGrants.revoke": { status: 200, schema: bundleGrantSummarySchema },
  "grants.changeLevel": { status: 201, schema: requestDetailSchema },
  "grants.extend": { status: 201, schema: requestDetailSchema },
  "grants.retry": { status: 202, schema: taskAcceptedSchema },
  "grants.close": { status: 202, schema: taskAcceptedSchema },
  "vpn.sendProfile": { status: 202, schema: taskAcceptedSchema },
  "vpn.pickupProfile": { status: 200, schema: vpnProfilePickupResponseSchema },
  "vpn.grantDevices": { status: 200, schema: vpnGrantDevicesResponseSchema },
  "vpn.personDevices": { status: 200, schema: vpnDevicesResponseSchema },
  "vpn.revokeDevice": { status: 202, schema: taskAcceptedSchema },
  "databasePassword.order": { status: 202, schema: taskAcceptedSchema },
  "databasePassword.pickup": { status: 200, schema: databasePasswordPickupResponseSchema },
  "serviceCredentials.issue": { status: 202, schema: taskAcceptedSchema },
  "serviceCredentials.pickup": { status: 200, schema: serviceCredentialPickupResponseSchema },
  "serviceCredentials.list": { status: 200, schema: grantServiceCredentialsResponseSchema },
  "people.list": { status: 200, schema: peopleListResponseSchema },
  "people.duplicates": { status: 200, schema: peopleDuplicatesResponseSchema },
  "adminPeople.update": { status: 200, schema: personDirectoryItemSchema },
  "people.get": { status: 200, schema: personCardSchema },
  "people.signInMethods": { status: 200, schema: signInMethodsResponseSchema },
  "people.unlinkSignInMethod": { status: 200, schema: signInMethodUnlinkResponseSchema },
  "people.reactivate": { status: 200, schema: reactivatePersonResponseSchema },
  "people.mergePreview": { status: 200, schema: personMergePreviewResponseSchema },
  "people.merge": { status: 200, schema: personMergePreviewResponseSchema },
  "onboarding.create": { status: 201, schema: requestDetailSchema },
  "onboarding.check": { status: 200, schema: onboardingCheckResponseSchema },
  "onboarding.retryAccount": { status: 202, schema: taskAcceptedSchema },
  "people.resendInvite": { status: 202, schema: taskAcceptedSchema },
  "people.offboard": { status: 201, schema: requestDetailSchema },
  "people.offboardApprove": { status: 200, schema: offboardingPlanSchema },
  "people.offboardReject": { status: 200, schema: offboardingPlanSchema },
  "people.offboardCancel": { status: 200, schema: offboardingPlanSchema },
  "people.offboardReschedule": { status: 200, schema: offboardingPlanSchema },
  "people.offboardRetry": { status: 202, schema: offboardRetryResponseSchema },
  "adminAgentCredentials.list": {
    status: 200,
    schema: adminAgentCredentialsListResponseSchema,
  },
  "adminAgentCredentials.revoke": { status: 200, schema: revokeAgentCredentialResponseSchema },
  "adminServiceIdentities.list": {
    status: 200,
    schema: adminServiceIdentitiesListResponseSchema,
  },
  "adminServiceIdentities.setOwner": { status: 200, schema: serviceIdentitySchema },
  "adminServiceIdentities.retire": { status: 201, schema: requestDetailSchema },
  "adminUsers.list": { status: 200, schema: adminUsersListResponseSchema },
  "adminUsers.sessions": { status: 200, schema: userSessionsResponseSchema },
  "adminUsers.grantAdmin": { status: 200, schema: adminUserSchema },
  "adminUsers.revokeAdmin": { status: 200, schema: adminUserSchema },
  "adminUsers.ban": { status: 200, schema: adminUserSchema },
  "adminUsers.unban": { status: 200, schema: adminUserSchema },
  "adminUsers.revokeSessions": { status: 200, schema: revokeSessionsResponseSchema },
  "adminSystems.list": { status: 200, schema: adminSystemsListResponseSchema },
  "adminSystems.refresh": { status: 202, schema: taskAcceptedSchema },
  "adminSystems.check": { status: 202, schema: taskAcceptedSchema },
  "adminSystems.objects": { status: 200, schema: systemObjectsResponseSchema },
  "governance.list": { status: 200, schema: governanceListSchema },
  "governance.approve": { status: 200, schema: governanceRequestSchema },
  "governance.reject": { status: 200, schema: governanceRequestSchema },
  "governance.cancel": { status: 200, schema: governanceRequestSchema },
  "adminPanelSystems.list": { status: 200, schema: panelSystemsListResponseSchema },
  "adminPanelSystems.create": { status: 201, schema: panelSystemSchema },
  "adminPanelSystems.get": { status: 200, schema: panelSystemSchema },
  "adminPanelSystems.update": { status: 200, schema: panelSystemSchema },
  "adminPanelSystems.check": { status: 202, schema: taskAcceptedSchema },
  "adminPanelSystems.enable": { status: 200, schema: panelSystemSchema },
  "adminPanelSystems.disable": { status: 200, schema: panelSystemSchema },
  "import.groupsPreview": { status: 200, schema: importGroupsPreviewResponseSchema },
  "peopleImport.preview": { status: 200, schema: peopleImportPreviewResponseSchema },
  "peopleImport.apply": { status: 200, schema: peopleImportApplyResponseSchema },
  "import.groupsApply": { status: 200, schema: importGroupsApplyResponseSchema },
  "import.membersPreview": { status: 200, schema: importMembersPreviewResponseSchema },
  "import.membersApply": { status: 200, schema: importMembersApplyResponseSchema },
  "drift.list": { status: 200, schema: driftListResponseSchema },
  "reconcile.runs": { status: 200, schema: reconcileRunsResponseSchema },
  "reconcile.summary": { status: 200, schema: reconcileSummaryResponseSchema },
  "drift.accept": { status: 200, schema: driftAcceptResponseSchema },
  "drift.enforce": { status: 202, schema: taskAcceptedSchema },
  "drift.enforceAccount": { status: 202, schema: driftEnforceAccountResponseSchema },
  "drift.removeAccountAccess": { status: 202, schema: taskAcceptedSchema },
  "externalAccounts.link": { status: 200, schema: externalAccountSchema },
  "adminExternalAccounts.lookup": { status: 200, schema: externalAccountLookupResponseSchema },
  "adminExternalAccounts.link": { status: 200, schema: accountLinkResponseSchema },
  "adminExternalAccounts.unlink": { status: 200, schema: accountLinkResponseSchema },
  "settings.effective": { status: 200, schema: effectiveSettingsResponseSchema },
  "adminSettings.get": { status: 200, schema: adminSettingsResponseSchema },
  "adminSettings.update": { status: 200, schema: updateAdminSettingsResponseSchema },
  "hierarchy.get": { status: 200, schema: hierarchyResponseSchema },
  "hierarchy.update": { status: 200, schema: hierarchyResponseSchema },
  "hierarchy.preview": { status: 200, schema: hierarchyPreviewResponseSchema },
  "setup.get": { status: 200, schema: setupStateResponseSchema },
  "setup.complete": { status: 200, schema: completeSetupResponseSchema },
  "audit.list": { status: 200, schema: auditListResponseSchema },
  "metrics.report": { status: 200, schema: metricsReportResponseSchema },
};

function materializePath(path: string): string {
  if (path === "/api/auth/*") return "/api/auth/session";
  if (path === ROUTES["systems.sshCa"].path) return path.replace(":code", "ssh-lab");
  if (path === ROUTES["applications.get"].path) return path.replace(":id", MOCK_APPLICATION_ID);
  if (path === ROUTES["applications.update"].path) return path.replace(":id", MOCK_APPLICATION_ID);
  if (path.startsWith(ROUTES["adminPanelSystems.get"].path)) return path.replace(":id", "41");
  return path
    .replaceAll(":code", "keycloak")
    .replaceAll(":requestId", "220")
    .replaceAll(":id", path.includes("/admin/users/") ? "user-1" : "10");
}

function defaultQuery(path: string): string {
  if (path === "/api/admin/catalog/import/preview") return "?system=keycloak";
  if (path === "/api/admin/catalog/import/members/preview") return "?entitlement=10";
  if (path === ROUTES["adminExternalAccounts.lookup"].path) return "?system=github&login=casey-dev";
  if (path === ROUTES["adminExternalAccounts.unlink"].path) return "?personId=2";
  if (path === ROUTES["applications.match"].path)
    return "?name=grafana-editor&path=/grafana/editor";
  return "";
}

function defaultBody(method: string, path: string): unknown {
  if (method === "GET" || method === "DELETE" || method === "*") return undefined;
  switch (path) {
    case "/api/people/:id/offboard/approve":
      return { planId: 71, effectiveAt: null, ownershipTransfer: null };
    case "/api/me":
      return { locale: "en" };
    case "/api/me/agent-credentials":
      return { scopes: ["mcp:read"], ttlDays: 30 };
    case "/api/me/service-identities":
      return {
        login: "ci-deploy",
        fullName: "CI Deploy Bot",
        purpose: "Automated deployment pipeline",
      };
    case "/api/me/service-identities/:id/retire":
    case "/api/admin/service-identities/:id/retire":
      return {};
    case "/api/admin/service-identities/:id/owner":
      return { ownerId: 2 };
    case "/api/admin/entitlements":
      return {
        system: "keycloak",
        code: "grafana-editor",
        name: "Grafana Editor",
        externalRef: { object: "/grafana/editor" },
        approvalClass: "standard",
        termPolicy: "class",
        isRequestable: true,
        reconcileMode: "observe",
      };
    case "/api/admin/entitlements/:id":
    case "/api/admin/entitlements/:id/retire":
    case "/api/admin/entitlements/:id/restore":
      return { revision: 1 };
    case "/api/admin/entitlements/:id/owners":
    case "/api/admin/systems/:code/owners":
      return { personIds: [2] };
    case "/api/admin/applications":
      return { slug: "grafana", name: "Grafana" };
    case "/api/admin/applications/:id":
      return { name: "Grafana Dashboards" };
    case "/api/admin/applications/assign":
      return { entitlementIds: [10], applicationId: MOCK_APPLICATION_ID };
    case "/api/admin/panel-systems":
      return {
        code: "gitlab-extra",
        name: "GitLab extra",
        type: "gitlab",
        connection: { baseUrl: "https://gitlab.example.com" },
        secretRefs: { tokenEnv: "gitlab-extra.token" },
        reconcileCeiling: "observe",
      };
    case "/api/admin/panel-systems/:id":
      return { revision: 1, name: "GitLab panel" };
    case "/api/admin/entitlements/:id/application":
      return { applicationId: MOCK_APPLICATION_ID };
    case "/api/requests":
      return { items: [{ entitlementId: 10, perpetual: true }] };
    case "/api/requests/:id/cancel":
    case "/api/request-items/:id/cancel":
    case "/api/grants/:id/revoke":
    case "/api/admin/users/:id/unban":
      return {};
    case "/api/request-items/:id/decision":
      return { decision: "approved" };
    case "/api/recertification/items/:id/decide":
      return { action: "confirm" };
    case "/api/recertification/campaigns":
      return { title: "Quarterly access review", scope: { kind: "all" } };
    case "/api/grants/:id/extend":
      return { requestedUntil: "2027-02-25T00:00:00Z" };
    case "/api/admin/people/:id":
      return { title: "Staff Engineer" };
    case "/api/onboarding":
      return {
        login: "alex.miller",
        fullName: "Alex Miller",
        email: "alex.miller@example.com",
        kind: "employee",
        justification: "New hire",
        items: [{ entitlementId: 10, perpetual: true }],
      };
    case "/api/people/:id/offboard":
      return { justification: "Leaving company" };
    case "/api/admin/users/:id/ban":
      return { reason: "Offboarded" };
    case "/api/admin/catalog/import/apply":
      return { system: "keycloak", paths: ["/grafana/viewer"] };
    case "/api/admin/catalog/import/members/apply":
      return { entitlementIds: [10] };
    case "/api/external-accounts/:id/link":
    case "/api/admin/external-accounts/:id/link":
      return { personId: 1 };
    case "/api/admin/settings":
      return { settings: { autoCancelDays: 14 }, revision: 1 };
    case "/api/admin/hierarchy":
      return { levels: [["viewer"], ["admin"]], revision: 1 };
    case "/api/admin/hierarchy/preview":
      return {};
    default:
      return undefined;
  }
}

const mocks = createContractMocks();
let activeHandlers: HttpHandler[] = mocks.handlers;
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const response = await getResponse(activeHandlers, request);
    if (!response) {
      throw new Error(`Unhandled mocked request: ${request.method} ${request.url}`);
    }
    return response;
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  mocks.setScenario("default");
  mocks.resetTaskPolls();
  activeHandlers = mocks.handlers;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("@dopusk/contract/testing", () => {
  it("registers exactly one MSW handler per route in ROUTES", () => {
    expect(contractHandlers.length).toBe(ROUTE_KEYS.length);
    expect(Object.keys(contractHandlerMap).sort()).toEqual([...ROUTE_KEYS].sort());
  });

  it("responds to every contract route via MSW with DTO-valid factory data", async () => {
    for (const key of ROUTE_KEYS) {
      const route = ROUTES[key];
      const spec = RESPONSE_SCHEMAS[key];
      const method = route.method === "*" ? "GET" : route.method;
      const body = defaultBody(route.method, route.path);
      const url = `http://localhost${materializePath(route.path)}${defaultQuery(route.path)}`;

      const res = await fetch(url, {
        method,
        ...(body !== undefined
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      });

      expect(res.status).toBe(spec.status);

      if (key === "systems.icon") {
        expect(res.headers.get("content-type")).toBe("image/png");
        const bytes = new Uint8Array(await res.arrayBuffer());
        expect(bytes.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        continue;
      }

      const json = await res.json();
      if (spec.schema) {
        spec.schema.parse(json);
      } else if (key === "probes.healthz") {
        expect(json).toEqual({ status: "ok" });
      } else if (key === "probes.readyz") {
        expect(json).toEqual({ status: "ready" });
      } else if (key === "auth.handler") {
        expect(json).toEqual({ ok: true });
      }
    }
  });

  it("works with typed Eden treaty client over MSW", async () => {
    const client = treaty<App>("http://localhost");
    const me = await client.api.me.get();
    expect(me.status).toBe(200);
    expect(meResponseSchema.parse(me.data).person.login).toBe("elena.sokolova");

    const catalog = await client.api.catalog.get({ query: { system: "gitlab" } });
    expect(catalog.status).toBe(200);
    expect(catalog.data?.items.every((item) => item.system.code === "gitlab")).toBe(true);
  });

  it("switches to empty scenario without editing handlers", async () => {
    mocks.setScenario("empty");

    const catalogRes = await fetch("http://localhost/api/catalog");
    expect(catalogRes.status).toBe(200);
    expect(catalogListResponseSchema.parse(await catalogRes.json())).toEqual({
      items: [],
      nextCursor: null,
    });

    const driftRes = await fetch("http://localhost/api/drift");
    expect(driftRes.status).toBe(200);
    expect(driftListResponseSchema.parse(await driftRes.json())).toEqual({
      items: [],
      nextCursor: null,
    });

    const approvalsRes = await fetch("http://localhost/api/approvals");
    expect(approvalsRes.status).toBe(200);
    expect(approvalsListResponseSchema.parse(await approvalsRes.json())).toEqual({
      items: [],
      nextCursor: null,
      noApprover: [],
    });
  });

  it("switches to error, forbidden, and conflict scenarios via parameter", async () => {
    const errorMocks = createContractMocks({ scenario: "error" });
    activeHandlers = errorMocks.handlers;
    const errRes = await fetch("http://localhost/api/catalog");
    expect(errRes.status).toBe(500);
    expect(errorEnvelopeSchema.parse(await errRes.json()).code).toBe("internal");

    const readyzRes = await fetch("http://localhost/readyz");
    expect(readyzRes.status).toBe(503);

    const forbiddenMocks = createContractMocks({ scenario: "forbidden" });
    activeHandlers = forbiddenMocks.handlers;
    const forbidRes = await fetch("http://localhost/api/entitlements/10/holders");
    expect(forbidRes.status).toBe(403);
    const forbidBody = errorEnvelopeSchema.parse(await forbidRes.json());
    expect(forbidBody.code).toBe("forbidden");
    expect(forbidBody.details?.reason).toBe("visibility");

    const conflictMocks = createContractMocks({ scenario: "conflict" });
    activeHandlers = conflictMocks.handlers;
    const conflictRes = await fetch("http://localhost/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { autoCancelDays: 7 }, revision: 1 }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = errorEnvelopeSchema.parse(await conflictRes.json());
    expect(conflictBody.code).toBe("conflict");
    expect(conflictBody.details?.reason).toBe("stale_revision");
  });

  it("switches to snapshotMissing scenario across snapshot-backed endpoints", async () => {
    mocks.setScenario("snapshotMissing");

    const onboardingCheck = onboardingCheckResponseSchema.parse(
      await (await fetch("http://localhost/api/onboarding/check?login=alex.miller")).json(),
    );
    expect(onboardingCheck.snapshotAt).toBeNull();
    expect(onboardingCheck.snapshotMissing).toBe(true);

    const systems = adminSystemsListResponseSchema.parse(
      await (await fetch("http://localhost/api/admin/systems")).json(),
    );
    expect(systems.items[0]?.snapshotAt).toBeNull();
    expect(systems.items[0]?.snapshotMissing).toBe(true);

    const objects = systemObjectsResponseSchema.parse(
      await (await fetch("http://localhost/api/admin/systems/keycloak/objects")).json(),
    );
    expect(objects.snapshotAt).toBeNull();
    expect(objects.snapshotMissing).toBe(true);
    expect(objects.items).toEqual([]);

    const groupsPreview = importGroupsPreviewResponseSchema.parse(
      await (
        await fetch("http://localhost/api/admin/catalog/import/preview?system=keycloak")
      ).json(),
    );
    expect(groupsPreview.snapshotAt).toBeNull();
    expect(groupsPreview.snapshotMissing).toBe(true);

    const membersPreview = importMembersPreviewResponseSchema.parse(
      await (
        await fetch("http://localhost/api/admin/catalog/import/members/preview?entitlement=10")
      ).json(),
    );
    expect(membersPreview.snapshotAt).toBeNull();
    expect(membersPreview.snapshotMissing).toBe(true);

    const summary = reconcileSummaryResponseSchema.parse(
      await (await fetch("http://localhost/api/reconcile/summary")).json(),
    );
    expect(summary.systems[0]?.snapshotAt).toBeNull();
    expect(summary.systems[0]?.snapshotMissing).toBe(true);
  });

  it("transitions task status from queued to done across task polling requests", async () => {
    const startRes = await fetch("http://localhost/api/admin/systems/keycloak/refresh", {
      method: "POST",
    });
    expect(startRes.status).toBe(202);
    const { taskId } = taskAcceptedSchema.parse(await startRes.json());

    const firstPoll = taskResponseSchema.parse(
      await (await fetch(`http://localhost/api/tasks/${taskId}`)).json(),
    );
    expect(firstPoll.id).toBe(taskId);
    expect(firstPoll.status).toBe("queued");

    const secondPoll = taskResponseSchema.parse(
      await (await fetch(`http://localhost/api/tasks/${taskId}`)).json(),
    );
    expect(secondPoll.id).toBe(taskId);
    expect(secondPoll.status).toBe("done");
    expect(secondPoll.finishedAt).toBeDefined();
  });

  it("supports custom taskPollSequence parameter", async () => {
    const customMocks = createContractMocks({
      taskPollSequence: ["queued", "queued", "failed"],
    });
    activeHandlers = customMocks.handlers;

    const p1 = taskResponseSchema.parse(
      await (await fetch("http://localhost/api/tasks/77")).json(),
    );
    const p2 = taskResponseSchema.parse(
      await (await fetch("http://localhost/api/tasks/77")).json(),
    );
    const p3 = taskResponseSchema.parse(
      await (await fetch("http://localhost/api/tasks/77")).json(),
    );

    expect(p1.status).toBe("queued");
    expect(p2.status).toBe("queued");
    expect(p3.status).toBe("failed");
    expect(p3.error).toBe("system_unavailable");
  });
});
