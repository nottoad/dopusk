import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { meQueryOptions } from "../../services/me";
import { setupStateQueryOptions } from "../../services/setup";
import { isSetupDeferred, markSetupDeferred, shouldAutoOpenSetup } from "./setupModel";

export function useSetupAutoOpen(search: Record<string, unknown>) {
  const navigate = useNavigate();
  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";
  const setupQuery = useQuery({ ...setupStateQueryOptions(), enabled: isAdmin });
  const completed = setupQuery.data ? setupQuery.data.completedAt !== undefined : undefined;
  const hasSearch = Object.values(search).some((value) => value !== undefined);

  useEffect(() => {
    if (!shouldAutoOpenSetup({ isAdmin, completed, deferred: isSetupDeferred(), hasSearch })) {
      return;
    }
    markSetupDeferred();
    void navigate({ to: "/admin/setup", search: { step: "sign-in" }, replace: true });
  }, [isAdmin, completed, hasSearch, navigate]);
}
