import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PeopleImportView } from "../../features/people-import/PeopleImportView";

export const Route = createFileRoute("/people/import_/$system")({
  component: PeopleImportSystemRoute,
});

function PeopleImportSystemRoute() {
  const { system } = Route.useParams();
  const navigate = useNavigate();
  return (
    <PeopleImportView
      system={system}
      onSystemChange={(next) => {
        if (next) void navigate({ to: "/people/import/$system", params: { system: next } });
        else void navigate({ to: "/people/import" });
      }}
    />
  );
}
