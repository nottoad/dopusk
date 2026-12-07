import { personKindSchema, personStatusSchema } from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import {
  PeopleDirectoryView,
  type PeopleKindFilter,
  type PeopleStatusFilter,
} from "../../features/people/PeopleDirectoryView";

const peopleSearchSchema = z.object({
  q: z.string().optional().catch(undefined),
  status: z
    .enum(["all", ...personStatusSchema.options])
    .optional()
    .catch(undefined),
  kind: z
    .enum(["all", ...personKindSchema.options])
    .optional()
    .catch(undefined),
  showOffboarded: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
    .optional()
    .catch(undefined),
  showMerged: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute("/people/")({
  validateSearch: peopleSearchSchema,
  component: PeopleDirectoryRoute,
});

function PeopleDirectoryRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const statusFilter: PeopleStatusFilter = search.status ?? "all";
  const kindFilter: PeopleKindFilter = search.kind ?? "all";
  const showOffboarded = Boolean(search.showOffboarded);
  const showMerged = Boolean(search.showMerged);

  return (
    <PeopleDirectoryView
      queryText={search.q ?? ""}
      statusFilter={statusFilter}
      kindFilter={kindFilter}
      showOffboarded={showOffboarded}
      showMerged={showMerged}
      onQueryChange={(nextQ) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            q: nextQ,
          }),
          replace: true,
        })
      }
      onStatusChange={(nextStatus) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            status: nextStatus === "all" ? undefined : nextStatus,
          }),
        })
      }
      onKindChange={(nextKind) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            kind: nextKind === "all" ? undefined : nextKind,
          }),
        })
      }
      onShowOffboardedChange={(nextShow) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            showOffboarded: nextShow ? true : undefined,
          }),
        })
      }
      onShowMergedChange={(nextShow) =>
        void navigate({
          search: (prev) => ({
            ...prev,
            showMerged: nextShow ? true : undefined,
          }),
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
