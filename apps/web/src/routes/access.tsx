import { paramIdSchema } from "@dopusk/contract";
import { createFileRoute, useNavigate, useSearch } from "@tanstack/react-router";
import { z } from "zod";
import { MyAccessView } from "../features/my-access/MyAccessView";

export const myAccessSearchSchema = z.object({
  tab: z.enum(["active", "history"]).optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  filter: z.enum(["all", "expiring", "privileged"]).optional().catch(undefined),
  extend: paramIdSchema.optional().catch(undefined),
});

export const Route = createFileRoute("/access")({
  validateSearch: myAccessSearchSchema,
  component: AccessRoute,
});

function AccessRoute() {
  return <MyAccessRouteView from="/access" />;
}

export function MyAccessRouteView({ from }: { from: "/" | "/access" }) {
  const search = useSearch({ from });
  const navigate = useNavigate({ from });

  return (
    <MyAccessView
      tab={search.tab ?? "active"}
      queryText={search.q ?? ""}
      filter={search.filter ?? "all"}
      extendGrantId={search.extend}
      onTabChange={(nextTab) =>
        void navigate({
          to: "/access",
          search: (prev) => ({ ...prev, tab: nextTab }),
        })
      }
      onQueryChange={(nextQ) =>
        void navigate({
          to: "/access",
          search: (prev) => ({ ...prev, q: nextQ }),
          replace: true,
        })
      }
      onFilterChange={(nextFilter) =>
        void navigate({
          to: "/access",
          search: (prev) => ({ ...prev, filter: nextFilter }),
        })
      }
      onExtendGrantIdChange={(nextExtend) =>
        void navigate({
          to: "/access",
          search: (prev) => ({ ...prev, extend: nextExtend }),
          replace: true,
        })
      }
    />
  );
}
