import type {
  ExternalAccountLookupQuery,
  OffboardApproveBody,
  OffboardBody,
  OffboardDecisionBody,
  OffboardRescheduleBody,
  OnboardingCheckQuery,
  OnboardingCreateBody,
  PeopleListQuery,
  PersonMergeBody,
  UpdatePersonBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const peopleKeys = {
  all: ["people"] as const,
  list: (query?: PeopleListQuery) => ["people", "list", query ?? {}] as const,
  duplicates: () => ["people", "duplicates"] as const,
  detail: (id: number) => ["people", "detail", id] as const,
  mergePreview: (targetId: number, sourceId: number) =>
    ["people-merge-preview", targetId, sourceId] as const,
  onboardingCheck: (query: OnboardingCheckQuery) => ["people", "onboardingCheck", query] as const,
};

export function peopleListQueryOptions(query?: PeopleListQuery) {
  return queryOptions({
    queryKey: peopleKeys.list(query),
    queryFn: async () => unwrapEden(await api.api.people.get({ query: query ?? {} })),
  });
}

export function peopleDuplicatesQueryOptions() {
  return queryOptions({
    queryKey: peopleKeys.duplicates(),
    queryFn: async () => unwrapEden(await api.api.people.duplicates.get()),
  });
}

export function personDetailQueryOptions(id: number) {
  return queryOptions({
    queryKey: peopleKeys.detail(id),
    queryFn: async () => unwrapEden(await api.api.people({ id }).get()),
  });
}

export function onboardingCheckQueryOptions(query: OnboardingCheckQuery) {
  return queryOptions({
    queryKey: peopleKeys.onboardingCheck(query),
    queryFn: async () => unwrapEden(await api.api.onboarding.check.get({ query })),
  });
}

export function createOnboardingMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: OnboardingCreateBody) =>
      unwrapEden(await api.api.onboarding.post(body)),
  });
}

export function retryOnboardingAccountMutationOptions() {
  return mutationOptions({
    mutationFn: async (requestId: number) =>
      unwrapEden(await api.api.onboarding({ requestId })["retry-account"].post()),
  });
}

export function resendInviteMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) =>
      unwrapEden(await api.api.people({ id })["resend-invite"].post()),
  });
}

export function offboardPersonMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: OffboardBody }) =>
      unwrapEden(await api.api.people({ id }).offboard.post(body)),
  });
}

export function approveOffboardMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: OffboardApproveBody }) =>
      unwrapEden(await api.api.people({ id }).offboard.approve.post(body)),
  });
}

export function rejectOffboardMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: OffboardDecisionBody }) =>
      unwrapEden(await api.api.people({ id }).offboard.reject.post(body)),
  });
}

export function cancelOffboardMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: OffboardDecisionBody }) =>
      unwrapEden(await api.api.people({ id }).offboard.cancel.post(body)),
  });
}

export function rescheduleOffboardMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: OffboardRescheduleBody }) =>
      unwrapEden(await api.api.people({ id }).offboard.reschedule.post(body)),
  });
}

export function retryOffboardMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) =>
      unwrapEden(await api.api.people({ id }).offboard.retry.post()),
  });
}

export function updatePersonMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: number; body: UpdatePersonBody }) =>
      unwrapEden(await api.api.admin.people({ id }).patch(body)),
  });
}

export async function lookupExternalAccounts(query: ExternalAccountLookupQuery) {
  return unwrapEden(await api.api.admin["external-accounts"].get({ query }));
}

export async function linkManualExternalAccount(id: number, personId: number) {
  return unwrapEden(await api.api.admin["external-accounts"]({ id }).link.post({ personId }));
}

export async function unlinkManualExternalAccount(id: number, personId: number) {
  return unwrapEden(
    await api.api.admin["external-accounts"]({ id }).link.delete(undefined, {
      query: { personId },
    }),
  );
}

export function reactivatePersonMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.people({ id }).reactivate.post()),
  });
}

export function personMergePreviewQueryOptions(targetId: number, sourceId: number) {
  return queryOptions({
    queryKey: peopleKeys.mergePreview(targetId, sourceId),
    staleTime: 0,
    queryFn: async () =>
      unwrapEden(
        await api.api.people({ id: targetId })["merge-preview"].get({ query: { sourceId } }),
      ),
  });
}

export function mergePersonMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ targetId, body }: { targetId: number; body: PersonMergeBody }) =>
      unwrapEden(await api.api.people({ id: targetId }).merge.post(body)),
  });
}
