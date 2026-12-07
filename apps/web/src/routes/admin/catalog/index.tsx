import { createFileRoute, redirect } from "@tanstack/react-router";
import { catalogSearchSchema } from "../../catalog/index";

export const Route = createFileRoute("/admin/catalog/")({
  validateSearch: catalogSearchSchema,
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/catalog", search: { ...search, tab: "manage" }, replace: true });
  },
});
