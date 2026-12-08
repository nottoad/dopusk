import type {
  ApplicationListQuery,
  BulkAssignApplicationBody,
  CreateApplicationBody,
  SetEntitlementApplicationBody,
  UpdateApplicationBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const applicationKeys = {
  all: ["applications"] as const,
  catalogOptions: ["applications", "catalogOptions"] as const,
  adminList: (query?: ApplicationListQuery) => ["applications", "adminList", query ?? {}] as const,
};

// Summaries for the catalog filter; every signed-in caller may read them.
export function catalogApplicationsQueryOptions() {
  return queryOptions({
    queryKey: applicationKeys.catalogOptions,
    queryFn: async () => unwrapEden(await api.api.catalog.applications.get()),
  });
}

export function applicationsListQueryOptions(query?: ApplicationListQuery) {
  return queryOptions({
    queryKey: applicationKeys.adminList(query),
    queryFn: async () => unwrapEden(await api.api.admin.applications.get({ query: query ?? {} })),
  });
}

export function createApplicationMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateApplicationBody) =>
      unwrapEden(await api.api.admin.applications.post(body)),
  });
}

export function updateApplicationMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: string; body: UpdateApplicationBody }) =>
      unwrapEden(await api.api.admin.applications({ id }).patch(body)),
  });
}

export function deleteApplicationMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) => unwrapEden(await api.api.admin.applications({ id }).delete()),
  });
}

export function assignApplicationMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: BulkAssignApplicationBody) =>
      unwrapEden(await api.api.admin.applications.assign.post(body)),
  });
}

export function setEntitlementApplicationMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: SetEntitlementApplicationBody }) =>
      unwrapEden(await api.api.admin.entitlements({ id }).application.put(body)),
  });
}
