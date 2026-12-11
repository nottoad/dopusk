import type {
  CreateRecertificationCampaignBody,
  DecideRecertificationItemBody,
  RecertificationCampaignsQuery,
  RecertificationTasksQuery,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const recertificationKeys = {
  all: ["recertification"] as const,
  campaigns: (query?: RecertificationCampaignsQuery) =>
    ["recertification", "campaigns", query ?? {}] as const,
  tasks: (query?: RecertificationTasksQuery) => ["recertification", "tasks", query ?? {}] as const,
};

export function recertificationCampaignsQueryOptions(query?: RecertificationCampaignsQuery) {
  return queryOptions({
    queryKey: recertificationKeys.campaigns(query),
    queryFn: async () =>
      unwrapEden(await api.api.recertification.campaigns.get({ query: query ?? {} })),
  });
}

export function createRecertificationCampaignMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateRecertificationCampaignBody) =>
      unwrapEden(await api.api.recertification.campaigns.post(body)),
  });
}

export function cancelRecertificationCampaignMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) =>
      unwrapEden(await api.api.recertification.campaigns({ id }).cancel.post()),
  });
}

export function recertificationTasksQueryOptions(query?: RecertificationTasksQuery) {
  return queryOptions({
    queryKey: recertificationKeys.tasks(query),
    queryFn: async () =>
      unwrapEden(await api.api.recertification.tasks.get({ query: query ?? {} })),
  });
}

export function decideRecertificationItemMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: DecideRecertificationItemBody }) =>
      unwrapEden(await api.api.recertification.items({ id }).decide.post(body)),
  });
}
