import {
  createKubernetesConnectorSchema,
  KUBERNETES_CONNECTOR_TYPE,
} from "@dopusk/connector-kubernetes/schema";
import type { AdminSystemSummary, SnapshotObject, SystemObjectsResponse } from "@dopusk/contract";
import {
  createAdminEntitlementDetail,
  createAdminSystemSummary,
  createSystemSummaryRef,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";

const system = createSystemSummaryRef({
  code: "sandbox-cluster",
  name: "Kubernetes Sandbox",
  mark: 8,
});
const namespaces = ["team-a", "team-b"];
const levels = ["view", "deploy", "admin"];
export const kubernetesMockPrefix = "oidc:";
export const kubernetesMockGrantId = 110;

export const kubernetesMockSystem = createAdminSystemSummary({
  ...system,
  type: KUBERNETES_CONNECTOR_TYPE,
  connection: {
    server: "https://kubernetes.example.com",
    scope: { namespaces },
    levels,
    subject: { claim: "sub", prefix: kubernetesMockPrefix },
  },
  reconcileCeiling: "observe",
  effectiveCeiling: "observe",
  snapshotMissing: false,
  snapshotAt: MOCK_NOW,
  lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
});

export const kubernetesMockEntitlement = createAdminEntitlementDetail({
  id: 151,
  system,
  code: "sandbox-team-a",
  name: "Team A namespace",
  description: "Access workloads in the team-a namespace.",
  externalObject: "ns:team-a",
  externalRef: { object: "ns:team-a", level: "view", maxLevel: "deploy" },
  termPolicy: "perpetual",
  term: { perpetual: true },
  approvalClass: "standard",
  approvalsRequired: 1,
  isRequestable: true,
  reconcileMode: "observe",
  effectiveMode: "observe",
  ceiling: "observe",
  applyState: "not_needed",
  activeGrantsCount: 1,
  pendingItemsCount: 0,
});

export function kubernetesMockRefError(system: AdminSystemSummary | undefined, ref: unknown) {
  if (system?.type !== KUBERNETES_CONNECTOR_TYPE) return;
  const parsed = createKubernetesConnectorSchema(system.connection).externalRef.safeParse(ref);
  if (parsed.success) return;
  return HttpResponse.json(
    {
      code: "validation",
      message: "Invalid external reference",
      details: {
        issues: parsed.error.issues.map(({ path, message }) => ({
          path: ["externalRef", ...path].join("."),
          message,
        })),
      },
    },
    { status: 422 },
  );
}

const snapshotObjects: SnapshotObject[] = [
  ...namespaces.map(
    (name): SnapshotObject => ({
      kind: "group",
      externalId: `ns:${name}`,
      name,
      attrs: { namespace: name },
      seenAt: MOCK_NOW,
    }),
  ),
  ...levels.map(
    (name): SnapshotObject => ({
      kind: "role",
      externalId: name,
      name,
      attrs: {},
      seenAt: MOCK_NOW,
    }),
  ),
];

export const kubernetesMockHandlers = [
  http.get("*/api/admin/systems/:code/objects", ({ params, request }) => {
    if (getMockScenario() !== "default" || params.code !== system.code) return undefined;
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind");
    const q = url.searchParams.get("q")?.trim().toLowerCase();
    return HttpResponse.json<SystemObjectsResponse>({
      items: snapshotObjects.filter(
        ({ kind: actualKind, name }) => (!kind || kind === actualKind) && (!q || name?.includes(q)),
      ),
      snapshotMissing: false,
      snapshotAt: MOCK_NOW,
      nextCursor: null,
    });
  }),
];
