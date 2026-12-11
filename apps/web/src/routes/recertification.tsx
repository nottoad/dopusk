import { paramIdSchema } from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { TasksView } from "../features/recertification";

const recertificationSearchSchema = z.object({
  tab: z.enum(["pending", "all"]).default("pending").catch("pending"),
  campaignId: paramIdSchema.optional().catch(undefined),
});

export const Route = createFileRoute("/recertification")({
  validateSearch: recertificationSearchSchema,
  component: RecertificationRoute,
});

function RecertificationRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  return (
    <TasksView
      tab={search.tab}
      campaignId={search.campaignId}
      onTabChange={(nextTab) =>
        void navigate({
          search: (prev) => ({ ...prev, tab: nextTab }),
        })
      }
      onCampaignChange={(campaignId) =>
        void navigate({
          search: (prev) => ({ ...prev, campaignId }),
        })
      }
    />
  );
}
