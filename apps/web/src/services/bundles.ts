import type {
  AdminBundlesQuery,
  BundleGrantsMineQuery,
  CatalogBundlesQuery,
  CreateBundleBody,
  CreateBundleRequestBody,
  ExtendBundleGrantBody,
  RevisionBody,
  RevokeBundleGrantBody,
  UpdateBundleBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const bundleKeys = {
  all: ["bundles"] as const,
  catalogList: (query?: CatalogBundlesQuery) => ["bundles", "catalog", query ?? {}] as const,
  catalogDetail: (id: number, forPerson?: number) =>
    ["bundles", "catalogDetail", id, forPerson ?? null] as const,
  adminList: (query?: AdminBundlesQuery) => ["bundles", "admin", query ?? {}] as const,
  adminDetail: (id: number) => ["bundles", "adminDetail", id] as const,
  mine: (query?: BundleGrantsMineQuery) => ["bundles", "mine", query ?? {}] as const,
  grantDetail: (id: number) => ["bundles", "grantDetail", id] as const,
};

export function catalogBundlesQueryOptions(query?: CatalogBundlesQuery) {
  return queryOptions({
    queryKey: bundleKeys.catalogList(query),
    queryFn: async () => unwrapEden(await api.api.catalog.bundles.get({ query: query ?? {} })),
  });
}

export function catalogBundleDetailQueryOptions(id: number, forPerson?: number) {
  return queryOptions({
    queryKey: bundleKeys.catalogDetail(id, forPerson),
    queryFn: async () =>
      unwrapEden(
        await api.api.catalog
          .bundles({ id })
          .get({ query: forPerson !== undefined ? { for: forPerson } : {} }),
      ),
    enabled: id > 0,
  });
}

export function adminBundlesQueryOptions(query?: AdminBundlesQuery) {
  return queryOptions({
    queryKey: bundleKeys.adminList(query),
    queryFn: async () => unwrapEden(await api.api.admin.bundles.get({ query: query ?? {} })),
  });
}

export function adminBundleDetailQueryOptions(id: number) {
  return queryOptions({
    queryKey: bundleKeys.adminDetail(id),
    queryFn: async () => unwrapEden(await api.api.admin.bundles({ id }).get()),
    enabled: id > 0,
  });
}

export function createBundleMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateBundleBody) =>
      unwrapEden(await api.api.admin.bundles.post(body)),
  });
}

export function updateBundleMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: UpdateBundleBody }) =>
      unwrapEden(await api.api.admin.bundles({ id }).patch(body)),
  });
}

export function retireBundleMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: RevisionBody }) =>
      unwrapEden(await api.api.admin.bundles({ id }).retire.post(body)),
  });
}

export function restoreBundleMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: RevisionBody }) =>
      unwrapEden(await api.api.admin.bundles({ id }).restore.post(body)),
  });
}

export function deleteBundleMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.admin.bundles({ id }).delete()),
  });
}

export function createBundleRequestMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateBundleRequestBody) =>
      unwrapEden(await api.api["bundle-requests"].post(body)),
  });
}

export function myBundleGrantsQueryOptions(query?: BundleGrantsMineQuery) {
  return queryOptions({
    queryKey: bundleKeys.mine(query),
    queryFn: async () =>
      unwrapEden(await api.api["bundle-grants"].mine.get({ query: query ?? {} })),
  });
}

export function bundleGrantDetailQueryOptions(id: number) {
  return queryOptions({
    queryKey: bundleKeys.grantDetail(id),
    queryFn: async () => unwrapEden(await api.api["bundle-grants"]({ id }).get()),
    enabled: id > 0,
  });
}

export function revokeBundleGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: RevokeBundleGrantBody }) =>
      unwrapEden(await api.api["bundle-grants"]({ id }).revoke.post(body ?? {})),
  });
}

export function extendBundleGrantMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: ExtendBundleGrantBody }) =>
      unwrapEden(await api.api["bundle-grants"]({ id }).extend.post(body)),
  });
}
