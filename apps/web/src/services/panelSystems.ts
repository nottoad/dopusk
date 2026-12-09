import type {
  CreatePanelSystemBody,
  PanelSystem,
  TaskAccepted,
  UpdatePanelSystemBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const panelSystemKeys = {
  all: ["panel-systems"] as const,
  list: ["panel-systems", "list"] as const,
};

export function panelSystemsQueryOptions() {
  return queryOptions({
    queryKey: panelSystemKeys.list,
    queryFn: async () => unwrapEden(await api.api.admin["panel-systems"].get()),
  });
}

export function createPanelSystemMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreatePanelSystemBody) =>
      unwrapEden(await api.api.admin["panel-systems"].post(body)),
  });
}

export function updatePanelSystemMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: UpdatePanelSystemBody }) =>
      unwrapEden(await api.api.admin["panel-systems"]({ id }).patch(body)),
  });
}

export function checkPanelSystemMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number): Promise<TaskAccepted> =>
      unwrapEden(await api.api.admin["panel-systems"]({ id }).check.post()),
  });
}

export function enablePanelSystemMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number): Promise<PanelSystem> =>
      unwrapEden(await api.api.admin["panel-systems"]({ id }).enable.post()),
  });
}

export function disablePanelSystemMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number): Promise<PanelSystem> =>
      unwrapEden(await api.api.admin["panel-systems"]({ id }).disable.post()),
  });
}
