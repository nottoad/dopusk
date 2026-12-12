import { createPrivateKey, createPublicKey, webcrypto } from "node:crypto";
import { VPN_PRIVATE_KEY_PLACEHOLDER } from "@dopusk/connector-vpn/schema";
import {
  adminAgentCredentialsListResponseSchema,
  adminBundleSchema,
  adminBundlesResponseSchema,
  adminCatalogListResponseSchema,
  adminEntitlementDetailSchema,
  adminServiceIdentitiesListResponseSchema,
  adminSettingsResponseSchema,
  adminSystemsListResponseSchema,
  adminUsersListResponseSchema,
  applicationDetailSchema,
  applicationListResponseSchema,
  applicationMatchResponseSchema,
  approvalsDecidedResponseSchema,
  approvalsListResponseSchema,
  auditListResponseSchema,
  authProvidersResponseSchema,
  bundleGrantSchema,
  bundleGrantsMineResponseSchema,
  catalogApplicationsResponseSchema,
  catalogBundleDetailSchema,
  catalogBundlesResponseSchema,
  catalogDetailSchema,
  catalogListResponseSchema,
  catalogTagsResponseSchema,
  driftListResponseSchema,
  effectiveSettingsResponseSchema,
  entitlementHoldersResponseSchema,
  errorEnvelopeSchema,
  externalAccountLookupResponseSchema,
  governanceListSchema,
  governancePendingSchema,
  governanceRequestSchema,
  grantServiceCredentialsResponseSchema,
  grantsMineResponseSchema,
  hierarchyResponseSchema,
  importGroupsPreviewResponseSchema,
  importMembersPreviewResponseSchema,
  type Locale,
  meResponseSchema,
  metricsReportResponseSchema,
  myAgentCredentialsResponseSchema,
  myServiceIdentitiesResponseSchema,
  mySessionsResponseSchema,
  onboardingCheckResponseSchema,
  type PersonSummary,
  panelSystemSchema,
  panelSystemsListResponseSchema,
  peopleDuplicatesResponseSchema,
  peopleImportPreviewResponseSchema,
  peopleListResponseSchema,
  personCardSchema,
  personMergePreviewResponseSchema,
  ROUTES,
  type RouteKey,
  recertificationCampaignsResponseSchema,
  recertificationTasksResponseSchema,
  reconcileRunsResponseSchema,
  reconcileSummaryResponseSchema,
  requestDetailSchema,
  requestsListResponseSchema,
  setupStateResponseSchema,
  signInMethodsResponseSchema,
  sshCaResponseSchema,
  sshCertificateListResponseSchema,
  systemObjectsResponseSchema,
  systemsListResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
  userSessionsResponseSchema,
  vpnDevicesResponseSchema,
  vpnGrantDevicesResponseSchema,
  vpnProfilePickupResponseSchema,
} from "@dopusk/contract";
import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import { getResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { resolveAuditObjectLink } from "../../src/features/audit/auditFormat";
import { chooseDemoPersona, DEMO_PERSONAS, type DemoPersona } from "../../src/features/demo/demo";
import { createVpnDownloadKeys, openVpnDownload } from "../../src/lib/vpn/keys";
import {
  createAuditMockHandlers,
  DEMO_ARCHIVE_ID_BASE,
  recordArchivedRequest,
} from "../../src/mocks/auditHandlers";
import { demoMockHandlers } from "../../src/mocks/registry";
import baseReferenceExceptions from "./base-reference-exceptions.json";
import {
  collectReferences,
  governanceReferences,
  type RequestReference,
  referenceKey,
} from "./reference-oracle";

type GetRouteKey = {
  [K in RouteKey]: (typeof ROUTES)[K]["method"] extends "GET" ? K : never;
}[RouteKey];

// null: probes and the system icon answer with no JSON DTO.
const GET_SCHEMAS: Record<GetRouteKey, z.ZodType | null> = {
  "adminAgentCredentials.list": adminAgentCredentialsListResponseSchema,
  "adminServiceIdentities.list": adminServiceIdentitiesListResponseSchema,
  "adminExternalAccounts.lookup": externalAccountLookupResponseSchema,
  "probes.healthz": null,
  "probes.readyz": null,
  "auth.providers": authProvidersResponseSchema,
  "me.get": meResponseSchema,
  "me.agentCredentials": myAgentCredentialsResponseSchema,
  "me.serviceIdentities": myServiceIdentitiesResponseSchema,
  "me.sessions": mySessionsResponseSchema,
  "me.signInMethods": signInMethodsResponseSchema,
  "tasks.get": taskResponseSchema,
  "ssh.list": sshCertificateListResponseSchema,
  "catalog.list": catalogListResponseSchema,
  "catalog.tags": catalogTagsResponseSchema,
  "catalog.applications": catalogApplicationsResponseSchema,
  "catalog.get": catalogDetailSchema,
  "catalogBundles.list": catalogBundlesResponseSchema,
  "catalogBundles.get": catalogBundleDetailSchema,
  "entitlements.holders": entitlementHoldersResponseSchema,
  "adminCatalog.list": adminCatalogListResponseSchema,
  "adminBundles.list": adminBundlesResponseSchema,
  "adminBundles.get": adminBundleSchema,
  "adminCatalog.tags": catalogTagsResponseSchema,
  "adminEntitlements.get": adminEntitlementDetailSchema,
  "applications.list": applicationListResponseSchema,
  "applications.match": applicationMatchResponseSchema,
  "applications.get": applicationDetailSchema,
  "systems.list": systemsListResponseSchema,
  "systems.icon": null,
  "systems.sshCa": sshCaResponseSchema,
  "requests.list": requestsListResponseSchema,
  "requests.get": requestDetailSchema,
  "approvals.list": approvalsListResponseSchema,
  "approvals.decided": approvalsDecidedResponseSchema,
  "grants.mine": grantsMineResponseSchema,
  "bundleGrants.mine": bundleGrantsMineResponseSchema,
  "bundleGrants.get": bundleGrantSchema,
  "governance.list": governanceListSchema,
  "vpn.grantDevices": vpnGrantDevicesResponseSchema,
  "vpn.personDevices": vpnDevicesResponseSchema,
  "serviceCredentials.list": grantServiceCredentialsResponseSchema,
  "people.list": peopleListResponseSchema,
  "people.duplicates": peopleDuplicatesResponseSchema,
  "people.get": personCardSchema,
  "people.signInMethods": signInMethodsResponseSchema,
  "people.mergePreview": personMergePreviewResponseSchema,
  "onboarding.check": onboardingCheckResponseSchema,
  "adminUsers.list": adminUsersListResponseSchema,
  "adminUsers.sessions": userSessionsResponseSchema,
  "adminSystems.list": adminSystemsListResponseSchema,
  "adminPanelSystems.list": panelSystemsListResponseSchema,
  "adminPanelSystems.get": panelSystemSchema,
  "adminSystems.objects": systemObjectsResponseSchema,
  "import.groupsPreview": importGroupsPreviewResponseSchema,
  "peopleImport.preview": peopleImportPreviewResponseSchema,
  "import.membersPreview": importMembersPreviewResponseSchema,
  "drift.list": driftListResponseSchema,
  "reconcile.runs": reconcileRunsResponseSchema,
  "reconcile.summary": reconcileSummaryResponseSchema,
  "settings.effective": effectiveSettingsResponseSchema,
  "adminSettings.get": adminSettingsResponseSchema,
  "hierarchy.get": hierarchyResponseSchema,
  "setup.get": setupStateResponseSchema,
  "audit.list": auditListResponseSchema,
  "metrics.report": metricsReportResponseSchema,
  "recertificationTasks.list": recertificationTasksResponseSchema,
  "recertificationCampaigns.list": recertificationCampaignsResponseSchema,
};

const TASK_ID = 901;

let observeRequest: ((path: string) => void) | undefined;
let observeResponse: ((path: string, body: unknown) => void) | undefined;

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const route = `${init?.method ?? "GET"} ${path}`;
  observeRequest?.(route);
  const response = await getResponse(
    demoMockHandlers,
    new Request(`http://localhost${path}`, init),
  );
  if (!response) throw new Error(`No browser mock answers ${init?.method ?? "GET"} ${path}`);
  const body: unknown = await response.json();
  observeResponse?.(route, body);
  return { status: response.status, body };
}

/** The demo opens signed out; the persona button stores the persona and signs in. */
async function signInAs(persona: DemoPersona, locale: Locale): Promise<void> {
  expect((await call("/api/me")).status).toBe(401);
  chooseDemoPersona(persona, locale);
  const signIn = await call("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "oidc", callbackURL: "/" }),
  });
  expect(signIn.status).toBe(200);
}

async function first<T>(path: string, schema: z.ZodType<{ items: T[] }>): Promise<T> {
  const item = schema.parse((await call(path)).body).items[0];
  if (item === undefined) throw new Error(`GET ${path} returned no items`);
  return item;
}

/** Real ids from the list routes, so the detail routes answer with data rather than 404. */
async function routePaths(): Promise<Record<GetRouteKey, string>> {
  const catalogId = (await first("/api/catalog", catalogListResponseSchema)).id;
  const entitlementId = (await first("/api/admin/catalog", adminCatalogListResponseSchema)).id;
  const requestId = (await first("/api/requests", requestsListResponseSchema)).id;
  const grantId = (await first("/api/grants/mine", grantsMineResponseSchema)).id;
  const personId = (await first("/api/people", peopleListResponseSchema)).id;
  const userId = (await first("/api/admin/users", adminUsersListResponseSchema)).id;
  const systemCode = (await first("/api/admin/systems", adminSystemsListResponseSchema)).code;
  const bundleId = (await first("/api/catalog/bundles", catalogBundlesResponseSchema)).id;
  const bundleGrantId = (await first("/api/bundle-grants/mine", bundleGrantsMineResponseSchema)).id;
  // Only an administrator may list the directory; the detail route refuses the others first.
  const directory = await call("/api/admin/applications");
  const applicationId =
    directory.status === 200
      ? applicationListResponseSchema.parse(directory.body).items[0]?.id
      : undefined;
  const panelDirectory = await call("/api/admin/panel-systems");
  const panelSystemId =
    panelDirectory.status === 200
      ? panelSystemsListResponseSchema.parse(panelDirectory.body).items[0]?.id
      : undefined;

  const params: Partial<Record<GetRouteKey, string | number>> = {
    ...(applicationId ? { "applications.get": applicationId } : {}),
    ...(panelSystemId ? { "adminPanelSystems.get": panelSystemId } : {}),
    "tasks.get": TASK_ID,
    "catalog.get": catalogId,
    "catalogBundles.get": bundleId,
    "adminBundles.get": bundleId,
    "bundleGrants.get": bundleGrantId,
    "entitlements.holders": catalogId,
    "adminEntitlements.get": entitlementId,
    "systems.icon": systemCode,
    "systems.sshCa": "ssh-lab",
    "requests.get": requestId,
    "vpn.grantDevices": grantId,
    "vpn.personDevices": personId,
    "serviceCredentials.list": grantId,
    "people.get": personId,
    "people.signInMethods": personId,
    "adminUsers.sessions": userId,
    "adminSystems.objects": systemCode,
  };
  const queries: Partial<Record<GetRouteKey, string>> = {
    "onboarding.check": "?login=new.person&email=new.person%40example.com",
    "adminExternalAccounts.lookup": "?system=github&login=casey-dev",
    "import.groupsPreview": `?system=${systemCode}`,
    "import.membersPreview": `?entitlement=${entitlementId}`,
    "applications.match": "?name=grafana-editor&path=/grafana/editor",
  };

  const paths = {} as Record<GetRouteKey, string>;
  for (const key of Object.keys(GET_SCHEMAS) as GetRouteKey[]) {
    const param = params[key];
    const path =
      param === undefined ? ROUTES[key].path : ROUTES[key].path.replace(/:\w+/, String(param));
    paths[key] = `${path}${queries[key] ?? ""}`;
  }
  return paths;
}

async function contractViolations(role: "admin" | "user"): Promise<string[]> {
  const paths = await routePaths();
  const violations: string[] = [];
  for (const [key, schema] of Object.entries(GET_SCHEMAS) as [GetRouteKey, z.ZodType | null][]) {
    if (!schema) continue;
    const { status, body } = await call(paths[key]);
    const adminOnly =
      key === "governance.list" ||
      key === "applications.list" ||
      key === "applications.match" ||
      key === "applications.get" ||
      key === "adminCatalog.tags" ||
      key === "systems.sshCa" ||
      key === "vpn.personDevices" ||
      key === "adminExternalAccounts.lookup" ||
      key === "people.duplicates" ||
      key === "people.signInMethods" ||
      key === "adminPanelSystems.list" ||
      key === "adminPanelSystems.get" ||
      key === "adminServiceIdentities.list" ||
      key === "recertificationCampaigns.list";
    const expectedStatus = adminOnly && role !== "admin" ? 403 : 200;
    if (status !== expectedStatus) {
      violations.push(`${key} ${paths[key]}: status ${status}`);
      continue;
    }
    const parsed = (status === 403 ? errorEnvelopeSchema : schema).safeParse(body);
    if (!parsed.success) violations.push(`${key} ${paths[key]}: ${parsed.error.message}`);
  }
  return violations;
}

const EXPECTED_PROFILE: Record<DemoPersona, { role: "admin" | "user"; owner: boolean }> = {
  employee: { role: "user", owner: false },
  owner: { role: "user", owner: true },
  admin: { role: "admin", owner: true },
};

beforeEach(() => {
  vi.stubEnv("MODE", "demo");
});

afterEach(() => {
  vi.unstubAllEnvs();
  observeRequest = undefined;
  observeResponse = undefined;
  window.sessionStorage.clear();
});

describe("browser mocks shipped in the demo", () => {
  it("validates governance pending and decision references", async () => {
    await signInAs("admin", "en");
    const settings = adminSettingsResponseSchema.parse((await call("/api/admin/settings")).body);
    const updated = await call("/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: true, memberImportApproval: "all" },
      }),
    });
    expect(updated.status).toBe(200);
    const item = adminEntitlementDetailSchema.parse(
      (await call("/api/admin/entitlements/10")).body,
    );
    const pendingResponse = await call("/api/admin/entitlements/10", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision: item.revision,
        reconcileMode: item.reconcileMode === "off" ? "observe" : "off",
      }),
    });
    expect(pendingResponse.status).toBe(200);
    const pending = governancePendingSchema.parse(pendingResponse.body);
    const pendingReferences: RequestReference[] = [];
    collectReferences(pending, "PATCH /api/admin/entitlements/10", pendingReferences, new Set());
    expect(pendingReferences).toEqual([]);
    const importResponse = await call("/api/admin/catalog/import/members/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entitlementIds: [11] }),
    });
    expect(importResponse.status).toBe(200);
    const imported = governancePendingSchema.parse(importResponse.body);
    const panelSystem = panelSystemSchema.parse((await call("/api/admin/panel-systems/41")).body);
    const ceilingResponse = await call("/api/admin/panel-systems/41", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: panelSystem.revision, reconcileCeiling: "off" }),
    });
    expect(ceilingResponse.status).toBe(200);
    const ceiling = governancePendingSchema.parse(ceilingResponse.body);
    const list = governanceListSchema.parse((await call("/api/admin/governance")).body);
    const importEntry = list.requests.find((request) => request.id === imported.requestId);
    expect(importEntry).toBeDefined();
    if (!importEntry) throw new Error("Missing import governance request");
    expect(governanceReferences(importEntry).entitlements).toEqual([11, 11]);
    const ceilingEntry = list.requests.find((request) => request.id === ceiling.requestId);
    if (!ceilingEntry) throw new Error("Missing ceiling governance request");
    expect(governanceReferences(ceilingEntry).systems).toEqual([41]);
    expect(
      (
        await call(`/api/admin/governance/${imported.requestId}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const entry = list.requests.find((request) => request.id === pending.requestId);
    expect(entry).toBeDefined();
    if (!entry) throw new Error("Missing governance request");
    const decisionResponse = await call(`/api/admin/governance/${entry.id}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(decisionResponse.status).toBe(200);
    const decision = governanceRequestSchema.parse(decisionResponse.body);
    expect(decision.id).toBe(pending.requestId);
    expect(decision.status).toBe("cancelled");
    const decisionReferences = governanceReferences(decision);
    expect(decisionReferences.people).toEqual([decision.initiatedBy, decision.decidedBy]);
    expect(decisionReferences.entitlements).toEqual([10]);
    for (const request of [...list.requests, decision]) {
      const references = governanceReferences(request);
      for (const id of references.people)
        expect((await call(`/api/people/${id}`)).status).toBe(200);
      for (const id of references.entitlements)
        expect((await call(`/api/admin/entitlements/${id}`)).status).toBe(200);
      for (const id of references.systems)
        expect((await call(`/api/admin/panel-systems/${id}`)).status).toBe(200);
    }
    const current = adminSettingsResponseSchema.parse((await call("/api/admin/settings")).body);
    expect(
      (
        await call("/api/admin/settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            revision: current.revision,
            settings: {
              reconcileModeRequiresApproval: settings.settings.reconcileModeRequiresApproval,
              memberImportApproval: settings.settings.memberImportApproval,
            },
          }),
        })
      ).status,
    ).toBe(200);
  });

  it("rejects invalid archive comments without changing the request or audit", async () => {
    await signInAs("admin", "en");
    const requestPath = `/api/requests/${DEMO_ARCHIVE_ID_BASE}`;
    const auditPath = `/api/audit?objectType=request&objectId=${DEMO_ARCHIVE_ID_BASE}`;
    const beforeRequest = requestDetailSchema.parse((await call(requestPath)).body);
    const beforeAudit = auditListResponseSchema.parse((await call(auditPath)).body);
    expect(beforeRequest.archivedAt).toBeUndefined();
    for (const comment of ["Done\u0000later", "Done\ud800", "Done\udc00", "Done\udc00\ud800"]) {
      const response = await call(`${requestPath}/archive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment }),
      });
      expect(response.status).toBe(422);
      expect(requestDetailSchema.parse((await call(requestPath)).body)).toEqual(beforeRequest);
      expect(auditListResponseSchema.parse((await call(auditPath)).body)).toEqual(beforeAudit);
    }
  });

  it("resolves demo references against request GET and preserves seeded data after archive", async () => {
    const referenceIds = new Set<number>();
    const references: RequestReference[] = [];
    const observedRoutes = new Set<string>();
    const requestedRoutes = new Set<string>();
    let requestedResponses = 0;
    let observedResponses = 0;
    observeRequest = (path) => {
      requestedResponses += 1;
      requestedRoutes.add(path);
    };
    observeResponse = (path, body) => {
      observedResponses += 1;
      observedRoutes.add(path);
      collectReferences(body, path, references, referenceIds);
    };
    await signInAs("admin", "en");
    const approvalQueue = approvalsListResponseSchema.parse(
      (await call("/api/approvals?limit=100")).body,
    );
    const decisions = approvalsDecidedResponseSchema.parse(
      (await call("/api/approvals/decided?limit=100")).body,
    );
    expect(approvalQueue.nextCursor).toBeFalsy();
    expect(decisions.nextCursor).toBeFalsy();
    const approvals = [
      ...approvalQueue.items,
      ...(approvalQueue.noApprover ?? []),
      ...decisions.items.map((entry) => entry.item),
    ];
    const paths = await routePaths();
    for (const [key, path] of Object.entries(paths) as [GetRouteKey, string][]) {
      if (!GET_SCHEMAS[key]) continue;
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(observedRoutes.has(`GET ${path}`), path).toBe(true);
    }
    for (const persona of DEMO_PERSONAS) {
      chooseDemoPersona(persona, "en");
      expect((await call("/api/grants/mine")).status).toBe(200);
    }
    chooseDemoPersona("admin", "en");
    const people = peopleListResponseSchema.parse((await call("/api/people?limit=100")).body);
    expect(people.nextCursor).toBeFalsy();
    for (const person of people.items) {
      const response = await call(`/api/people/${person.id}`);
      expect(response.status, `person ${person.id}`).toBe(200);
    }
    const audit = auditListResponseSchema.parse((await call("/api/audit?limit=100")).body);
    expect(audit.nextCursor).toBeFalsy();
    for (const event of audit.items) {
      const match = resolveAuditObjectLink(event)?.match(/^\/requests\/(\d+)$/);
      if (match?.[1]) referenceIds.add(Number(match[1]));
    }
    expect(
      (
        await call("/api/admin/hierarchy/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const seedList = requestsListResponseSchema.parse(
      (await call("/api/requests?scope=all&limit=100")).body,
    );
    expect(seedList.nextCursor).toBeFalsy();
    const seedDetails = await Promise.all(
      seedList.items.map(async ({ id }) =>
        requestDetailSchema.parse((await call(`/api/requests/${id}`)).body),
      ),
    );
    const seedItemIds = new Set(
      seedDetails.flatMap((detail) => detail.items.map((item) => item.id)),
    );
    const archiveFixture = seedDetails.find(
      (detail) => detail.justification === "Access for a completed project",
    );
    expect(archiveFixture).toBeDefined();
    if (!archiveFixture) throw new Error("Archive fixture missing");
    expect(referenceIds.has(archiveFixture.id)).toBe(false);
    for (const item of archiveFixture.items) expect(referenceIds.has(item.id)).toBe(false);
    expect(Math.max(...referenceIds)).toBeLessThan(archiveFixture.id);
    const approvalMismatches: string[] = [];
    for (const approval of approvals) {
      const detail = seedDetails.find((entry) => entry.id === approval.requestId);
      if (!detail) continue;
      if (detail.author.id !== approval.author.id)
        approvalMismatches.push(`${approval.requestId}:${approval.itemId}:author`);
      if (!detail.items.some((item) => item.id === approval.itemId))
        approvalMismatches.push(`${approval.requestId}:${approval.itemId}:item`);
    }
    expect(approvalMismatches).toEqual([]);
    const auditMismatches: string[] = [];
    for (const event of audit.items) {
      const match = resolveAuditObjectLink(event)?.match(/^\/requests\/(\d+)$/);
      if (!match?.[1]) continue;
      const detail = seedDetails.find((entry) => entry.id === Number(match[1]));
      if (!detail) continue;
      const itemIds = [
        event.objectType === "request_item" ? event.objectId : undefined,
        event.details.requestItemId,
        event.details.itemId,
      ];
      for (const value of itemIds) {
        const itemId = typeof value === "number" ? value : Number(value);
        if (itemId && !detail.items.some((item) => item.id === itemId))
          auditMismatches.push(`${event.id}:${detail.id}:${itemId}`);
      }
    }
    expect(auditMismatches).toEqual([]);
    const beforeAudit = auditListResponseSchema.parse((await call("/api/audit?limit=100")).body);
    expect(beforeAudit.nextCursor).toBeFalsy();

    const archive = await call(`/api/requests/${DEMO_ARCHIVE_ID_BASE}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comment: "Finished" }),
    });
    expect(archive.status).toBe(200);
    const archived = requestDetailSchema.parse(
      (await call(`/api/requests/${DEMO_ARCHIVE_ID_BASE}`)).body,
    );
    const createdResponse = await call("/api/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        justification: "Independent demo request",
        items: [{ entitlementId: 13, perpetual: true }],
      }),
    });
    expect(createdResponse.status).toBe(201);
    const created = requestDetailSchema.parse(createdResponse.body);
    expect(seedDetails.some((detail) => detail.id === created.id)).toBe(false);
    expect(created.items.every((item) => !seedItemIds.has(item.id))).toBe(true);
    for (const detail of seedDetails) {
      const current = requestDetailSchema.parse((await call(`/api/requests/${detail.id}`)).body);
      expect(current).toEqual(detail.id === archived.id ? archived : detail);
    }
    const archivedList = requestsListResponseSchema.parse(
      (await call("/api/requests?scope=all&archive=archived&limit=100")).body,
    );
    expect(archivedList.items.some((item) => item.id === archived.id)).toBe(true);
    const afterAudit = auditListResponseSchema.parse((await call("/api/audit?limit=100")).body);
    for (const event of beforeAudit.items) expect(afterAudit.items).toContainEqual(event);
    const archiveEvent = afterAudit.items.find(
      (event) => event.action === "request.archived" && event.objectId === archived.id,
    );
    expect(archiveEvent?.details).toMatchObject({ comment: "Finished" });
    expect(beforeAudit.items.some((event) => event.id === archiveEvent?.id)).toBe(false);
    expect(referenceIds.has(archiveEvent?.id ?? 0)).toBe(false);
    expect(archiveEvent?.id).toBeGreaterThan(Math.max(...referenceIds));
    expect(archiveEvent?.id).toBeGreaterThan(
      Math.max(...beforeAudit.items.map((event) => event.id)),
    );
    const details = new Map<number, z.infer<typeof requestDetailSchema> | null>();
    for (let index = 0; index < references.length; index += 1) {
      const ref = references[index];
      if (!ref || details.has(ref.requestId)) continue;
      const response = await call(`/api/requests/${ref.requestId}`);
      expect([200, 404], `GET request ${ref.requestId}`).toContain(response.status);
      const detail = response.status === 200 ? requestDetailSchema.parse(response.body) : null;
      if (detail) expect(detail.id, `GET request ${ref.requestId}`).toBe(ref.requestId);
      details.set(ref.requestId, detail);
    }
    const exceptions = new Set(baseReferenceExceptions);
    const unresolved = references.filter((ref) => {
      const detail = details.get(ref.requestId);
      return (
        (!detail ||
          (ref.itemId !== undefined && !detail.items.some((item) => item.id === ref.itemId))) &&
        !exceptions.has(referenceKey(ref))
      );
    });
    expect(unresolved.map(referenceKey)).toEqual([]);
    const createdDetail = details.get(created.id);
    expect(createdDetail?.id).toBe(created.id);
    expect(createdDetail?.items.map((item) => item.id)).toEqual(
      created.items.map((item) => item.id),
    );
    process.stdout.write(
      `Demo references: ${references.length} occurrences, ${details.size} request GETs\n`,
    );
    expect(observedResponses).toBe(requestedResponses);
    expect(observedRoutes).toEqual(requestedRoutes);
    expect(references.length).toBeGreaterThan(0);
    process.stdout.write(
      `Demo transport: ${observedResponses} responses, ${observedRoutes.size} routes\n`,
    );
  });

  const localizedPersonas = DEMO_PERSONAS.flatMap((persona) =>
    SUPPORTED_LOCALES.map((locale) => [persona, locale] as const),
  );

  it.each(localizedPersonas)(
    "answer every GET route with contract data signed in as %s in %s",
    async (persona, locale) => {
      await signInAs(persona, locale);
      const me = meResponseSchema.parse((await call("/api/me")).body);
      expect({ role: me.role, owner: me.owns.length > 0 }).toEqual(EXPECTED_PROFILE[persona]);
      expect(me.locale).toBe(locale);
      expect(await contractViolations(me.role)).toEqual([]);
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "keeps the %s language chosen in the panel in the mocked profile",
    async (locale) => {
      await signInAs("employee", "en");
      const patch = await call("/api/me", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locale }),
      });
      expect(patch.status).toBe(200);
      expect(meResponseSchema.parse(patch.body).locale).toBe(locale);
      expect(meResponseSchema.parse((await call("/api/me")).body).locale).toBe(locale);
    },
  );

  it("serves browser VPN orders, polling and one-time pickup with contract data", async () => {
    await signInAs("employee", "en");
    const me = meResponseSchema.parse((await call("/api/me")).body);
    const grants = grantsMineResponseSchema.parse((await call("/api/grants/mine")).body);
    const vpnGrants = await Promise.all(
      grants.items
        .filter(({ system }) => system.connectorType === "vpn")
        .map(async (grant) => {
          const devices = await call(`/api/grants/${grant.id}/devices`);
          expect(devices.status).toBe(200);
          return { grant, devices: vpnGrantDevicesResponseSchema.parse(devices.body) };
        }),
    );
    const wireGuard = vpnGrants.find(({ devices }) => devices.endpoint?.protocol === "wireguard");
    if (!wireGuard) throw new Error("The demo has no WireGuard VPN grant");
    const openVpn = vpnGrants.find(({ devices }) => devices.endpoint?.protocol === "openvpn");
    if (!openVpn) throw new Error("The demo has no OpenVPN VPN grant");
    const { grant } = wireGuard;

    vi.stubGlobal("crypto", webcrypto);
    try {
      const keys = await createVpnDownloadKeys();
      const email = await call(`/api/grants/${grant.id}/vpn-profile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery: "email" }),
      });
      expect(email.status).toBe(202);
      const emailTask = taskAcceptedSchema.parse(email.body);
      await call(`/api/tasks/${emailTask.taskId}`);
      const emailDone = await call(`/api/tasks/${emailTask.taskId}`);
      expect(taskResponseSchema.parse(emailDone.body)).toMatchObject({
        operation: "issue_vpn_profile",
        status: "done",
      });

      const order = await call(`/api/grants/${grant.id}/vpn-profile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          delivery: "download",
          deviceName: "Phone",
          devicePublicKey: keys.devicePublicKey,
          recipientKey: keys.recipientKey,
        }),
      });
      expect(order.status).toBe(202);
      const { taskId } = taskAcceptedSchema.parse(order.body);
      const queued = await call(`/api/tasks/${taskId}`);
      const done = await call(`/api/tasks/${taskId}`);
      expect(queued.status).toBe(200);
      expect(done.status).toBe(200);
      expect(taskResponseSchema.parse(queued.body).status).toBe("queued");
      const task = taskResponseSchema.parse(done.body);
      expect(task).toMatchObject({ operation: "issue_vpn_profile", status: "done" });

      const deviceId = task.result?.deviceId;
      if (typeof deviceId !== "string") throw new Error("Expected a string VPN device ID");
      const path = `/api/vpn/devices/${deviceId}/pickup`;
      const pickup = await getResponse(
        demoMockHandlers,
        new Request(`http://localhost${path}`, { method: "POST" }),
      );
      expect(pickup?.status).toBe(200);
      expect(pickup?.headers.get("Cache-Control")).toBe("no-store");
      const { sealed } = vpnProfilePickupResponseSchema.parse(await pickup?.json());
      const profile = await openVpnDownload(
        sealed,
        keys,
        {
          grantId: String(grant.id),
          deviceId,
          taskId: String(taskId),
          personId: String(me.person.id),
        },
        new AbortController().signal,
      );
      expect(profile.startsWith("[Interface]\nPrivateKey = ")).toBe(true);
      expect(profile.includes(VPN_PRIVATE_KEY_PLACEHOLDER)).toBe(false);

      const claimed = await call(path, { method: "POST" });
      expect(claimed.status).toBe(404);
      expect(errorEnvelopeSchema.parse(claimed.body).code).toBe("not_found");

      const rejected = await call(`/api/grants/${openVpn.grant.id}/vpn-profile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          delivery: "download",
          deviceName: "Wrong key",
          devicePublicKey: keys.devicePublicKey,
          recipientKey: keys.recipientKey,
        }),
      });
      expect(rejected.status).toBe(422);
      expect(errorEnvelopeSchema.parse(rejected.body).code).toBe("validation");

      const openVpnKeys = await createVpnDownloadKeys("openvpn");
      const openVpnOrder = await call(`/api/grants/${openVpn.grant.id}/vpn-profile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          delivery: "download",
          deviceName: "Demo OpenVPN",
          devicePublicKey: openVpnKeys.devicePublicKey,
          recipientKey: openVpnKeys.recipientKey,
        }),
      });
      expect(openVpnOrder.status).toBe(202);
      const { taskId: openVpnTaskId } = taskAcceptedSchema.parse(openVpnOrder.body);
      const openVpnQueued = await call(`/api/tasks/${openVpnTaskId}`);
      const openVpnDone = await call(`/api/tasks/${openVpnTaskId}`);
      expect(openVpnQueued.status).toBe(200);
      expect(openVpnDone.status).toBe(200);
      expect(taskResponseSchema.parse(openVpnQueued.body).status).toBe("queued");
      const openVpnTask = taskResponseSchema.parse(openVpnDone.body);
      expect(openVpnTask).toMatchObject({ operation: "issue_vpn_profile", status: "done" });

      const openVpnDeviceId = openVpnTask.result?.deviceId;
      if (typeof openVpnDeviceId !== "string") {
        throw new Error("Expected a string OpenVPN device ID");
      }
      const openVpnPickupPath = `/api/vpn/devices/${openVpnDeviceId}/pickup`;
      const openVpnPickup = await getResponse(
        demoMockHandlers,
        new Request(`http://localhost${openVpnPickupPath}`, { method: "POST" }),
      );
      expect(openVpnPickup?.status).toBe(200);
      expect(openVpnPickup?.headers.get("Cache-Control")).toBe("no-store");
      const { sealed: openVpnSealed } = vpnProfilePickupResponseSchema.parse(
        await openVpnPickup?.json(),
      );
      const openVpnProfile = await openVpnDownload(
        openVpnSealed,
        openVpnKeys,
        {
          grantId: String(openVpn.grant.id),
          deviceId: openVpnDeviceId,
          taskId: String(openVpnTaskId),
          personId: String(me.person.id),
        },
        new AbortController().signal,
      );
      expect(openVpnProfile.startsWith("client\ndev tun\n")).toBe(true);
      expect(openVpnProfile.includes(VPN_PRIVATE_KEY_PLACEHOLDER)).toBe(false);
      const keyBlock = /<key>\n([\s\S]+?)\n<\/key>/.exec(openVpnProfile)?.[1];
      if (!keyBlock) throw new Error("Expected a private key block in the demo .ovpn profile");
      const keyLines = keyBlock.split("\n");
      expect(keyLines[0]).toBe(["-----BEGIN", "PRIVATE", "KEY-----"].join(" "));
      expect(keyLines.at(-1)).toBe(["-----END", "PRIVATE", "KEY-----"].join(" "));
      const parsedKey = createPrivateKey({
        key: Buffer.from(keyLines.slice(1, -1).join(""), "base64"),
        format: "der",
        type: "pkcs8",
      });
      expect(parsedKey.asymmetricKeyType).toBe("ec");
      expect(parsedKey.asymmetricKeyDetails?.namedCurve).toBe("secp384r1");
      expect(
        createPublicKey(parsedKey).export({ format: "der", type: "spki" }).toString("base64"),
      ).toBe(openVpnKeys.devicePublicKey);

      const openVpnClaimed = await call(openVpnPickupPath, { method: "POST" });
      expect(openVpnClaimed.status).toBe(404);
      expect(errorEnvelopeSchema.parse(openVpnClaimed.body).code).toBe("not_found");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serves built-in system marks throughout the catalog and systems list", async () => {
    await signInAs("admin", "en");
    const catalog = catalogListResponseSchema.parse((await call("/api/catalog")).body);
    const systems = adminSystemsListResponseSchema.parse((await call("/api/admin/systems")).body);
    for (const { system } of catalog.items) {
      expect(system.iconAt).toBeUndefined();
      const configured = systems.items.find(({ code }) => code === system.code);
      if (configured) expect(system.mark).toEqual(configured.mark);
    }
    for (const system of systems.items) {
      expect(system.iconAt).toBeUndefined();
      const icon = new Request(`http://localhost/api/systems/${system.code}/icon`);
      expect(await getResponse(demoMockHandlers, icon)).toBeUndefined();
    }
  });

  it("uses the profile locale and the same identity in people, requests and users", async () => {
    await signInAs("admin", "en");

    async function expectPerson(
      query: string,
      expected: Pick<PersonSummary, "fullName" | "login" | "title" | "team">,
    ) {
      const me = meResponseSchema.parse((await call("/api/me")).body);
      expect(me.person).toMatchObject(expected);
      const search = `?q=${encodeURIComponent(query)}`;
      const person = await first(`/api/people${search}`, peopleListResponseSchema);
      expect(person).toMatchObject(me.person);

      const requests = requestsListResponseSchema.parse(
        (await call(`/api/requests${search}`)).body,
      );
      expect(
        requests.items.some(({ author, beneficiary }) =>
          [author, beneficiary].some(
            ({ id, fullName, login, team, title }) =>
              id === person.id &&
              fullName === person.fullName &&
              login === person.login &&
              team === person.team &&
              title === person.title,
          ),
        ),
      ).toBe(true);

      const user = await first(`/api/admin/users${search}`, adminUsersListResponseSchema);
      expect(user.name).toBe(person.fullName);
      expect(user.person).toMatchObject(me.person);
    }

    await expectPerson("Christofi", {
      fullName: "Leni Christofi",
      login: "leni.christofi",
      team: "Platform",
      title: "Staff Engineer",
    });
    expect(
      await call("/api/me", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locale: "ru" }),
      }),
    ).toMatchObject({ status: 200 });
    await expectPerson("Соколова", {
      fullName: "Елена Соколова",
      login: "elena.sokolova",
      team: "Платформа",
      title: "Ведущий инженер",
    });
  });

  it("links a request participant to the matching person card", async () => {
    await signInAs("admin", "en");
    const request = await first("/api/requests?q=andreo", requestsListResponseSchema);
    const participant = [request.author, request.beneficiary].find(
      (person) => person.login === "nikos.andreou",
    );
    expect(participant).toBeDefined();
    const card = personCardSchema.parse((await call(`/api/people/${participant?.id}`)).body);
    expect(card.person).toMatchObject(participant ?? {});
  });

  it.each([
    ["en", "Theo Georgiou", "theo.georgiou"],
    ["ru", "Олег Кузнецов", "oleg.kuznetsov"],
  ] as const)(
    "shows the localized approver in audit details in %s",
    async (locale, fullName, login) => {
      await signInAs("admin", locale);
      const approver = personCardSchema.parse((await call("/api/people/2")).body).person;
      expect(approver).toMatchObject({ fullName, login });

      const audit = auditListResponseSchema.parse((await call("/api/audit")).body);
      const approvalEvents = audit.items.filter(
        ({ details }) => typeof details.approvedBy === "string",
      );
      expect(approvalEvents.length).toBeGreaterThan(0);
      for (const { details } of approvalEvents) {
        expect(details.approvedBy).toBe(approver.fullName);
      }
      expect(approvalEvents.some(({ actorLogin }) => actorLogin === approver.login)).toBe(true);
    },
  );

  it("lists grant and person VPN devices including imported ones and updates state on revoke", async () => {
    await signInAs("employee", "en");
    const grantDevicesBefore = vpnGrantDevicesResponseSchema.parse(
      (await call("/api/grants/117/devices")).body,
    );
    expect(grantDevicesBefore.items.some((device) => device.origin === "imported")).toBe(true);

    // Non-admin cannot read person VPN devices or revoke another person's device
    const forbiddenList = await call("/api/people/1/vpn-devices");
    expect(forbiddenList.status).toBe(403);
    expect(errorEnvelopeSchema.parse(forbiddenList.body).details?.reason).toBe("admin_required");

    const forbiddenRevoke = await call("/api/vpn/devices/19004", { method: "DELETE" });
    expect(forbiddenRevoke.status).toBe(403);
    expect(errorEnvelopeSchema.parse(forbiddenRevoke.body).details?.reason).toBe("holder_only");

    // Issue a new emailed device on grant 117, then revoke it and verify state updates
    const created = await call("/api/grants/117/vpn-profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delivery: "email" }),
    });
    expect(created.status).toBe(202);
    const { taskId: createTaskId } = taskAcceptedSchema.parse(created.body);

    const grantDevicesAfterAdd = vpnGrantDevicesResponseSchema.parse(
      (await call("/api/grants/117/devices")).body,
    );
    expect(grantDevicesAfterAdd.items.some((device) => device.id === createTaskId)).toBe(true);

    // Admin sees person 1's devices (including imported and newly created) and person 2's imported device
    window.sessionStorage.clear();
    await signInAs("admin", "en");
    const person1Before = vpnDevicesResponseSchema.parse(
      (await call("/api/people/1/vpn-devices")).body,
    );
    expect(person1Before.items.some((device) => device.origin === "imported")).toBe(true);
    expect(person1Before.items.some((device) => device.id === createTaskId)).toBe(true);

    const person2Devices = vpnDevicesResponseSchema.parse(
      (await call("/api/people/2/vpn-devices")).body,
    );
    expect(person2Devices.items.some((device) => device.origin === "imported")).toBe(true);

    const revoked = await call(`/api/vpn/devices/${createTaskId}`, { method: "DELETE" });
    expect(revoked.status).toBe(202);
    const { taskId: revokeTaskId } = taskAcceptedSchema.parse(revoked.body);
    await call(`/api/tasks/${revokeTaskId}`);
    const revokeTask = taskResponseSchema.parse((await call(`/api/tasks/${revokeTaskId}`)).body);
    expect(revokeTask).toMatchObject({ operation: "sync_grant", status: "done" });

    const grantDevicesAfterRevoke = vpnGrantDevicesResponseSchema.parse(
      (await call("/api/grants/117/devices")).body,
    );
    expect(grantDevicesAfterRevoke.items.some((device) => device.id === createTaskId)).toBe(false);

    const person1AfterRevoke = vpnDevicesResponseSchema.parse(
      (await call("/api/people/1/vpn-devices")).body,
    );
    expect(person1AfterRevoke.items.some((device) => device.id === createTaskId)).toBe(false);

    const missing = await call(`/api/vpn/devices/${createTaskId}`, { method: "DELETE" });
    expect(missing.status).toBe(404);
    expect(errorEnvelopeSchema.parse(missing.body).code).toBe("not_found");
  });
});

it("paginates newly archived demo audit events newest first", async () => {
  recordArchivedRequest(725, "First", "2040-01-01T10:00:00Z");
  recordArchivedRequest(726, "Second", "2040-01-01T10:01:00Z");
  const handlers = createAuditMockHandlers([]);
  const firstResponse = await getResponse(
    handlers,
    new Request("http://localhost/api/audit?limit=1"),
  );
  if (!firstResponse) throw new Error("Missing audit response");
  const first = auditListResponseSchema.parse(await firstResponse.json());
  expect(first.items[0]?.objectId).toBe(726);
  expect(first.nextCursor).toBeTruthy();
  const secondResponse = await getResponse(
    handlers,
    new Request(
      `http://localhost/api/audit?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
    ),
  );
  if (!secondResponse) throw new Error("Missing second audit response");
  const second = auditListResponseSchema.parse(await secondResponse.json());
  expect(second.items[0]?.objectId).toBe(725);
});
