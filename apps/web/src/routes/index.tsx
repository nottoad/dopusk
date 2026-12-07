import { createFileRoute, redirect } from "@tanstack/react-router";
import { HomeView } from "../features/home/HomeView";
import { useSetupAutoOpen } from "../features/setup/useSetupAutoOpen";
import { myAccessSearchSchema } from "./access";

export const Route = createFileRoute("/")({
  validateSearch: myAccessSearchSchema,
  beforeLoad: ({ search, location }) => {
    if (["tab", "q", "filter", "extend"].some((key) => Object.hasOwn(location.search, key))) {
      throw redirect({ to: "/access", search, hash: location.hash, replace: true });
    }
  },
  component: HomeRoute,
});

function HomeRoute() {
  useSetupAutoOpen(Route.useSearch());

  return <HomeView />;
}
