import {
  type AdminEntitlementDetail,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditEvent,
  type CatalogDetail,
  type DriftItem,
  type EntitlementHolder,
  type RequestListItem,
} from "@dopusk/contract";
import {
  createAuditEvent,
  createCatalogDetail,
  createDriftItem,
  createEntitlementHolder,
  createGitLabSystemRef,
  createOwnerPerson,
  createPersonSummary,
  createRequestListItem,
  createSecondPersonSummary,
  createSystemSummaryRef,
  MOCK_EXPIRES_AT,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { submitMockGrantLevel } from "./grantLevels";
import { getLoadedPersonGrant } from "./people";
import { getMockGrantLevelChange } from "./requestsHandlers";
import { getMockActor } from "./sessionHandlers";

const INITIAL_CATALOG_DETAILS: Record<number, CatalogDetail> = {
  10: createCatalogDetail({
    id: 10,
    system: createSystemSummaryRef(),
    code: "grafana-editor",
    name: "Grafana Editor",
    description: "Editor role in Grafana via Keycloak group",
    owners: [
      createOwnerPerson({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        inherited: true,
      }),
      createOwnerPerson({
        id: 1,
        login: "elena.sokolova",
        fullName: "Elena Sokolova",
        inherited: false,
      }),
    ],
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    approvalsRequired: 1,
    isRequestable: true,
    holdersCount: 56,
    holdersVisible: true,
    reconcileMode: "observe",
    effectiveMode: "observe",
    ceiling: "enforce",
    applyState: "imported",
    retired: false,
    revision: 1,
    draft: false,
  }),
  11: createCatalogDetail({
    id: 11,
    system: createGitLabSystemRef(),
    code: "gitlab-core",
    name: "Core Repository",
    description: "Maintainer access to core engineering group",
    owners: [
      createOwnerPerson({
        id: 3,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        inherited: true,
      }),
    ],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 2,
    isRequestable: true,
    holdersCount: 2,
    holdersVisible: true,
    reconcileMode: "enforce",
    effectiveMode: "observe",
    ceiling: "observe",
    applyState: "not_needed",
    retired: false,
    revision: 2,
    draft: false,
  }),
  12: createCatalogDetail({
    id: 12,
    system: createSystemSummaryRef(),
    code: "k8s-readonly",
    name: "Kubernetes Read-Only",
    description: "Cluster viewer access via Keycloak group",
    owners: [],
    term: { perpetual: true },
    approvalClass: "standard",
    approvalsRequired: 1,
    isRequestable: true,
    holdersCount: 0,
    holdersVisible: true,
    reconcileMode: "enforce",
    effectiveMode: "enforce",
    ceiling: "enforce",
    applyState: "failed",
    lastApplyError: "group_missing",
    retired: false,
    revision: 1,
    draft: false,
  }),
  13: createCatalogDetail({
    id: 13,
    system: createSystemSummaryRef(),
    code: "vpn-ops",
    name: "VPN Operations",
    description: "Imported group draft awaiting review",
    owners: [],
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    approvalClass: "privileged",
    approvalsRequired: 1,
    isRequestable: false,
    holdersCount: 0,
    holdersVisible: true,
    reconcileMode: "off",
    effectiveMode: "off",
    ceiling: "enforce",
    applyState: "imported",
    retired: false,
    revision: 1,
    draft: true,
  }),
  14: createCatalogDetail({
    id: 14,
    system: createSystemSummaryRef(),
    code: "legacy-wiki",
    name: "Legacy Wiki",
    description: "Deprecated internal wiki readers group",
    owners: [
      createOwnerPerson({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        inherited: true,
      }),
    ],
    term: { perpetual: true },
    approvalClass: "standard",
    approvalsRequired: 1,
    isRequestable: false,
    holdersCount: 1,
    holdersVisible: true,
    reconcileMode: "off",
    effectiveMode: "off",
    ceiling: "enforce",
    applyState: "applied",
    retired: true,
    retiredAt: "2026-11-20T10:00:00Z",
    revision: 3,
    draft: false,
  }),
};

const INITIAL_HOLDERS_BY_ENTITLEMENT: Record<number, EntitlementHolder[]> = {
  10: [
    createEntitlementHolder({
      grantId: 201,
      person: createPersonSummary(),
      origin: "request",
      validFrom: "2026-11-01T10:00:00Z",
      expiresAt: MOCK_EXPIRES_AT,
      status: "active",
    }),
    createEntitlementHolder({
      grantId: 202,
      person: createPersonSummary({
        id: 4,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
        title: "Backend Developer",
        team: "Core",
      }),
      origin: "import",
      validFrom: "2026-09-15T08:00:00Z",
      expiresAt: undefined,
      status: "active",
    }),
    createEntitlementHolder({
      grantId: 203,
      person: createPersonSummary({
        id: 5,
        login: "kirill.morozov",
        fullName: "Kirill Morozov",
        title: "SRE Engineer",
        team: "Infrastructure",
      }),
      origin: "request",
      validFrom: "2026-10-28T10:00:00Z",
      expiresAt: "2026-12-03T00:00:00Z",
      status: "active",
    }),
    ...Array.from({ length: 53 }, (_, index) =>
      createEntitlementHolder({
        grantId: 1200 + index,
        person: createPersonSummary({
          id: 100 + index,
          login: `holder.${index + 1}`,
          fullName: `Holder ${index + 1}`,
          title: "Engineer",
          team: "Platform",
        }),
        origin: index % 2 === 0 ? "request" : "import",
        validFrom: "2026-10-28T10:00:00Z",
        expiresAt: index % 3 === 0 ? undefined : "2027-03-12T00:00:00Z",
        status: "active",
      }),
    ),
  ],
  11: [
    createEntitlementHolder({
      grantId: 204,
      level: "maintainer",
      person: createPersonSummary({
        id: 7,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        title: "Frontend Developer",
        team: "Product",
      }),
      origin: "request",
      validFrom: "2026-11-10T09:00:00Z",
      expiresAt: "2026-12-10T00:00:00Z",
      status: "active",
    }),
    createEntitlementHolder({
      grantId: 205,
      level: "maintainer",
      person: createPersonSummary({
        id: 3,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        title: "Security Lead",
        team: "Security",
      }),
      origin: "import",
      validFrom: "2026-08-20T12:00:00Z",
      expiresAt: undefined,
      status: "revoking",
      lastRevokeError: "system_denied",
    }),
    createEntitlementHolder({
      grantId: 112,
      level: "developer",
      person: createSecondPersonSummary(),
      validFrom: "2026-10-15T10:00:00Z",
      expiresAt: undefined,
    }),
    createEntitlementHolder({
      grantId: 118,
      level: "developer",
      person: createPersonSummary({
        id: 8,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
      }),
      validFrom: "2026-10-15T10:00:00Z",
      expiresAt: undefined,
    }),
  ],
  12: [],
  13: [],
  14: [
    createEntitlementHolder({
      grantId: 206,
      person: createSecondPersonSummary(),
      origin: "import",
      validFrom: "2026-06-01T10:00:00Z",
      expiresAt: undefined,
      status: "active",
    }),
  ],
};

const REQUESTS_BY_ENTITLEMENT: Record<number, readonly RequestListItem[]> = {
  10: [
    createRequestListItem({
      id: 214,
      kind: "access",
      author: createPersonSummary(),
      beneficiary: createPersonSummary(),
      itemsCount: 1,
      grantedCount: 0,
      status: "pending",
      createdAt: "2026-11-27T12:30:00Z",
    }),
  ],
};

const DRIFT_BY_ENTITLEMENT: Record<number, readonly DriftItem[]> = {
  10: [
    createDriftItem({
      id: 401,
      kind: "extra",
      effectiveMode: "observe",
      detectedAt: MOCK_NOW,
    }),
  ],
  11: [
    createDriftItem({
      id: 402,
      kind: "missing",
      entitlement: {
        id: 11,
        code: "gitlab-core",
        name: "Core Repository",
        system: createGitLabSystemRef(),
      },
      effectiveMode: "observe",
      person: createPersonSummary({
        id: 4,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
      }),
      account: {
        id: 302,
        externalId: "gl-user-dmitry",
        login: "dmitry.volkov",
        email: "dmitry.volkov@example.com",
        personId: 4,
      },
      grantId: 202,
      level: { actual: "Developer", expected: "Maintainer" },
      detectedAt: "2026-11-27T09:15:00Z",
    }),
  ],
};

const AUDIT_BY_ENTITLEMENT: Record<number, readonly AuditEvent[]> = {
  10: [
    createAuditEvent({
      id: 1003,
      occurredAt: "2026-11-27T12:40:00Z",
      actorKind: "user",
      actorId: 2,
      actorLogin: "oleg.kuznetsov",
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: 10,
      details: {
        before: "90 days",
        after: "180 days",
      },
    }),
    createAuditEvent({
      id: 1002,
      occurredAt: "2026-11-01T10:02:00Z",
      actorKind: "system",
      actorId: undefined,
      actorLogin: "system",
      action: AUDIT_ACTION.GRANT_ACTIVATED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: 10,
      details: {
        targetLogin: "elena.sokolova",
      },
    }),
    createAuditEvent({
      id: 1001,
      occurredAt: "2026-10-15T09:00:00Z",
      actorKind: "user",
      actorId: 3,
      actorLogin: "anna.smirnova",
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: 10,
      details: {
        entitlementCode: "grafana-editor",
      },
    }),
  ],
};

export interface ResourceCardDevHandlersOptions {
  getAdminEntitlement?: (id: number) => AdminEntitlementDetail | undefined;
}

export function createResourceCardDevHandlers(options?: ResourceCardDevHandlersOptions) {
  const holdersByEntitlement: Record<number, EntitlementHolder[]> = Object.fromEntries(
    Object.entries(INITIAL_HOLDERS_BY_ENTITLEMENT).map(([k, list]) => [
      Number(k),
      list.map((h) => ({ ...h })),
    ]),
  );

  return [
    http.get("*/api/catalog/:id", ({ params }) => {
      if (getMockScenario() !== "default" || params.id === "tags") return undefined;
      const id = Number(params.id);
      const currentHolders = holdersByEntitlement[id];
      if (options?.getAdminEntitlement) {
        const adminDetail = options.getAdminEntitlement(id);
        if (!adminDetail) {
          return HttpResponse.json(
            { code: "not_found", message: "Entitlement not found" },
            { status: 404 },
          );
        }
        const base = INITIAL_CATALOG_DETAILS[id];
        const { role, owns } = getMockActor();
        const detail: CatalogDetail = {
          id: adminDetail.id,
          system: adminDetail.system,
          code: adminDetail.code,
          name: adminDetail.name,
          description: adminDetail.description,
          details: adminDetail.details,
          tags: adminDetail.draft && role !== "admin" && !owns.includes(id) ? [] : adminDetail.tags,
          owners: adminDetail.owners,
          term: adminDetail.term,
          managedBy: adminDetail.managedBy,
          approvalClass: adminDetail.approvalClass,
          approvalsRequired: adminDetail.approvalsRequired,
          holdersCount: currentHolders
            ? currentHolders.length
            : (adminDetail.activeGrantsCount ?? 0),
          mine: base?.mine,
          pendingItemId: base?.pendingItemId,
          isRequestable: adminDetail.isRequestable,
          holdersVisible: base?.holdersVisible ?? true,
          reconcileMode: adminDetail.reconcileMode,
          effectiveMode: adminDetail.effectiveMode,
          ceiling: adminDetail.ceiling,
          applyState: adminDetail.applyState,
          lastApplyError: adminDetail.lastApplyError,
          retired: adminDetail.retired,
          retiredAt: adminDetail.retiredAt,
          revision: adminDetail.revision,
          draft: adminDetail.draft,
        };
        return HttpResponse.json(detail);
      }
      const detail = INITIAL_CATALOG_DETAILS[id];
      if (!detail) return undefined;
      return HttpResponse.json({
        ...detail,
        holdersCount: currentHolders ? currentHolders.length : detail.holdersCount,
      });
    }),

    http.get("*/api/entitlements/:id/holders", ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const items = holdersByEntitlement[id];
      if (!items) {
        if (options?.getAdminEntitlement?.(id)) {
          return HttpResponse.json({ items: [], nextCursor: null });
        }
        return undefined;
      }
      const sp = new URL(request.url).searchParams;
      const limitRaw = Number(sp.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(sp.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = items.slice(offset, offset + limit).map((holder) => ({
        ...holder,
        level: getMockGrantLevelChange(holder.grantId).level ?? holder.level,
      }));
      const nextCursor =
        offset + slice.length < items.length ? String(offset + slice.length) : null;
      return HttpResponse.json({
        items: slice,
        nextCursor,
      });
    }),

    http.post("*/api/grants/:id/level", ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      for (const [entitlementId, holders] of Object.entries(holdersByEntitlement)) {
        const holder = holders.find((candidate) => candidate.grantId === id);
        if (holder) {
          return submitMockGrantLevel(
            request,
            { ...holder, id },
            options?.getAdminEntitlement?.(Number(entitlementId)),
            holder.person,
          );
        }
      }
      const entry = getLoadedPersonGrant(id);
      if (entry) {
        const entitlement = options?.getAdminEntitlement?.(entry.grant.entitlement.id);
        if (entitlement?.externalRef.level) {
          return submitMockGrantLevel(request, entry.grant, entitlement, entry.person);
        }
      }
      return undefined;
    }),

    http.post("*/api/grants/:id/revoke", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const grantId = Number(params.id);
      let found = false;
      for (const idKey of Object.keys(holdersByEntitlement)) {
        const list = holdersByEntitlement[Number(idKey)];
        if (!list) continue;
        const target = list.find((h) => h.grantId === grantId);
        if (target) {
          found = true;
          holdersByEntitlement[Number(idKey)] = list.map((h) =>
            h.grantId === grantId ? { ...h, status: "revoking" } : h,
          );
          break;
        }
      }
      if (!found) return undefined;

      const body = (await request.json().catch(() => ({}))) as { giveUp?: boolean };
      return HttpResponse.json({
        id: grantId,
        status: "revoking" as const,
        revokeReason: body.giveUp === true ? ("given_up" as const) : ("manual" as const),
      });
    }),

    http.get("*/api/requests", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const entitlementParam = url.searchParams.get("entitlement");
      if (!entitlementParam) return undefined;
      const id = Number(entitlementParam);
      const statusParam = url.searchParams.get("status");
      const items = (REQUESTS_BY_ENTITLEMENT[id] ?? []).filter(
        (item) => !statusParam || item.status === statusParam,
      );
      return HttpResponse.json({
        items,
        nextCursor: null,
      });
    }),

    http.get("*/api/drift", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const entitlementParam = url.searchParams.get("entitlement");
      if (!entitlementParam) return undefined;
      const id = Number(entitlementParam);
      const openParam = url.searchParams.get("open");
      const items = (DRIFT_BY_ENTITLEMENT[id] ?? []).filter((item) =>
        openParam === "true" ? !item.resolution : true,
      );
      return HttpResponse.json({
        items,
        nextCursor: null,
      });
    }),

    http.get("*/api/audit", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const objectType = url.searchParams.get("objectType");
      const objectId = url.searchParams.get("objectId");
      if (objectType !== "entitlement" || !objectId) return undefined;
      const id = Number(objectId);
      const items = AUDIT_BY_ENTITLEMENT[id] ?? [];
      return HttpResponse.json({
        items,
        nextCursor: null,
      });
    }),
  ];
}
