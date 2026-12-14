import type {
  ArchiveRequestBody,
  CancelCommentBody,
  CreateRequestBody,
  ItemDecisionBody,
  ListQuery,
  RequestsListQuery,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const requestKeys = {
  all: ["requests"] as const,
  list: (query?: RequestsListQuery) => ["requests", "list", query ?? {}] as const,
  detail: (id: number) => ["requests", "detail", id] as const,
  approvals: (query?: ListQuery) => ["requests", "approvals", query ?? {}] as const,
  approvalsDecided: (query?: ListQuery) => ["requests", "approvalsDecided", query ?? {}] as const,
};

export function requestsListQueryOptions(query?: RequestsListQuery) {
  return queryOptions({
    queryKey: requestKeys.list(query),
    queryFn: async () => unwrapEden(await api.api.requests.get({ query: query ?? {} })),
  });
}

export function requestDetailQueryOptions(id: number) {
  return queryOptions({
    queryKey: requestKeys.detail(id),
    queryFn: async () => unwrapEden(await api.api.requests({ id }).get()),
  });
}

export function createRequestMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateRequestBody) => unwrapEden(await api.api.requests.post(body)),
  });
}

export function cancelRequestMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: CancelCommentBody }) =>
      unwrapEden(await api.api.requests({ id }).cancel.post(body ?? {})),
  });
}

export function archiveRequestMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: ArchiveRequestBody }) =>
      unwrapEden(await api.api.requests({ id }).archive.post(body ?? {})),
  });
}

export function cancelRequestItemMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body?: CancelCommentBody }) =>
      unwrapEden(await api.api["request-items"]({ id }).cancel.post(body ?? {})),
  });
}

export function approvalsListQueryOptions(query?: ListQuery) {
  return queryOptions({
    queryKey: requestKeys.approvals(query),
    queryFn: async () => unwrapEden(await api.api.approvals.get({ query: query ?? {} })),
  });
}

export function approvalsDecidedQueryOptions(query?: ListQuery) {
  return queryOptions({
    queryKey: requestKeys.approvalsDecided(query),
    queryFn: async () => unwrapEden(await api.api.approvals.decided.get({ query: query ?? {} })),
  });
}

export function decideRequestItemMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: ItemDecisionBody }) =>
      unwrapEden(await api.api["request-items"]({ id }).decision.post(body)),
  });
}

export function retryRequestOffboardingMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) =>
      unwrapEden(await api.api.requests({ id }).offboarding.retry.post()),
  });
}
