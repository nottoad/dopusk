import { requestItemKindSchema, requestKindSchema } from "@dopusk/contract";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import {
  RequestsListView,
  type RequestsSearchState,
} from "../../features/requests/RequestsListView";

const requestsSearchSchema = z.object({
  tab: z.enum(["sent", "forMe", "all"]).optional().catch(undefined),
  archive: z.enum(["active", "archived"]).optional().catch(undefined),
  status: z.enum(["all", "in_progress", "completed"]).optional().catch(undefined),
  type: z
    .enum(["all", ...requestKindSchema.options, requestItemKindSchema.enum.extension])
    .optional()
    .catch(undefined),
  q: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/requests/")({
  validateSearch: requestsSearchSchema,
  component: RequestsRoute,
});

function RequestsRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const resolvedSearch: RequestsSearchState = {
    tab: search.tab ?? "sent",
    archive: search.archive ?? "active",
    status: search.status ?? "all",
    type: search.type ?? "all",
    q: search.q,
  };

  return (
    <RequestsListView
      search={resolvedSearch}
      onSearchChange={(next, replace = false) =>
        void navigate({
          search: () => ({
            tab: next.tab === "sent" ? undefined : next.tab,
            archive: next.archive === "active" ? undefined : next.archive,
            status: next.status === "all" ? undefined : next.status,
            type: next.type === "all" ? undefined : next.type,
            q: next.q || undefined,
          }),
          replace,
        })
      }
    />
  );
}
