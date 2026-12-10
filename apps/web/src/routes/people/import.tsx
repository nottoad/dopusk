import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { PeopleImportView } from "../../features/people-import/PeopleImportView";

export const Route = createFileRoute("/people/import")({
  validateSearch: z.object({
    system: z.unknown().optional(),
  }),
  component: PeopleImportRoute,
});

function PeopleImportRoute() {
  const { system } = Route.useSearch();
  const search = useRouter().history.location.search;
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <PeopleImportView
      system={
        typeof system === "string" ? system : (new URLSearchParams(search).get("system") ?? "")
      }
      onSystemChange={(next) => void navigate({ search: { system: next || undefined } })}
    />
  );
}
