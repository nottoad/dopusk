import {
  recertificationCampaignStatusSchema,
  recertificationScopeKindSchema,
} from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { CampaignsView } from "../../features/recertification";

const campaignsSearchSchema = z.object({
  status: recertificationCampaignStatusSchema.optional().catch(undefined),
  scopeKind: recertificationScopeKindSchema.optional().catch(undefined),
});

export const Route = createFileRoute("/admin/recertification")({
  validateSearch: campaignsSearchSchema,
  component: AdminRecertificationRoute,
});

function AdminRecertificationRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  return (
    <CampaignsView
      statusFilter={search.status}
      scopeKindFilter={search.scopeKind}
      onStatusChange={(status) =>
        void navigate({
          search: (prev) => ({ ...prev, status }),
        })
      }
      onScopeKindChange={(scopeKind) =>
        void navigate({
          search: (prev) => ({ ...prev, scopeKind }),
        })
      }
      onResetFilters={() =>
        void navigate({
          search: () => ({}),
        })
      }
    />
  );
}
