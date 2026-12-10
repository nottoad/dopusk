import { mutationOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const governanceKeys = { pending: ["governance", "pending"] as const };

export function governancePendingQueryOptions() {
  return queryOptions({
    queryKey: governanceKeys.pending,
    queryFn: async () => unwrapEden(await api.api.admin.governance.get()),
  });
}

export function governanceDecisionMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, action }: { id: number; action: "approve" | "reject" | "cancel" }) => {
      const endpoint = api.api.admin.governance({ id });
      if (action === "approve") return unwrapEden(await endpoint.approve.post({}));
      if (action === "reject") return unwrapEden(await endpoint.reject.post({}));
      return unwrapEden(await endpoint.cancel.post({}));
    },
  });
}

export async function invalidateGovernanceChanges(client: QueryClient) {
  await Promise.all([
    client.invalidateQueries({ queryKey: ["catalog"] }),
    client.invalidateQueries({ queryKey: ["panel-systems"] }),
    client.invalidateQueries({ queryKey: ["governance"] }),
  ]);
}
