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

export function refreshModeViews(client: QueryClient, subject: "resource" | "system", id: number) {
  for (const view of modeViews) {
    if (view.subject !== subject) continue;
    void client.resetQueries({ queryKey: view.key(id) });
  }
}
