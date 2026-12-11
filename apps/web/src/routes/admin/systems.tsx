import type { PanelSystem } from "@dopusk/contract";
import { Panel, SkeletonRows } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useRef } from "react";
import { z } from "zod";
import { BlockErrorState } from "../../features/shell/StateScreens";
import { SystemsView } from "../../features/shell/SystemsView";
import { PanelSystemWizard } from "../../features/systems/PanelSystemWizard";
import { panelSystemsQueryOptions } from "../../services";

const systemsSearchSchema = z.object({
  q: z.string().optional().catch(undefined),
  panel: z.coerce.number().int().positive().optional().catch(undefined),
});

export const Route = createFileRoute("/admin/systems")({
  validateSearch: systemsSearchSchema,
  component: SystemsRoute,
});

function SystemsRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  if (search.panel !== undefined) {
    return (
      <PanelSystemTarget id={search.panel} onClose={() => void navigate({ search: () => ({}) })} />
    );
  }
  return (
    <SystemsView
      queryText={search.q ?? ""}
      onQueryChange={(nextQ) =>
        void navigate({
          search: () => ({ q: nextQ }),
          replace: true,
        })
      }
    />
  );
}

function PanelSystemTarget({ id, onClose }: { id: number; onClose: () => void }) {
  const panels = useQuery(panelSystemsQueryOptions());
  const previous = useRef<PanelSystem | undefined>(undefined);
  const fresh = panels.data?.items.find((item) => item.id === id);
  if (fresh) previous.current = fresh;
  const panel = fresh ?? (previous.current?.id === id ? previous.current : undefined);
  if (!panel) {
    return (
      <Panel>
        {panels.isLoading ? (
          <SkeletonRows rows={6} />
        ) : (
          <BlockErrorState onRetry={() => void panels.refetch()} />
        )}
      </Panel>
    );
  }
  return <PanelSystemWizard key={panel.id} system={panel} onClose={onClose} />;
}
