import type { DriftListQuery, LinkExternalAccountBody, ReconcileRunsQuery } from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const driftKeys = {
  all: ["drift"] as const,
  list: (query?: DriftListQuery) => ["drift", "list", query ?? {}] as const,
  runs: (query?: ReconcileRunsQuery) => ["drift", "runs", query ?? {}] as const,
  summary: ["drift", "summary"] as const,
};

export function driftListQueryOptions(query?: DriftListQuery) {
  return queryOptions({
    queryKey: driftKeys.list(query),
    queryFn: async () => unwrapEden(await api.api.drift.get({ query: query ?? {} })),
  });
}

export function reconcileRunsQueryOptions(query?: ReconcileRunsQuery) {
  return queryOptions({
    queryKey: driftKeys.runs(query),
    queryFn: async () => unwrapEden(await api.api.reconcile.runs.get({ query: query ?? {} })),
  });
}

export function reconcileSummaryQueryOptions() {
  return queryOptions({
    queryKey: driftKeys.summary,
    queryFn: async () => unwrapEden(await api.api.reconcile.summary.get()),
  });
}

export function acceptDriftMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.drift({ id }).accept.post()),
  });
}

export function enforceDriftMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.drift({ id }).enforce.post()),
  });
}

export function enforceAccountDriftMutationOptions() {
  return mutationOptions({
    mutationFn: async (accountId: number) =>
      unwrapEden(await api.api.drift.accounts({ id: accountId }).enforce.post()),
  });
}

export function removeAccountAccessMutationOptions() {
  return mutationOptions({
    mutationFn: async (accountId: number) =>
      unwrapEden(await api.api.drift.accounts({ id: accountId })["remove-all-access"].post()),
  });
}

export function linkExternalAccountMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: LinkExternalAccountBody }) =>
      unwrapEden(await api.api["external-accounts"]({ id }).link.post(body)),
  });
}
