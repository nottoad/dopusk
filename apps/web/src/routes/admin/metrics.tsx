import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { MetricsView } from "../../features/metrics/MetricsView";
import { parseMetricsSearch } from "../../features/metrics/metricsSearch";

export const Route = createFileRoute("/admin/metrics")({
  validateSearch: parseMetricsSearch,
  component: AdminMetricsRoute,
});

function AdminMetricsRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  return (
    <MetricsView
      search={search}
      onSearchChange={(next, options) =>
        void navigate({
          search: () => next,
          replace: options?.replace ?? false,
        })
      }
      onReset={() =>
        void navigate({
          search: () => ({}),
        })
      }
    />
  );
}
