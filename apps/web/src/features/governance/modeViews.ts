import type { GovernanceRequest } from "@dopusk/contract";
import type { QueryClient } from "@tanstack/react-query";
import { catalogKeys, driftKeys, panelSystemKeys } from "../../services";

export const modeViews = [
  {
    subject: "resource",
    key: (id: number) => catalogKeys.adminDetail(id),
    views: [
      { id: "catalogAdminForm", component: "CatalogAdminFormView", kind: "detail" },
      { id: "resourceEdit", component: "ResourceEditTab", kind: "detail" },
    ],
  },
  {
    subject: "resource",
    key: (id: number) => catalogKeys.detail(id),
    views: [
      { id: "resourceCard", component: "ResourceCardView / ResourceSidebar", kind: "detail" },
    ],
  },
  {
    subject: "resource",
    key: () => catalogKeys.adminList(),
    views: [
      { id: "catalogAdminList", component: "CatalogAdminListView", kind: "list", paginated: true },
    ],
  },
  {
    subject: "resource",
    key: () => driftKeys.list(),
    views: [
      { id: "driftList", component: "DriftView", kind: "list", paginated: true },
      { id: "resourceDrift", component: "DriftTab", kind: "list" },
    ],
  },
  {
    subject: "system",
    key: () => panelSystemKeys.list,
    views: [
      { id: "systemWizard", component: "PanelSystemWizard", kind: "wizard" },
      { id: "systemsList", component: "SystemsView", kind: "list" },
    ],
  },
] as const;

// List keys do not depend on the object, so each distinct key is reset once.
export function refreshModeViews(
  client: QueryClient,
  subject: "resource" | "system",
  ids: readonly number[],
) {
  for (const view of modeViews) {
    if (view.subject !== subject) continue;
    const seen = new Set<string>();
    for (const id of ids) {
      const queryKey = view.key(id);
      const hash = JSON.stringify(queryKey);
      if (seen.has(hash)) continue;
      seen.add(hash);
      void client.resetQueries({ queryKey });
    }
  }
}

export function refreshApprovedViews(client: QueryClient, request: GovernanceRequest) {
  if (request.kind === "system_ceiling") {
    if (request.systemId !== null) refreshModeViews(client, "system", [request.systemId]);
    return;
  }
  const ids =
    request.kind === "member_import" && Array.isArray(request.summary.entitlementIds)
      ? request.summary.entitlementIds
      : [request.entitlementId];
  refreshModeViews(
    client,
    "resource",
    ids.filter((id): id is number => typeof id === "number"),
  );
}
