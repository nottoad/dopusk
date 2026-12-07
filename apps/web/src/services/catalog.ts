import type {
  AdminCatalogListQuery,
  AdminCatalogTagsQuery,
  CatalogListQuery,
  CatalogTagsQuery,
  CreateEntitlementBody,
  ListQuery,
  RevisionBody,
  SetEntitlementCoversBody,
  SetOwnersBody,
  UpdateEntitlementBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const catalogKeys = {
  all: ["catalog"] as const,
  list: (query?: CatalogListQuery) => ["catalog", "list", query ?? {}] as const,
  detail: (id: number) => ["catalog", "detail", id] as const,
  holders: (id: number, query?: ListQuery) => ["catalog", "holders", id, query ?? {}] as const,
  tags: (query: CatalogTagsQuery) => ["catalog", "tags", query] as const,
  adminTags: (query: AdminCatalogTagsQuery) => ["catalog", "adminTags", query] as const,
  adminList: (query?: AdminCatalogListQuery) => ["catalog", "adminList", query ?? {}] as const,
  adminDetail: (id: number) => ["catalog", "adminDetail", id] as const,
};

export function catalogListQueryOptions(query?: CatalogListQuery) {
  return queryOptions({
    queryKey: catalogKeys.list(query),
    queryFn: async () => unwrapEden(await api.api.catalog.get({ query: query ?? {} })),
  });
}

export function catalogDetailQueryOptions(id: number) {
  return queryOptions({
    queryKey: catalogKeys.detail(id),
    queryFn: async () => unwrapEden(await api.api.catalog({ id }).get()),
  });
}

export function catalogTagsQueryOptions(query: CatalogTagsQuery) {
  return queryOptions({
    queryKey: catalogKeys.tags(query),
    queryFn: async () => unwrapEden(await api.api.catalog.tags.get({ query })),
  });
}

export function adminCatalogTagsQueryOptions(query: AdminCatalogTagsQuery) {
  return queryOptions({
    queryKey: catalogKeys.adminTags(query),
    queryFn: async () => unwrapEden(await api.api.admin.catalog.tags.get({ query })),
  });
}

export function entitlementHoldersQueryOptions(id: number, query?: ListQuery) {
  return queryOptions({
    queryKey: catalogKeys.holders(id, query),
    queryFn: async () =>
      unwrapEden(await api.api.entitlements({ id }).holders.get({ query: query ?? {} })),
  });
}

export function adminCatalogQueryOptions(query?: AdminCatalogListQuery) {
  return queryOptions({
    queryKey: catalogKeys.adminList(query),
    queryFn: async () => unwrapEden(await api.api.admin.catalog.get({ query: query ?? {} })),
  });
}

export function adminEntitlementQueryOptions(id: number) {
  return queryOptions({
    queryKey: catalogKeys.adminDetail(id),
    queryFn: async () => unwrapEden(await api.api.admin.entitlements({ id }).get()),
  });
}

export function createEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateEntitlementBody) =>
      unwrapEden(await api.api.admin.entitlements.post(body)),
  });
}

export function updateEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: UpdateEntitlementBody }) =>
      unwrapEden(await api.api.admin.entitlements({ id }).patch(body)),
  });
}

export function retireEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: RevisionBody }) =>
      unwrapEden(await api.api.admin.entitlements({ id }).retire.post(body)),
  });
}

export function restoreEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: RevisionBody }) =>
      unwrapEden(await api.api.admin.entitlements({ id }).restore.post(body)),
  });
}

export function deleteEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.admin.entitlements({ id }).delete()),
  });
}

export function applyEntitlementMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) =>
      unwrapEden(await api.api.admin.entitlements({ id }).apply.post()),
  });
}

export function setEntitlementCoversMutationOptions(id: number) {
  return mutationOptions({
    mutationFn: async (body: SetEntitlementCoversBody) =>
      unwrapEden(await api.api.admin.entitlements({ id }).covers.put(body)),
  });
}

export function setEntitlementOwnersMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: SetOwnersBody }) =>
      unwrapEden(await api.api.admin.entitlements({ id }).owners.put(body)),
  });
}
