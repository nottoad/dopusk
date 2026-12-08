import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { PersonCardView, type PersonTab } from "../../features/people/PersonCardView";

const personCardSearchSchema = z.object({
  tab: z
    .enum(["access", "history", "owns", "accounts", "sign-in", "offboarding"])
    .optional()
    .catch(undefined),
  panel: z.enum(["merge", "sessions"]).optional().catch(undefined),
  mergeWith: z.coerce.number().int().positive().optional().catch(undefined),
});

export const Route = createFileRoute("/people/$id")({
  validateSearch: personCardSearchSchema,
  component: PersonCardRoute,
});

function PersonCardRoute() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const parsedId = /^\d+$/.test(id) ? Number(id) : NaN;
  const activeTab: PersonTab = search.tab ?? "access";

  return (
    <PersonCardView
      personId={parsedId}
      tab={activeTab}
      mergeOpen={search.panel === "merge"}
      initialMergeSourceId={search.mergeWith}
      onMergeOpenChange={(open) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            panel: open ? "merge" : prev.panel === "merge" ? undefined : prev.panel,
            mergeWith: open ? prev.mergeWith : undefined,
          }),
        })
      }
      onTabChange={(nextTab) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            tab: nextTab === "access" ? undefined : nextTab,
          }),
        })
      }
    />
  );
}
