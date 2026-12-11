import type {
  AdminServiceIdentitiesListQuery,
  CreateServiceIdentityBody,
  RetireServiceIdentityBody,
  SetServiceIdentityOwnerBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const serviceIdentitiesKeys = {
  all: ["service-identities"] as const,
  mine: ["service-identities", "mine"] as const,
  adminList: (query: AdminServiceIdentitiesListQuery = {}) =>
    ["service-identities", "admin", query] as const,
};

export function myServiceIdentitiesQueryOptions() {
  return queryOptions({
    queryKey: serviceIdentitiesKeys.mine,
    queryFn: async () => unwrapEden(await api.api.me["service-identities"].get()),
  });
}

export function createServiceIdentityMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateServiceIdentityBody) =>
      unwrapEden(await api.api.me["service-identities"].post(body)),
  });
}

export function retireMyServiceIdentityMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: RetireServiceIdentityBody }) =>
      unwrapEden(await api.api.me["service-identities"]({ id }).retire.post(body ?? {})),
  });
}

export function adminServiceIdentitiesListQueryOptions(
  query: AdminServiceIdentitiesListQuery = {},
) {
  return queryOptions({
    queryKey: serviceIdentitiesKeys.adminList(query),
    queryFn: async () => unwrapEden(await api.api.admin["service-identities"].get({ query })),
  });
}

export function setServiceIdentityOwnerMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: SetServiceIdentityOwnerBody }) =>
      unwrapEden(await api.api.admin["service-identities"]({ id }).owner.put(body)),
  });
}

export function retireServiceIdentityAsAdminMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: RetireServiceIdentityBody }) =>
      unwrapEden(await api.api.admin["service-identities"]({ id }).retire.post(body ?? {})),
  });
}
