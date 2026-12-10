import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PeopleImportView } from "../../features/people-import/PeopleImportView";

export const Route = createFileRoute("/people/import")({
  component: PeopleImportRoute,
});

function PeopleImportRoute() {
  const navigate = useNavigate();
  return (
    <PeopleImportView
      system=""
      onSystemChange={(next) => {
        if (next) void navigate({ to: "/people/import/$system", params: { system: next } });
      }}
    />
  );
}
