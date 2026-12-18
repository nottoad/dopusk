import type {
  AdminEntitlementDetail,
  CatalogDetail,
  MyGrant,
  RequestDetail,
} from "@dopusk/contract";
import {
  createCatalogDetail,
  createGitLabSystemRef,
  createOwnerPerson,
  createRequestDetail,
  createRequestItemDetail,
  createSecondPersonSummary,
  createSystemSummaryRef,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getDevAdminSettings } from "./adminHandlers";
import { getMockScenario } from "./controller";
import { getMockDatabasePasswordLastDeliveredAt } from "./databasePassword";
import { githubMockEntitlement, githubMockSystem } from "./githubHandlers";
import { getMockAccessLevels, submitMockGrantLevel } from "./grantLevels";
import {
  kubernetesMockEntitlement,
  kubernetesMockGrantId,
  kubernetesMockPrefix,
} from "./kubernetes";
import { getMockGrantLevelChange } from "./requestsHandlers";
import { getMockActor } from "./sessionHandlers";
import { demoOpenVpnGrant, demoVpnGrant } from "./vpnDownload";

const INITIAL_ACTIVE_GRANTS: readonly MyGrant[] = [
  {
    id: 111,
    entitlement: {
      id: githubMockEntitlement.id,
      code: githubMockEntitlement.code,
      name: githubMockEntitlement.name,
      approvalClass: githubMockEntitlement.approvalClass,
      term: { perpetual: true },
    },
    system: { ...githubMockEntitlement.system, connectorType: githubMockSystem.type },
    status: "active",
    level: githubMockEntitlement.externalRef.level,
    validFrom: MOCK_NOW,
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: kubernetesMockGrantId,
    entitlement: {
      id: kubernetesMockEntitlement.id,
      code: kubernetesMockEntitlement.code,
      name: kubernetesMockEntitlement.name,
      approvalClass: kubernetesMockEntitlement.approvalClass,
      term: kubernetesMockEntitlement.term,
    },
    system: kubernetesMockEntitlement.system,
    status: "active",
    level: kubernetesMockEntitlement.externalRef.level,
    validFrom: MOCK_NOW,
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: true,
  },
  {
    id: 101,
    entitlement: {
      id: 10,
      code: "grafana-admins",
      name: "Grafana Admin",
      approvalClass: "privileged",
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    },
    system: createSystemSummaryRef({
      code: "grafana",
      name: "Grafana",
      mark: 0,
      iconAt: undefined,
    }),
    link: { url: "https://grafana.example.com/", source: "manual", label: "Grafana" },
    status: "active",
    validFrom: "2026-10-28T10:00:00Z",
    expiresAt: "2026-11-27T23:59:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: true,
    canChangeLevel: false,
  },
  {
    id: 102,
    covered: {
      by: { id: 12, name: "Platform Maintainer" },
      source: "structure",
      level: "maintainer",
      until: "2026-12-18T00:00:00Z",
    },
    entitlement: {
      id: 11,
      code: "platform-oncall",
      name: "Platform On-call",
      approvalClass: "standard",
      term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    },
    system: createGitLabSystemRef({ iconAt: undefined }),
    link: { url: "https://gitlab.example.com/platform/on-call", source: "snapshot" },
    status: "active",
    level: "developer",
    validFrom: "2026-09-07T09:00:00Z",
    expiresAt: "2026-12-06T00:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: true,
    canChangeLevel: true,
  },
  {
    id: 103,
    entitlement: {
      id: 12,
      code: "platform-maintainers",
      name: "Platform Maintainer",
      approvalClass: "privileged",
      term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    },
    system: createGitLabSystemRef({ iconAt: undefined }),
    link: { url: "https://gitlab.example.com/platform", source: "snapshot" },
    status: "active",
    validFrom: "2026-09-19T12:00:00Z",
    expiresAt: "2026-12-18T00:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: true,
    canChangeLevel: false,
  },
  {
    id: 104,
    entitlement: {
      id: 13,
      code: "grafana-editor",
      name: "Dashboard Editor",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createSystemSummaryRef({
      code: "grafana",
      name: "Grafana",
      mark: 0,
      iconAt: undefined,
    }),
    link: { url: "https://grafana.example.com/", source: "manual", label: "Grafana" },
    status: "active",
    validFrom: "2026-08-14T11:30:00Z",
    approvedBy: [],
    origin: "import",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 105,
    entitlement: {
      id: 14,
      code: "backend-developers",
      name: "Backend Developer",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createGitLabSystemRef({ iconAt: undefined }),
    link: { url: "https://gitlab.example.com/platform/backend", source: "snapshot" },
    status: "active",
    validFrom: "2026-09-01T08:15:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 106,
    entitlement: {
      id: 15,
      code: "sonar-analysts",
      name: "Quality Analyst",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createSystemSummaryRef({
      code: "sonarqube",
      name: "SonarQube",
      mark: 7,
      iconAt: undefined,
    }),
    link: { url: "https://sonar.example.com/", source: "manual" },
    status: "active",
    validFrom: "2026-09-10T10:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 107,
    entitlement: {
      id: 16,
      code: "release-approvers",
      name: "Release Approver",
      approvalClass: "privileged",
      term: { perpetual: true },
    },
    system: createSystemSummaryRef({
      code: "keycloak",
      name: "Keycloak",
      mark: 9,
      iconAt: undefined,
    }),
    status: "pending",
    validFrom: "2026-11-27T12:20:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 108,
    entitlement: {
      id: 17,
      code: "vpn-operators",
      name: "VPN Operator",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createSystemSummaryRef({
      code: "keycloak",
      name: "Keycloak",
      mark: 9,
      iconAt: undefined,
    }),
    status: "revoking",
    lastRevokeError: "system_denied",
    validFrom: "2026-07-05T14:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 109,
    entitlement: {
      id: 18,
      code: "frontend-developers",
      name: "Frontend Developer",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createGitLabSystemRef({ iconAt: undefined }),
    status: "active",
    validFrom: "2026-09-12T09:45:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 112,
    entitlement: {
      id: 32,
      code: "lab-ssh-deploy",
      name: "Lab deploy",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: {
      ...createSystemSummaryRef({ code: "ssh-lab", name: "SSH Lab", mark: 11, iconAt: undefined }),
      connectorType: "ssh-ca",
    },
    status: "active",
    validFrom: MOCK_NOW,
    approvedBy: [],
    origin: "import",
    sources: [{ kind: "direct" }],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
];

const INITIAL_HISTORY_GRANTS: readonly MyGrant[] = [
  {
    id: 91,
    entitlement: {
      id: 20,
      code: "grafana-viewers",
      name: "Grafana Viewer",
      approvalClass: "standard",
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    },
    system: createSystemSummaryRef({
      code: "grafana",
      name: "Grafana",
      mark: 0,
      iconAt: undefined,
    }),
    status: "revoked",
    validFrom: "2026-10-21T10:00:00Z",
    expiresAt: "2026-11-20T00:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    revokeReason: "expired",
    revokedAt: "2026-11-20T00:05:00Z",
    sources: [],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 92,
    entitlement: {
      id: 21,
      code: "billing-readers",
      name: "Billing Reader",
      approvalClass: "standard",
      term: { perpetual: true },
    },
    system: createSystemSummaryRef({
      code: "sonarqube",
      name: "SonarQube",
      mark: 7,
      iconAt: undefined,
    }),
    status: "revoked",
    validFrom: "2026-08-03T11:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "import",
    revokeReason: "manual",
    revokedAt: "2026-11-18T14:20:00Z",
    sources: [],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  {
    id: 93,
    entitlement: {
      id: 22,
      code: "sandbox-deployers",
      name: "Sandbox Deployer",
      approvalClass: "standard",
      term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    },
    system: createGitLabSystemRef({ iconAt: undefined }),
    status: "revoked",
    level: "reporter",
    validFrom: "2026-10-01T09:30:00Z",
    expiresAt: "2026-12-30T00:00:00Z",
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    revokeReason: "given_up",
    revokedAt: "2026-11-15T09:10:00Z",
    sources: [],
    bundleManaged: false,
    canExtend: false,
    canChangeLevel: false,
  },
  ...Array.from({ length: 52 }, (_, index) => {
    const id = 1001 + index;
    return {
      id,
      entitlement: {
        id: 500 + index,
        code: `archive-role-${id}`,
        name: `Archive Role ${id}`,
        approvalClass: "standard" as const,
        term: { perpetual: true },
      },
      system: createSystemSummaryRef({
        code: "grafana",
        name: "Grafana",
        mark: 0,
        iconAt: undefined,
      }),
      status: "revoked" as const,
      validFrom: "2026-08-01T09:00:00Z",
      approvedBy: [createSecondPersonSummary()],
      origin: "request" as const,
      revokeReason: (index % 2 === 0 ? "expired" : "manual") as "expired" | "manual",
      revokedAt: "2026-11-01T09:00:00Z",
      sources: [],
      bundleManaged: false,
      canExtend: false,
      canChangeLevel: false,
    };
  }),
];

const demoDatabaseGrant: MyGrant = {
  id: 119,
  entitlement: {
    id: 119,
    code: "orders-readonly",
    name: "Orders read-only",
    approvalClass: "standard",
    term: { perpetual: true },
  },
  system: {
    ...createSystemSummaryRef({
      code: "orders-db",
      name: "Orders database",
      mark: 4,
      iconAt: undefined,
    }),
    connectorType: "postgres",
  },
  status: "active",
  validFrom: "2026-10-12T09:30:00Z",
  approvedBy: [createSecondPersonSummary()],
  origin: "request",
  sources: [{ kind: "direct" }],
  bundleManaged: false,
  canExtend: false,
  canChangeLevel: false,
  databaseConnection: {
    provider: "yandex_mdb",
    clusterId: "c9q00000000000000000",
    host: "c-c9q00000000000000000.rw.mdb.yandexcloud.net",
    port: 6432,
    directTls: { mode: "verify-full", caUrl: "https://storage.yandexcloud.net/cloud-certs/CA.pem" },
    databases: ["orders", "reports"],
    role: "orders_readonly",
    auth: {
      method: "iam",
      login: "aje00000000000000001",
      federationId: "bpf00000000000000000",
    },
  },
};

const demoPasswordGrant: MyGrant = {
  ...demoDatabaseGrant,
  id: 120,
  entitlement: {
    ...demoDatabaseGrant.entitlement,
    id: 120,
    code: "archive-readonly",
    name: "Archive read-only",
  },
  system: { ...demoDatabaseGrant.system, code: "archive-db", name: "Archive database" },
  databaseConnection: {
    provider: "yandex_mdb",
    clusterId: "c9q00000000000000000",
    host: "c-c9q00000000000000000.rw.mdb.yandexcloud.net",
    port: 6432,
    directTls: { mode: "verify-full", caUrl: "https://storage.yandexcloud.net/cloud-certs/CA.pem" },
    databases: ["archive"],
    role: "archive_readonly",
    auth: { method: "password", login: "dopusk_example", canOrder: true },
  },
};

export function createMyAccessMock(
  getEntitlement: (id: number) => AdminEntitlementDetail | undefined,
) {
  let activeGrants: MyGrant[] = INITIAL_ACTIVE_GRANTS.map((g) => ({ ...g }));
  let historyGrants: MyGrant[] = INITIAL_HISTORY_GRANTS.map((g) => ({ ...g }));
  const createdRequests = new Map<number, RequestDetail>();
  let nextRequestId = 215;
  let nextItemId = 510;

  const handlers = [
    http.get("*/api/grants/mine", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const sp = new URL(request.url).searchParams;
      const isHistory = sp.get("history") === "true";
      const all = isHistory
        ? historyGrants
        : import.meta.env.MODE === "demo"
          ? [...activeGrants, demoVpnGrant, demoOpenVpnGrant, demoDatabaseGrant, demoPasswordGrant]
          : [...activeGrants, demoPasswordGrant];
      const limitRaw = Number(sp.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(sp.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = all.slice(offset, offset + limit).map((grant) => {
        if (isHistory) return grant;
        const lastDeliveredAt = getMockDatabasePasswordLastDeliveredAt();
        if (
          grant.id === demoPasswordGrant.id &&
          grant.databaseConnection?.auth.method === "password"
        ) {
          grant = {
            ...grant,
            databaseConnection: {
              ...grant.databaseConnection,
              auth: {
                ...grant.databaseConnection.auth,
                ...(lastDeliveredAt ? { lastDeliveredAt } : {}),
              },
            },
          };
        }
        const { level, pending } = getMockGrantLevelChange(grant.id);
        const currentLevel = level ?? grant.level;
        const isKubernetes = grant.system.code === kubernetesMockEntitlement.system.code;
        const entitlement = isKubernetes ? getEntitlement(grant.entitlement.id) : undefined;
        const hasAlternativeLevel = isKubernetes
          ? entitlement?.retired === false &&
            (getMockAccessLevels(entitlement)?.levels.some((option) => option !== currentLevel) ??
              false)
          : grant.canChangeLevel;
        return {
          ...grant,
          level: currentLevel,
          covered:
            grant.status === "active" &&
            activeGrants.some(
              (other) =>
                other.status === "active" &&
                other.entitlement.id === grant.covered?.by.id &&
                (!other.expiresAt ||
                  (grant.expiresAt !== undefined && other.expiresAt >= grant.expiresAt)),
            )
              ? grant.covered
              : undefined,
          ...(grant.status === "active" && isKubernetes
            ? { kubernetesUsername: `${kubernetesMockPrefix}demo-${getMockActor().person.id}` }
            : {}),
          canChangeLevel:
            hasAlternativeLevel &&
            grant.status === "active" &&
            !pending &&
            grant.pendingExtensionItemId === undefined,
          canExtend: grant.canExtend && !pending,
          pendingLevelItemId: pending?.itemId,
          pendingLevelRequestId: pending?.requestId,
        };
      });
      const nextCursor = offset + slice.length < all.length ? String(offset + slice.length) : null;
      return HttpResponse.json({
        items: slice,
        nextCursor,
        serverTime: MOCK_NOW,
      });
    }),

    http.post("*/api/grants/:id/level", ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const grant = activeGrants.find((item) => item.id === Number(params.id));
      if (!grant) {
        return HttpResponse.json(
          { code: "not_found", message: "Grant not found" },
          { status: 404 },
        );
      }
      return submitMockGrantLevel(
        request,
        grant,
        getEntitlement(grant.entitlement.id),
        getMockActor().person,
      );
    }),

    http.post("*/api/grants/:id/extend", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const grantId = Number(params.id);
      const grant = activeGrants.find((g) => g.id === grantId);
      if (!grant) {
        return HttpResponse.json(
          { code: "not_found", message: "Grant not found" },
          { status: 404 },
        );
      }

      const body = (await request.json().catch(() => ({}))) as {
        requestedUntil?: string;
        justification?: string;
      };
      const requestId = nextRequestId++;
      const itemId = nextItemId++;

      activeGrants = activeGrants.map((g) =>
        g.id === grantId
          ? {
              ...g,
              pendingExtensionItemId: itemId,
              pendingExtensionRequestId: requestId,
            }
          : g,
      );

      const detail = createRequestDetail({
        id: requestId,
        justification: body.justification ?? "",
        items: [
          createRequestItemDetail({
            id: itemId,
            kind: "extension",
            grantId,
            requestedUntil: body.requestedUntil ?? grant.expiresAt,
            entitlement: {
              id: grant.entitlement.id,
              code: grant.entitlement.code,
              name: grant.entitlement.name,
              system: grant.system,
              approvalClass: grant.entitlement.approvalClass,
              approvalsRequired: grant.entitlement.approvalClass === "privileged" ? 2 : 1,
            },
          }),
        ],
      });
      createdRequests.set(requestId, detail);

      return HttpResponse.json(detail, { status: 201 });
    }),

    http.post("*/api/grants/:id/revoke", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const grantId = Number(params.id);
      const body = (await request.json().catch(() => ({}))) as {
        giveUp?: boolean;
        comment?: string;
      };
      const revokeReason = body.giveUp === true ? ("given_up" as const) : ("manual" as const);
      const target = activeGrants.find((g) => g.id === grantId);
      if (!target) {
        return HttpResponse.json(
          { code: "not_found", message: "Grant not found" },
          { status: 404 },
        );
      }

      activeGrants = activeGrants.map((g) =>
        g.id === grantId ? { ...g, status: "revoking", canExtend: false } : g,
      );
      historyGrants = [
        {
          ...target,
          status: "revoked",
          revokeReason,
          revokedAt: MOCK_NOW,
          canExtend: false,
          canChangeLevel: false,
        },
        ...historyGrants,
      ];

      return HttpResponse.json({
        id: grantId,
        status: "revoking" as const,
        revokeReason,
      });
    }),

    http.get("*/api/catalog/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const entitlementId = Number(params.id);
      const grant = [...activeGrants, ...historyGrants].find(
        (g) => g.entitlement.id === entitlementId,
      );
      if (!grant) return undefined;

      const detail: CatalogDetail = createCatalogDetail({
        id: grant.entitlement.id,
        code: grant.entitlement.code,
        name: grant.entitlement.name,
        system: grant.system,
        approvalClass: grant.entitlement.approvalClass,
        approvalsRequired: grant.entitlement.approvalClass === "privileged" ? 2 : 1,
        term: grant.entitlement.term,
        owners: [
          createOwnerPerson({
            id: 2,
            login: "oleg.kuznetsov",
            fullName: "Oleg Kuznetsov",
          }),
          createOwnerPerson({
            id: 3,
            login: "maria.orlova",
            fullName: "Maria Orlova",
          }),
        ],
      });
      return HttpResponse.json(detail);
    }),

    http.get("*/api/requests/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const existing = createdRequests.get(id);
      if (existing) {
        return HttpResponse.json(existing);
      }
      return undefined;
    }),

    http.get("*/api/settings/effective", () => {
      if (getMockScenario() !== "default") return undefined;
      return HttpResponse.json({
        requestForOthers: true,
        justificationRequired: {
          standard: false,
          privileged: true,
        },
        terms: {
          standard: {
            perpetualDefault: false,
            defaultDays: 90,
            maxDays: 180,
          },
          privileged: {
            perpetualDefault: false,
            defaultDays: 30,
            maxDays: 90,
          },
        },
        accessVisibility: "all",
        requestVisibility: "all",
        serviceIdentitiesEnabled: getDevAdminSettings().settings.serviceIdentitiesEnabled,
        agentsEnabled: getDevAdminSettings().settings.agentsEnabled,
      });
    }),
  ];

  return {
    handlers,
    getKubernetesGrant() {
      const grant = activeGrants.find(({ id }) => id === kubernetesMockGrantId);
      if (!grant) return undefined;
      const { level } = getMockGrantLevelChange(grant.id);
      return { ...grant, level: level ?? grant.level };
    },
  };
}
