import type {
  ChangeGrantLevelBody,
  ExtendGrantBody,
  GrantsMineQuery,
  RevokeGrantBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const grantKeys = {
  all: ["grants"] as const,
  mine: (query?: GrantsMineQuery) => ["grants", "mine", query ?? {}] as const,
};

export function grantsMineQueryOptions(query?: GrantsMineQuery) {
  return queryOptions({
    queryKey: grantKeys.mine(query),
    queryFn: async () => unwrapEden(await api.api.grants.mine.get({ query: query ?? {} })),
  });
}

export function revokeGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: RevokeGrantBody }) =>
      unwrapEden(await api.api.grants({ id }).revoke.post(body ?? {})),
  });
}

export function extendGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: ExtendGrantBody }) =>
      unwrapEden(await api.api.grants({ id }).extend.post(body)),
  });
}

export function changeGrantLevelMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: ChangeGrantLevelBody }) =>
      unwrapEden(await api.api.grants({ id }).level.post(body)),
  });
}

export function retryGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.grants({ id }).retry.post()),
  });
}

export function closeGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.grants({ id }).close.post()),
  });
}
