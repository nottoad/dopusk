import { catalogListQuerySchema, paramIdSchema } from "@dopusk/contract";
import { Tabs } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import { z } from "zod";
import { ApplicationsView } from "../../features/applications/ApplicationsView";
import { BundlesAdminView } from "../../features/bundles/BundlesAdminView";
import { CatalogView, type CatalogViewSearchState } from "../../features/catalog/CatalogView";
import { catalogTagSearchSchema } from "../../features/catalog/catalogTags";
import { CatalogAdminListView } from "../../features/catalog-admin/CatalogAdminListView";
import { isOwnerOrAdmin } from "../../features/shell/navigation";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions } from "../../services";

const optionalBoolParam = z
  .union([z.boolean(), z.literal("true"), z.literal("1")])
  .transform((val) => val === true || val === "true" || val === "1")
  .optional()
  .catch(undefined);

export const catalogSearchSchema = z.object({
  tab: z.enum(["manage", "applications", "bundles"]).optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  system: z.string().optional().catch(undefined),
  tag: catalogTagSearchSchema,
  hideOwned: z
    .preprocess((val) => {
      if (val === true || val === "true") return true;
      return undefined;
    }, z.boolean().optional())
    .catch(undefined),
  for: catalogListQuerySchema.shape.for.catch(undefined),
  panel: z.enum(["cart", "sessions"]).optional().catch(undefined),
  // The router's search parser hands a lone id as a number and its own URL form as an array;
  // anything else becomes an empty id, which the id schema rejects.
  items: z
    .preprocess((val) => {
      const list = Array.isArray(val) ? val : [val];
      return list.flatMap((id) =>
        typeof id === "string" || typeof id === "number" ? String(id).split(",") : [""],
      );
    }, z.array(paramIdSchema))
    .optional()
    .catch(undefined),
  draft: optionalBoolParam,
  notRequestable: optionalBoolParam,
  noOwners: optionalBoolParam,
  noDescription: optionalBoolParam,
  noTags: optionalBoolParam,
  notApplied: optionalBoolParam,
  retired: optionalBoolParam,
  applicationId: z.uuid().optional().catch(undefined),
});

export const Route = createFileRoute("/catalog/")({
  validateSearch: catalogSearchSchema,
  component: CatalogRoute,
});

function CatalogRoute() {
  const { t } = useI18n();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const me = useQuery(meQueryOptions()).data;
  const canManage = Boolean(me && isOwnerOrAdmin(me));
  const isAdmin = me?.role === "admin";

  // Each tab renders its own page head, so a switch replaces the focused tab.
  const refocusTab = useRef(false);
  const focusSelectedTab = useCallback((node: HTMLDivElement | null) => {
    if (!node || !refocusTab.current) return;
    refocusTab.current = false;
    node.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  }, []);

  const tabs = canManage ? (
    <div ref={focusSelectedTab}>
      <Tabs
        ariaLabel={t("catalog.tab.aria")}
        value={search.tab ?? "request"}
        onValueChange={(next) => {
          refocusTab.current = true;
          void navigate({
            search: (prev) => ({
              tab:
                next === "manage" || next === "applications" || next === "bundles"
                  ? next
                  : undefined,
              q: prev.q,
              system: prev.system,
              tag: prev.tag,
              applicationId: prev.applicationId,
            }),
          });
        }}
        items={[
          { value: "request", label: t("catalog.tab.request") },
          {
            value: "manage",
            label: t(isAdmin ? "catalog.tab.manage" : "catalog.tab.mine"),
          },
          // The application directory belongs to the catalog; only administrators manage it.
          ...(isAdmin
            ? [
                { value: "applications", label: t("catalog.tab.applications") },
                { value: "bundles", label: t("catalog.tab.bundles") },
              ]
            : []),
        ]}
      />
    </div>
  ) : undefined;

  if (isAdmin && search.tab === "bundles") {
    return (
      <BundlesAdminView
        tabs={tabs}
        query={search.q}
        onQueryChange={(q, options) =>
          void navigate({
            search: (prev) => ({
              tab: "bundles",
              q,
              system: prev.system,
              tag: prev.tag,
              applicationId: prev.applicationId,
            }),
            replace: options?.replace,
          })
        }
      />
    );
  }

  // Without the right to a tab, its address shows the request catalog.
  if (isAdmin && search.tab === "applications") {
    return (
      <ApplicationsView
        tabs={tabs}
        query={search.q}
        onQueryChange={(q, options) =>
          void navigate({
            search: (prev) => ({
              tab: "applications",
              q,
              system: prev.system,
              tag: prev.tag,
              applicationId: prev.applicationId,
            }),
            replace: options?.replace,
          })
        }
      />
    );
  }

  if (canManage && search.tab === "manage") {
    return (
      <CatalogAdminListView
        tabs={tabs}
        filters={search}
        onFiltersChange={(next, replace = false) =>
          void navigate({
            search: () => ({
              tab: "manage",
              q: next.q || undefined,
              system: next.system || undefined,
              tag: next.tag,
              draft: next.draft ? true : undefined,
              notRequestable: next.notRequestable ? true : undefined,
              noOwners: next.noOwners ? true : undefined,
              noDescription: next.noDescription ? true : undefined,
              noTags: next.noTags ? true : undefined,
              notApplied: next.notApplied ? true : undefined,
              retired: next.retired ? true : undefined,
              applicationId: next.applicationId,
            }),
            replace,
          })
        }
      />
    );
  }

  const handleUpdateSearch = (
    updater: (prev: CatalogViewSearchState) => CatalogViewSearchState,
    options?: { replace?: boolean },
  ) => {
    void navigate({
      search: (prev) => {
        // Management tab filters stay out of the request tab address.
        const next = updater({
          q: prev.q,
          system: prev.system,
          tag: prev.tag,
          applicationId: prev.applicationId,
          hideOwned: prev.hideOwned,
          for: prev.for,
          items: prev.items,
          panel: prev.panel === "sessions" ? undefined : prev.panel,
        });
        return {
          ...next,
          panel: prev.panel === "sessions" && !next.panel ? "sessions" : next.panel,
        };
      },
      replace: options?.replace,
    });
  };

  return (
    <CatalogView
      tabs={tabs}
      search={{ ...search, panel: search.panel === "sessions" ? undefined : search.panel }}
      onUpdateSearch={handleUpdateSearch}
      onNavigateStep2={() => {
        void navigate({ to: "/requests/new" });
      }}
    />
  );
}
