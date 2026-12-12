import type {
  AdminBundle,
  BundleGrant,
  CatalogBundle,
  CatalogBundleDetail,
  CreateBundleBody,
  UpdateBundleBody,
} from "@dopusk/contract";
import type { ContractMockController } from "@dopusk/contract/testing";
import { createGitLabSystemRef, createSystemSummaryRef } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";

const KEYCLOAK_SYSTEM = createSystemSummaryRef();
const GITLAB_SYSTEM = createGitLabSystemRef();
const SONAR_SYSTEM = { code: "sonarqube", name: "SonarQube", mark: 7 };

const BUNDLE_STATE = {
  bundles: [
    {
      id: 1,
      code: "developer-onboarding",
      name: "Developer onboarding",
      description: "Core dashboards and repository access for engineers",
      details:
        "Grants **Grafana Viewer** and **Platform Maintainer** (Developer level) for project work.",
      isRequestable: true,
      requestable: true,
      revision: 1,
      retired: false,
      createdAt: "2026-10-01T09:00:00Z",
      components: [
        {
          entitlement: {
            id: 12,
            code: "grafana-viewers",
            name: "Grafana Viewer",
            system: KEYCLOAK_SYSTEM,
          },
        },
        {
          entitlement: {
            id: 11,
            code: "platform-maintainers",
            name: "Platform Maintainer",
            system: GITLAB_SYSTEM,
          },
          level: "developer",
        },
      ],
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
      activeGrantsCount: 3,
      pendingRequestsCount: 1,
    } satisfies AdminBundle,
    {
      id: 2,
      code: "oncall-starter",
      name: "On-call starter",
      description: "Monitoring and incident response access",
      details: "Temporary access for scheduled on-call rotations.",
      isRequestable: true,
      requestable: true,
      revision: 1,
      retired: false,
      createdAt: "2026-10-05T09:00:00Z",
      components: [
        {
          entitlement: {
            id: 15,
            code: "sonar-analysts",
            name: "SonarQube Quality Analyst",
            system: SONAR_SYSTEM,
          },
        },
      ],
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
      activeGrantsCount: 1,
      pendingRequestsCount: 0,
    } satisfies AdminBundle,
  ] as AdminBundle[],
  grants: [
    {
      id: 40,
      bundle: { id: 1, code: "developer-onboarding", name: "Developer onboarding" },
      personId: 1,
      status: "active",
      validFrom: "2026-11-01T10:00:00Z",
      expiresAt: "2026-12-20T23:59:59Z",
      state: "active",
      components: [
        {
          entitlement: {
            id: 12,
            code: "grafana-viewers",
            name: "Grafana Viewer",
            system: KEYCLOAK_SYSTEM,
          },
          grantId: 101,
          grantStatus: "active",
          state: "applied",
        },
        {
          entitlement: {
            id: 11,
            code: "platform-maintainers",
            name: "Platform Maintainer",
            system: GITLAB_SYSTEM,
          },
          grantId: 102,
          grantStatus: "active",
          level: "developer",
          state: "applied",
        },
      ],
      canExtend: true,
    } satisfies BundleGrant,
  ] as BundleGrant[],
  nextBundleId: 3,
};

function toCatalogBundle(bundle: AdminBundle): CatalogBundle {
  const held = BUNDLE_STATE.grants.find((g) => g.bundle.id === bundle.id && g.status === "active");
  return {
    id: bundle.id,
    code: bundle.code,
    name: bundle.name,
    description: bundle.description,
    components: bundle.components,
    term: bundle.term,
    componentsHeld: held ? 1 : 0,
    ...(held ? { heldBundleGrantId: held.id } : {}),
  };
}

// The package catalog shares its prefix with the catalog item route, so this section answers it
// before catalogMockHandlers runs and delegates to the contract fallback on error scenarios.
export function createBundleMockHandlers(handlerMap: ContractMockController["handlerMap"]) {
  return [
    http.get("*/api/catalog/bundles", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const items = BUNDLE_STATE.bundles
        .filter((b) => !b.retired && b.isRequestable)
        .filter(
          (b) =>
            !q ||
            b.name.toLowerCase().includes(q) ||
            b.code.toLowerCase().includes(q) ||
            (b.description?.toLowerCase().includes(q) ?? false),
        )
        .map(toCatalogBundle);
      return HttpResponse.json({ items });
    }),
    http.get("*/api/catalog/bundles/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const found = BUNDLE_STATE.bundles.find((b) => b.id === id && !b.retired && b.isRequestable);
      if (!found) return undefined;
      const detail: CatalogBundleDetail = {
        ...toCatalogBundle(found),
        details: found.details,
      };
      return HttpResponse.json(detail);
    }),
    http.get("*/api/admin/bundles", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const includeRetired = url.searchParams.get("retired") === "true";
      const items = BUNDLE_STATE.bundles
        .filter((b) => includeRetired || !b.retired)
        .filter(
          (b) =>
            !q ||
            b.name.toLowerCase().includes(q) ||
            b.code.toLowerCase().includes(q) ||
            (b.description?.toLowerCase().includes(q) ?? false),
        );
      return HttpResponse.json({ items });
    }),
    http.get("*/api/admin/bundles/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const found = BUNDLE_STATE.bundles.find((b) => b.id === id);
      return found ? HttpResponse.json(found) : undefined;
    }),
    http.post("*/api/admin/bundles", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const body = (await request.json()) as CreateBundleBody;
      const created: AdminBundle = {
        id: BUNDLE_STATE.nextBundleId++,
        code: body.code,
        name: body.name,
        description: body.description,
        details: body.details,
        isRequestable: body.isRequestable,
        requestable: body.isRequestable,
        revision: 1,
        retired: false,
        createdAt: "2026-12-01T10:00:00Z",
        components: body.items.map((item) => ({
          entitlement: {
            id: item.entitlementId,
            code: `entitlement-${item.entitlementId}`,
            name: `Access #${item.entitlementId}`,
            system: { code: "keycloak", name: "Keycloak", mark: 0 },
          },
          ...(item.level ? { level: item.level } : {}),
        })),
        term: { perpetual: false, defaultDays: 30, maxDays: 90 },
        activeGrantsCount: 0,
        pendingRequestsCount: 0,
      };
      BUNDLE_STATE.bundles.push(created);
      return HttpResponse.json(created, { status: 201 });
    }),
    http.patch("*/api/admin/bundles/:id", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const idx = BUNDLE_STATE.bundles.findIndex((b) => b.id === id);
      if (idx < 0) return undefined;
      const existing = BUNDLE_STATE.bundles[idx];
      if (!existing) return undefined;
      const body = (await request.json()) as UpdateBundleBody;
      const updated: AdminBundle = {
        ...existing,
        code: body.code ?? existing.code,
        name: body.name ?? existing.name,
        description:
          body.description === null ? undefined : (body.description ?? existing.description),
        details: body.details === null ? undefined : (body.details ?? existing.details),
        isRequestable: body.isRequestable ?? existing.isRequestable,
        requestable: body.isRequestable ?? existing.requestable,
        revision: existing.revision + 1,
      };
      BUNDLE_STATE.bundles[idx] = updated;
      return HttpResponse.json(updated);
    }),
    http.post("*/api/admin/bundles/:id/retire", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const idx = BUNDLE_STATE.bundles.findIndex((b) => b.id === id);
      if (idx < 0) return undefined;
      const existing = BUNDLE_STATE.bundles[idx];
      if (!existing) return undefined;
      const updated: AdminBundle = {
        ...existing,
        retired: true,
        retiredAt: "2026-12-01T10:00:00Z",
        revision: existing.revision + 1,
      };
      BUNDLE_STATE.bundles[idx] = updated;
      return HttpResponse.json({ ...updated, cancelledItems: 0 });
    }),
    http.post("*/api/admin/bundles/:id/restore", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const idx = BUNDLE_STATE.bundles.findIndex((b) => b.id === id);
      if (idx < 0) return undefined;
      const existing = BUNDLE_STATE.bundles[idx];
      if (!existing) return undefined;
      const updated: AdminBundle = {
        ...existing,
        retired: false,
        retiredAt: undefined,
        revision: existing.revision + 1,
      };
      BUNDLE_STATE.bundles[idx] = updated;
      return HttpResponse.json(updated);
    }),
    http.delete("*/api/admin/bundles/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      BUNDLE_STATE.bundles = BUNDLE_STATE.bundles.filter((b) => b.id !== id);
      return HttpResponse.json({ deleted: true, id });
    }),
    http.get("*/api/bundle-grants/mine", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const history = url.searchParams.get("history") === "true";
      const items = history
        ? BUNDLE_STATE.grants
        : BUNDLE_STATE.grants.filter((g) => g.status === "active");
      return HttpResponse.json({ items });
    }),
    http.get("*/api/bundle-grants/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const found = BUNDLE_STATE.grants.find((g) => g.id === id);
      return found ? HttpResponse.json(found) : undefined;
    }),
    handlerMap["catalogBundles.list"],
    handlerMap["catalogBundles.get"],
  ];
}
