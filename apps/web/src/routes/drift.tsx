import { driftListQuerySchema } from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { DriftView } from "../features/drift/DriftView";
import type { DriftFilters } from "../features/drift/driftHelpers";

const driftSearchSchema = z.object({
  tab: z.enum(["drift", "closed", "runs"]).optional().catch(undefined),
  system: z.string().optional().catch(undefined),
  kind: driftListQuerySchema.shape.kind.catch(undefined),
  managedBy: driftListQuerySchema.shape.managedBy.catch(undefined),
  entitlement: driftListQuerySchema.shape.entitlement.catch(undefined),
  q: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/drift")({
  validateSearch: driftSearchSchema,
  component: DriftRoute,
});

function DriftRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const filters: DriftFilters = {
    tab: search.tab ?? "drift",
    system: search.system,
    kind: search.kind,
    managedBy: search.managedBy,
    entitlement: search.entitlement,
    q: search.q,
  };

  return (
    <DriftView
      filters={filters}
      onFiltersChange={(next, replace = false) =>
        void navigate({
          search: () => ({
            tab: next.tab === "drift" ? undefined : next.tab,
            system: next.system || undefined,
            kind: next.kind || undefined,
            managedBy: next.managedBy,
            entitlement: next.entitlement,
            q: next.q || undefined,
          }),
          replace,
        })
      }
    />
  );
}
