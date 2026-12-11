import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { catalogKeys, driftKeys, panelSystemKeys } from "../../services";

export const modeViews = [
  {
    subject: "resource",
    strategy: "reset",
    key: (id: number) => catalogKeys.adminDetail(id),
    views: [
      { id: "catalogAdminForm", component: "CatalogAdminFormView", kind: "detail" },
      { id: "resourceEdit", component: "ResourceEditTab", kind: "detail" },
    ],
  },
  {
    subject: "resource",
    strategy: "reset",
    key: (id: number) => catalogKeys.detail(id),
    views: [
      { id: "resourceCard", component: "ResourceCardView / ResourceSidebar", kind: "detail" },
    ],
  },
  {
    subject: "resource",
    strategy: "invalidate",
    key: () => catalogKeys.adminList(),
    views: [
      { id: "catalogAdminList", component: "CatalogAdminListView", kind: "list", paginated: true },
    ],
  },
  {
    subject: "resource",
    strategy: "invalidate",
    key: () => driftKeys.list(),
    views: [
      { id: "driftList", component: "DriftView", kind: "list", paginated: true },
      { id: "resourceDrift", component: "DriftTab", kind: "list" },
    ],
  },
  {
    subject: "system",
    strategy: "resetAndInvalidate",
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
    const queryKey: QueryKey = view.key(id);
    if (view.strategy === "reset" || view.strategy === "resetAndInvalidate") {
      void client.resetQueries({ queryKey, exact: true });
    }
    if (view.strategy === "invalidate" || view.strategy === "resetAndInvalidate") {
      void client.invalidateQueries({
        queryKey,
        ...(view.strategy === "resetAndInvalidate" ? { refetchType: "none" as const } : {}),
      });
    }
  }
}
