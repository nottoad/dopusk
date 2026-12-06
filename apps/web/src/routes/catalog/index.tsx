import { catalogListQuerySchema, paramIdSchema } from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { CatalogView, type CatalogViewSearchState } from "../../features/catalog/CatalogView";
import { catalogTagSearchSchema } from "../../features/catalog/catalogTags";

const catalogSearchSchema = z.object({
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
});

export const Route = createFileRoute("/catalog/")({
  validateSearch: catalogSearchSchema,
  component: CatalogRoute,
});

function CatalogRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const handleUpdateSearch = (
    updater: (prev: CatalogViewSearchState) => CatalogViewSearchState,
    options?: { replace?: boolean },
  ) => {
    void navigate({
      search: (prev) => {
        const next = updater({
          ...prev,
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
      search={{ ...search, panel: search.panel === "sessions" ? undefined : search.panel }}
      onUpdateSearch={handleUpdateSearch}
      onNavigateStep2={() => {
        void navigate({ to: "/requests/new" });
      }}
    />
  );
}
