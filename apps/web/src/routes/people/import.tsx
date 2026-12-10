import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { PeopleImportView } from "../../features/people-import/PeopleImportView";

export const Route = createFileRoute("/people/import")({
  validateSearch: z.object({ system: z.string().optional().catch(undefined) }),
  component: PeopleImportRoute,
});

function PeopleImportRoute() {
  const { system } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <PeopleImportView
      system={system ?? ""}
      onSystemChange={(next) => void navigate({ search: { system: next || undefined } })}
    />
  );
}
