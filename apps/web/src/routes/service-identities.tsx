import { createFileRoute } from "@tanstack/react-router";
import { ServiceIdentitiesView } from "../features/service-identities";

export const Route = createFileRoute("/service-identities")({
  component: ServiceIdentitiesRoute,
});

function ServiceIdentitiesRoute() {
  return <ServiceIdentitiesView />;
}
