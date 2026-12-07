import type { HierarchyPatch, UpdateHierarchyBody } from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export function hierarchyQueryOptions() {
  return queryOptions({
    queryKey: ["hierarchy"] as const,
    queryFn: async () => unwrapEden(await api.api.admin.hierarchy.get()),
  });
}

export function previewHierarchyMutationOptions() {
  return mutationOptions({
    mutationFn: async (patch: HierarchyPatch) =>
      unwrapEden(await api.api.admin.hierarchy.preview.post(patch)),
  });
}

export function updateHierarchyMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: UpdateHierarchyBody) =>
      unwrapEden(await api.api.admin.hierarchy.put(body)),
  });
}
