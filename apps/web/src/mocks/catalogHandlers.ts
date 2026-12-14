import {
  type AdminEntitlementDetail,
  type CatalogItem,
  type Coverage,
  type CreateRequestItemInput,
  catalogTagsInputSchema,
  type EntitlementHolder,
  gitlabImportAccessLevelSchema,
  type MyGrant,
  type PersonDirectoryItem,
  type RequestDetail,
  type SystemListItem,
  type SystemSummaryRef,
} from "@dopusk/contract";
import {
  createCatalogDetail,
  createCatalogItem,
  createEntitlementHolder,
  createGitLabSystemRef,
  createOwnerPerson,
  createPersonDirectoryItem,
  createPersonSummary,
  createRequestDetail,
  createRequestItemDetail,
  createSecondPersonSummary,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { BILLING_APPLICATION, GRAFANA_APPLICATION, PLATFORM_APPLICATION } from "./applicationData";
import { readTagFilter, tagCounts, tagValidationError } from "./catalogTags";
import { getMockScenario } from "./controller";
import { coverageEditorNameParts, coverageViewerPosition } from "./coverageHandlers";
import { getMockAccessLevels } from "./grantLevels";
import { kubernetesMockEntitlement } from "./kubernetes";
import { getMockPersonById } from "./people";
import { getMockActor } from "./sessionHandlers";
import { vpnMockSystem } from "./vpn";

const SONAR_SYSTEM: SystemSummaryRef = {
  code: "sonarqube",
  name: "SonarQube",
  mark: 7,
};

const ANALYTICS_DB_SYSTEM: SystemSummaryRef = {
  code: "analytics-db",
  name: "Analytics DB",
  mark: 3,
};

const OFFICE_VPN_SYSTEM: SystemSummaryRef = {
  code: vpnMockSystem.code,
  name: vpnMockSystem.name,
  mark: vpnMockSystem.mark,
};

const KEYCLOAK_SYSTEM = createSystemSummaryRef();
const GITLAB_SYSTEM = createGitLabSystemRef();

const MOCK_CATALOG_SYSTEMS: readonly SystemListItem[] = [
  { ...ANALYTICS_DB_SYSTEM, type: "postgres" },
  { ...GITLAB_SYSTEM, type: "gitlab" },
  { ...KEYCLOAK_SYSTEM, type: "keycloak" },
  { ...kubernetesMockEntitlement.system, type: "kubernetes" },
  { ...OFFICE_VPN_SYSTEM, type: vpnMockSystem.type },
  { ...SONAR_SYSTEM, type: "sonarqube" },
];

const MOCK_PEOPLE: readonly PersonDirectoryItem[] = [
  createPersonDirectoryItem({
    id: 1,
    login: "elena.sokolova",
    fullName: "Elena Sokolova",
    kind: "employee",
    status: "active",
    title: "Staff Engineer",
    team: "Platform",
    email: "elena.sokolova@example.com",
  }),
  createPersonDirectoryItem({
    id: 2,
    login: "oleg.kuznetsov",
    fullName: "Oleg Kuznetsov",
    kind: "employee",
    status: "active",
    title: "Engineering Manager",
    team: "Platform",
    email: "oleg.kuznetsov@example.com",
  }),
  createPersonDirectoryItem({
    id: 3,
    login: "alex.miller",
    fullName: "Alex Miller",
    kind: "employee",
    status: "active",
    title: "Backend Developer",
    team: "Core API",
    email: "alex.miller@example.com",
  }),
  createPersonDirectoryItem({
    id: 4,
    login: "maria.orlova",
    fullName: "Maria Orlova",
    kind: "employee",
    status: "active",
    title: "Security Engineer",
    team: "Security",
    email: "maria.orlova@example.com",
  }),
  createPersonDirectoryItem({
    id: 5,
    login: "timur.akhmetov",
    fullName: "Timur Akhmetov",
    kind: "guest",
    status: "active",
    title: "External Consultant",
    team: "Integration",
    email: "timur.akhmetov@example.net",
  }),
  createPersonDirectoryItem({
    id: 6,
    login: "dmitry.volkov",
    fullName: "Dmitry Volkov",
    kind: "employee",
    status: "active",
    title: "SRE Lead",
    team: "Infrastructure",
    email: "dmitry.volkov@example.com",
  }),
  createPersonDirectoryItem({
    id: 7,
    login: "anna.smirnova",
    fullName: "Anna Smirnova",
    kind: "employee",
    status: "disabled",
    title: "Former Analyst",
    team: "Analytics",
    email: "anna.smirnova@example.com",
  }),
];

const OWNER_OLEG = createOwnerPerson();
const OWNER_MARIA = createOwnerPerson({
  id: 4,
  login: "maria.orlova",
  fullName: "Maria Orlova",
  inherited: true,
});
const OWNER_DMITRY = createOwnerPerson({
  id: 6,
  login: "dmitry.volkov",
  fullName: "Dmitry Volkov",
  inherited: false,
});

export const BASE_CATALOG_ITEMS: readonly CatalogItem[] = [
  createCatalogItem({
    id: 10,
    system: KEYCLOAK_SYSTEM,
    application: GRAFANA_APPLICATION,
    code: "grafana-editor",
    name: "Grafana Editor",
    description: "Create and edit observability dashboards",
    location: { kind: "group", path: "observability / grafana-editor" },
    nameParts: coverageEditorNameParts,
    owners: [OWNER_OLEG, OWNER_MARIA],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 56,
  }),
  createCatalogItem({
    ...coverageViewerPosition,
    system: KEYCLOAK_SYSTEM,
    application: GRAFANA_APPLICATION,
    description: undefined,
  }),
  createCatalogItem({
    id: 11,
    system: GITLAB_SYSTEM,
    application: PLATFORM_APPLICATION,
    code: "platform-maintainers",
    name: "Platform Maintainer",
    description: "Maintainer role in platform repositories and CI settings",
    location: { kind: "group", path: "platform / core" },
    owners: [OWNER_DMITRY],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 2,
    holdersCount: 4,
  }),
  createCatalogItem({
    id: 12,
    system: KEYCLOAK_SYSTEM,
    application: GRAFANA_APPLICATION,
    code: "grafana-viewers",
    name: "Grafana Viewer",
    description: "Read-only access to Grafana dashboards",
    location: { kind: "group", path: "observability / grafana-viewers" },
    owners: [OWNER_OLEG],
    term: { perpetual: true },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 38,
  }),
  createCatalogItem({
    id: 13,
    system: GITLAB_SYSTEM,
    managedBy: "leads",
    levels: ["developer"],
    defaultLevel: "developer",
    application: PLATFORM_APPLICATION,
    code: "backend-developers",
    name: "Backend Developer",
    description: "Developer access to backend services group",
    location: { kind: "group", path: "engineering / backend" },
    owners: [OWNER_DMITRY, OWNER_OLEG],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 19,
  }),
  createCatalogItem({
    id: 14,
    system: KEYCLOAK_SYSTEM,
    code: "vpn-operators",
    name: "VPN Operator",
    description: "Privileged access to production VPN gateway",
    location: { kind: "group", path: "security / vpn-operators" },
    owners: [OWNER_MARIA],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 2,
    holdersCount: 6,
  }),
  createCatalogItem({
    id: 15,
    system: SONAR_SYSTEM,
    code: "sonar-analysts",
    name: "SonarQube Quality Analyst",
    description: "Review quality gates and security hotspots",
    tags: ["quality", "shared"],
    owners: [OWNER_MARIA],
    term: { perpetual: true },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 11,
  }),
  createCatalogItem({
    id: 16,
    system: GITLAB_SYSTEM,
    levels: ["maintainer"],
    defaultLevel: "maintainer",
    code: "release-approvers",
    name: "Release Approver",
    description: "Approve protected release tags and deployments",
    location: { kind: "project", path: "platform / release-pipeline" },
    owners: [],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 2,
    holdersCount: 3,
  }),
  createCatalogItem({
    id: 17,
    system: SONAR_SYSTEM,
    code: "sonar-admins",
    name: "SonarQube Project Admin",
    description: "Configure project rules and webhooks in SonarQube",
    owners: [OWNER_DMITRY],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 1,
    holdersCount: 2,
  }),
  createCatalogItem({
    id: 18,
    system: KEYCLOAK_SYSTEM,
    application: BILLING_APPLICATION,
    code: "billing-readers",
    name: "Billing Read-Only",
    description: "Read-only access to billing reports",
    location: { kind: "group", path: "finance / billing-readers" },
    owners: [OWNER_OLEG],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 8,
  }),
  createCatalogItem({
    id: kubernetesMockEntitlement.id,
    system: kubernetesMockEntitlement.system,
    code: kubernetesMockEntitlement.code,
    name: kubernetesMockEntitlement.name,
    description: kubernetesMockEntitlement.description,
    location: { path: "team-a" },
    term: kubernetesMockEntitlement.term,
    approvalClass: kubernetesMockEntitlement.approvalClass,
    approvalsRequired: kubernetesMockEntitlement.approvalsRequired,
    holdersCount: kubernetesMockEntitlement.activeGrantsCount,
  }),
  createCatalogItem({
    id: 20,
    system: ANALYTICS_DB_SYSTEM,
    code: "analytics-ro",
    name: "Analytics Read-Only",
    description: "Read-only SQL role on the analytics replica",
    location: { kind: "role", path: "analytics_ro" },
    owners: [OWNER_DMITRY],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 14,
  }),
  createCatalogItem({
    id: 21,
    system: OFFICE_VPN_SYSTEM,
    code: "office-vpn-access",
    name: "Office VPN Access",
    description: "Remote access profile for corporate internal networks",
    location: { path: "office" },
    owners: [OWNER_MARIA],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 42,
  }),
];

const MS_PER_DAY = 86_400_000;

// Grant terms are whole UTC days from today, read on each request, so the demo does not age.
function isoInDays(days: number): string {
  const today = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY;
  return new Date(today + days * MS_PER_DAY).toISOString();
}

const GRANTS_BY_PERSON: Record<
  number,
  Record<number, { grantId: number; expiresInDays?: number }>
> = {
  1: {
    12: { grantId: 101 },
    15: { grantId: 102, expiresInDays: 8 },
    16: { grantId: 103 },
  },
  2: {
    10: { grantId: 201, expiresInDays: 54 },
    12: { grantId: 202 },
  },
  3: {
    10: { grantId: 301, expiresInDays: 105 },
    13: { grantId: 302, expiresInDays: 125 },
  },
  5: {
    12: { grantId: 501 },
  },
};

const PENDING_BY_PERSON: Record<number, Record<number, number>> = {
  1: { 12: 215, 18: 214 },
  2: { 11: 215 },
  3: { 14: 216 },
  5: { 10: 217 },
};

function catalogGrantForPerson(
  entitlementId: number,
  personId: number,
  getKubernetesGrant: () => MyGrant | undefined,
) {
  if (entitlementId === kubernetesMockEntitlement.id && personId === 1) {
    const grant = getKubernetesGrant();
    return grant ? { grantId: grant.id, expiresAt: grant.expiresAt } : undefined;
  }
  const mine = GRANTS_BY_PERSON[personId]?.[entitlementId];
  if (!mine) return undefined;
  return {
    grantId: mine.grantId,
    ...(mine.expiresInDays !== undefined && { expiresAt: isoInDays(mine.expiresInDays) }),
  };
}

function enrichCatalogForPerson(
  item: CatalogItem,
  personId: number,
  getKubernetesGrant: () => MyGrant | undefined,
): CatalogItem {
  const mine = catalogGrantForPerson(item.id, personId, getKubernetesGrant);
  const pendingItemId = PENDING_BY_PERSON[personId]?.[item.id];
  return {
    ...item,
    ...(mine ? { mine } : {}),
    ...(pendingItemId ? { pendingItemId, pendingRequestId: pendingItemId } : {}),
  };
}

function withCatalogAccessPolicy(
  item: CatalogItem,
  detail: AdminEntitlementDetail | undefined,
): CatalogItem {
  if (!detail || item.system.code !== detail.system.code) return item;
  const policy = getMockAccessLevels(detail);
  return {
    ...item,
    managedBy: detail.managedBy,
    nameParts: detail.nameParts ?? item.nameParts,
    ...(policy ? { defaultLevel: policy.defaultLevel, levels: policy.levels } : {}),
  };
}

function visibleTags(item: CatalogItem, detail: AdminEntitlementDetail | undefined): string[] {
  if (!detail) return item.tags;
  return detail.isRequestable && !detail.retired ? detail.tags : [];
}

function visibleCoverage(
  itemId: number,
  personId: number,
  getAdminEntitlement: (id: number) => AdminEntitlementDetail | undefined,
  getKubernetesGrant: () => MyGrant | undefined,
): Coverage | undefined {
  const actor = getMockActor();
  const links = getAdminEntitlement(itemId)?.covers.includedIn ?? [];
  const levels: readonly string[] = gitlabImportAccessLevelSchema.options;
  return links
    .flatMap(({ id, name, source }) => {
      const grant = catalogGrantForPerson(id, personId, getKubernetesGrant);
      if (!grant || (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= Date.now()))
        return [];
      if (
        actor.person.id !== personId &&
        actor.role !== "admin" &&
        !actor.owns.includes(id) &&
        !getAdminEntitlement(id)?.owners.some((owner) => owner.id === actor.person.id)
      )
        return [];
      const level = source === "structure" ? "maintainer" : undefined;
      return [{ by: { id, name }, source, until: grant.expiresAt, level }];
    })
    .sort((a, b) => {
      const rank = levels.indexOf(b.level ?? "") - levels.indexOf(a.level ?? "");
      if (rank) return rank;
      if (a.until !== b.until) {
        if (!a.until) return -1;
        if (!b.until) return 1;
        return b.until.localeCompare(a.until);
      }
      return a.by.id - b.by.id;
    })[0];
}

export const createCatalogMockHandlers = (
  getAdminEntitlement: (id: number) => AdminEntitlementDetail | undefined,
  saveCreatedRequest: (detail: RequestDetail) => RequestDetail,
  getKubernetesGrant: () => MyGrant | undefined,
) => [
  http.get("*/api/systems", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json({
      items: [...MOCK_CATALOG_SYSTEMS],
    });
  }),

  http.get("*/api/catalog/tags", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const system = new URL(request.url).searchParams.get("system");
    const items = BASE_CATALOG_ITEMS.filter((item) => !system || item.system.code === system);
    return HttpResponse.json(
      tagCounts(items.map((item) => ({ tags: visibleTags(item, getAdminEntitlement(item.id)) }))),
    );
  }),

  http.get("*/api/catalog", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const search = new URL(request.url).searchParams;
    const systemFilter = search.get("system")?.trim();
    const queryFilter = search.get("q")?.trim().toLowerCase();
    const tags = readTagFilter(search);
    const validatedTags = catalogTagsInputSchema.safeParse(tags);
    if (!validatedTags.success) return tagValidationError(validatedTags.error, "tag");
    const applicationId = search.get("applicationId");
    const forRaw = search.get("for");
    const forPersonId =
      forRaw && Number.isInteger(Number(forRaw)) && Number(forRaw) > 0
        ? Number(forRaw)
        : getMockActor().person.id;
    const limitRaw = Number(search.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 50;
    const cursorRaw = Number(search.get("cursor") ?? "0");
    const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;

    const filtered = BASE_CATALOG_ITEMS.map((item) => {
      const detail = getAdminEntitlement(item.id);
      return {
        ...enrichCatalogForPerson(
          withCatalogAccessPolicy(item, detail),
          forPersonId,
          getKubernetesGrant,
        ),
        covered: visibleCoverage(item.id, forPersonId, getAdminEntitlement, getKubernetesGrant),
        tags: visibleTags(item, detail),
      };
    }).filter((item) => {
      if (systemFilter && item.system.code !== systemFilter) return false;
      if (applicationId && item.application?.id !== applicationId) return false;
      if (!tags.every((tag) => item.tags.includes(tag))) return false;
      if (queryFilter) {
        const externalObject = getAdminEntitlement(item.id)?.externalObject ?? "";
        return [item.name, item.code, item.description ?? "", externalObject, ...item.tags].some(
          (field) => field.toLowerCase().includes(queryFilter),
        );
      }
      return true;
    });

    const slice = filtered.slice(offset, offset + limit);
    const nextCursor =
      offset + slice.length < filtered.length ? String(offset + slice.length) : null;

    return HttpResponse.json({
      items: slice,
      nextCursor,
    });
  }),

  http.get("*/api/catalog/:id", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = Number(params.id);
    const found = BASE_CATALOG_ITEMS.find((item) => item.id === id);
    if (!found) return undefined;
    const adminDetail = getAdminEntitlement(id);
    const { person, role, owns } = getMockActor();
    const detail = withCatalogAccessPolicy(found, adminDetail);
    return HttpResponse.json(
      createCatalogDetail({
        ...(id === kubernetesMockEntitlement.id
          ? {
              ...enrichCatalogForPerson(detail, person.id, getKubernetesGrant),
              holdersCount: getKubernetesGrant() ? 1 : 0,
            }
          : { ...detail, holdersCount: found.holdersCount ?? 0 }),
        covered: visibleCoverage(id, person.id, getAdminEntitlement, getKubernetesGrant),
        holdersVisible: true,
        ...(adminDetail && {
          description: adminDetail.description,
          details: adminDetail.details,
          owners: adminDetail.owners,
          tags: adminDetail.draft && role !== "admin" && !owns.includes(id) ? [] : adminDetail.tags,
          applyState: adminDetail.applyState,
          lastApplyError: adminDetail.lastApplyError,
          reconcileMode: adminDetail.reconcileMode,
          effectiveMode: adminDetail.effectiveMode,
          ceiling: adminDetail.ceiling,
        }),
      }),
    );
  }),

  http.get("*/api/entitlements/:id/holders", ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = Number(params.id);
    if (id === 11) return undefined;
    if (id === 16) {
      return HttpResponse.json({ items: [], nextCursor: null });
    }
    if (id === kubernetesMockEntitlement.id) {
      const grant = getKubernetesGrant();
      const items = grant
        ? [
            createEntitlementHolder({
              grantId: grant.id,
              level: grant.level,
              validFrom: grant.validFrom,
              expiresAt: grant.expiresAt,
              origin: grant.origin,
              status: grant.status,
            }),
          ]
        : [];
      return HttpResponse.json({ items, nextCursor: null });
    }
    const validFrom = isoInDays(-26);
    const items: EntitlementHolder[] = [
      createEntitlementHolder({
        person: createPersonSummary(),
        grantId: 101,
        origin: "request",
        validFrom,
        expiresAt: isoInDays(90),
      }),
      createEntitlementHolder({
        person: createSecondPersonSummary(),
        grantId: 102,
        origin: "import",
        validFrom,
        expiresAt: undefined,
      }),
      createEntitlementHolder({
        person: createPersonSummary({
          id: 3,
          login: "alex.miller",
          fullName: "Alex Miller",
          title: "Backend Developer",
          team: "Core API",
        }),
        grantId: 103,
        origin: "request",
        validFrom,
        expiresAt: isoInDays(105),
        ...(id === 11 && { status: "revoking", lastRevokeError: "system_denied" }),
      }),
      ...Array.from({ length: 53 }, (_, index) => {
        const grantId = 1001 + index;
        return createEntitlementHolder({
          person: createPersonSummary({
            id: 100 + index,
            login: `holder.${index + 1}`,
            fullName: `Holder ${index + 1}`,
            title: "Engineer",
            team: "Platform",
          }),
          grantId,
          origin: index % 2 === 0 ? "request" : "import",
          validFrom,
          expiresAt: index % 3 === 0 ? undefined : isoInDays(105),
        });
      }),
    ];
    const search = new URL(request.url).searchParams;
    const limitRaw = Number(search.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
    const cursorRaw = Number(search.get("cursor") ?? "0");
    const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
    const slice = items.slice(offset, offset + limit);
    const nextCursor = offset + slice.length < items.length ? String(offset + slice.length) : null;
    return HttpResponse.json({ items: slice, nextCursor });
  }),

  http.get("*/api/people", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const search = new URL(request.url).searchParams;
    const q = search.get("q")?.trim().toLowerCase() ?? "";
    const status = search.get("status")?.trim();
    const kind = search.get("kind")?.trim();
    const limitRaw = Number(search.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 50;

    const items = MOCK_PEOPLE.filter((person) => {
      if (status && person.status !== status) return false;
      if (kind && person.kind !== kind) return false;
      if (q) {
        const hay = `${person.fullName} ${person.login}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).slice(0, limit);

    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.post("*/api/requests", async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const body = (await request.json().catch(() => ({}))) as {
      beneficiaryId?: number;
      justification?: string;
      items?: CreateRequestItemInput[];
    };

    const items = Array.isArray(body.items) ? body.items : [];
    const beneficiaryId =
      typeof body.beneficiaryId === "number" ? body.beneficiaryId : getMockActor().person.id;
    const person =
      import.meta.env.MODE === "demo"
        ? getMockPersonById(beneficiaryId)
        : MOCK_PEOPLE.find((p) => p.id === beneficiaryId);
    const beneficiary = person ?? createPersonSummary({ id: beneficiaryId });

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      if (catalogGrantForPerson(item.entitlementId, beneficiaryId, getKubernetesGrant)) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Access already granted",
            details: {
              reason: "open_grant_exists",
              issues: [{ path: `items.${idx}`, message: "open_grant_exists" }],
            },
          },
          { status: 409 },
        );
      }
      const base = BASE_CATALOG_ITEMS.find((e) => e.id === item.entitlementId);
      const entitlement = base && withCatalogAccessPolicy(base, getAdminEntitlement(base.id));
      if (item.level !== undefined && !entitlement?.levels?.includes(item.level)) {
        return HttpResponse.json(
          {
            code: "validation",
            message: "Access level outside the allowed range",
            details: {
              reason: "level_not_allowed",
              issues: [{ path: `items.${idx}.level`, message: "level_not_allowed" }],
            },
          },
          { status: 422 },
        );
      }
      const covered = visibleCoverage(
        item.entitlementId,
        beneficiaryId,
        getAdminEntitlement,
        getKubernetesGrant,
      );
      const level = item.level ?? entitlement?.defaultLevel;
      const levels: readonly string[] = gitlabImportAccessLevelSchema.options;
      if (covered?.level && level && levels.indexOf(level) < levels.indexOf(covered.level)) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Selected level is below the inherited level",
            details: {
              reason: "level_below_inherited",
              issues: [{ path: `items.${idx}.level`, message: "level_below_inherited" }],
            },
          },
          { status: 409 },
        );
      }
      if (
        covered &&
        covered.level === level &&
        (!covered.until ||
          (item.requestedUntil && Date.parse(covered.until) >= Date.parse(item.requestedUntil))) &&
        !body.justification?.trim()
      ) {
        return HttpResponse.json(
          {
            code: "validation",
            message: "Justification is required",
            details: { issues: [{ path: "justification", message: "Justification is required" }] },
          },
          { status: 422 },
        );
      }
      if (entitlement?.term.maxDays && item.requestedUntil) {
        const maxDate = new Date();
        maxDate.setDate(maxDate.getDate() + entitlement.term.maxDays + 1);
        if (new Date(item.requestedUntil).getTime() > maxDate.getTime()) {
          return HttpResponse.json(
            {
              code: "validation",
              message: "Duration exceeds maximum",
              details: {
                reason: "term_passed",
                issues: [{ path: `items.${idx}.requestedUntil`, message: "term_passed" }],
              },
            },
            { status: 422 },
          );
        }
      }
    }

    const requestItems = items.map((input) => {
      const base = BASE_CATALOG_ITEMS.find((e) => e.id === input.entitlementId);
      const ent = base && withCatalogAccessPolicy(base, getAdminEntitlement(base.id));
      const level = input.level ?? ent?.defaultLevel;
      const covered = visibleCoverage(
        input.entitlementId,
        beneficiaryId,
        getAdminEntitlement,
        getKubernetesGrant,
      );
      return createRequestItemDetail({
        level,
        covered: covered?.level === level ? covered : undefined,
        requestedUntil: input.perpetual ? undefined : input.requestedUntil,
        entitlement: ent
          ? {
              id: ent.id,
              code: ent.code,
              name: ent.name,
              system: ent.system,
              approvalClass: ent.approvalClass,
              approvalsRequired: ent.approvalsRequired,
            }
          : undefined,
      });
    });

    return HttpResponse.json(
      saveCreatedRequest(
        createRequestDetail({
          author: createPersonSummary(),
          beneficiary,
          justification: typeof body.justification === "string" ? body.justification : "",
          items: requestItems,
        }),
      ),
      { status: 201 },
    );
  }),
];
