import type {
  AdminUsersListQuery,
  AuditListQuery,
  BanUserBody,
  ImportGroupsApplyBody,
  ImportGroupsPreviewQuery,
  ImportMembersApplyBody,
  ImportMembersPreviewQuery,
  PeopleImportApplyBody,
  SignInMethodsResponse,
  UnbanUserBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const adminKeys = {
  users: (query?: AdminUsersListQuery) => ["admin", "users", query ?? {}] as const,
  userSessions: (id: string) => ["admin", "userSessions", id] as const,
  personSignInMethods: (id: number) => ["admin", "personSignInMethods", id] as const,
  importGroupsPreview: (query: ImportGroupsPreviewQuery) =>
    ["admin", "importGroupsPreview", query] as const,
  importMembersPreview: (query: ImportMembersPreviewQuery) =>
    ["admin", "importMembersPreview", query] as const,
  audit: (query?: AuditListQuery) => ["admin", "audit", query ?? {}] as const,
};

export function adminUsersQueryOptions(query?: AdminUsersListQuery) {
  return queryOptions({
    queryKey: adminKeys.users(query),
    queryFn: async () => unwrapEden(await api.api.admin.users.get({ query: query ?? {} })),
  });
}

export function adminUserSessionsQueryOptions(id: string) {
  return queryOptions({
    queryKey: adminKeys.userSessions(id),
    queryFn: async () => unwrapEden(await api.api.admin.users({ id }).sessions.get()),
  });
}

export function personSignInMethodsQueryOptions(personId: number) {
  return queryOptions({
    queryKey: adminKeys.personSignInMethods(personId),
    queryFn: async (): Promise<SignInMethodsResponse> =>
      unwrapEden(await api.api.people({ id: personId })["sign-in-methods"].get()),
  });
}

export function adminUnlinkSignInMethodMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ personId, accountId }: { personId: number; accountId: string }) =>
      unwrapEden(await api.api.people({ id: personId })["sign-in-methods"]({ accountId }).delete()),
  });
}

export function grantAdminMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) =>
      unwrapEden(await api.api.admin.users({ id })["grant-admin"].post()),
  });
}

export function revokeAdminMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) =>
      unwrapEden(await api.api.admin.users({ id })["revoke-admin"].post()),
  });
}

export function banUserMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: string; body: BanUserBody }) =>
      unwrapEden(await api.api.admin.users({ id }).ban.post(body)),
  });
}

export function unbanUserMutationOptions() {
  return mutationOptions({
    mutationFn: async ({ id, body }: { id: string; body?: UnbanUserBody }) =>
      unwrapEden(await api.api.admin.users({ id }).unban.post(body ?? {})),
  });
}

export function revokeUserSessionsMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) =>
      unwrapEden(await api.api.admin.users({ id }).sessions.revoke.post()),
  });
}

export function importGroupsPreviewQueryOptions(query: ImportGroupsPreviewQuery) {
  return queryOptions({
    queryKey: adminKeys.importGroupsPreview(query),
    queryFn: async () => unwrapEden(await api.api.admin.catalog.import.preview.get({ query })),
  });
}

export function peopleImportPreviewQueryOptions(system: string) {
  return queryOptions({
    queryKey: ["peopleImport", "preview", system] as const,
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    queryFn: async () =>
      unwrapEden(await api.api.admin.people.import.preview.get({ query: { system } })),
  });
}

export function peopleImportApplyMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: PeopleImportApplyBody) =>
      unwrapEden(await api.api.admin.people.import.apply.post(body)),
  });
}

export function importGroupsApplyMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: ImportGroupsApplyBody) =>
      unwrapEden(await api.api.admin.catalog.import.apply.post(body)),
  });
}

export function importMembersPreviewQueryOptions(query: ImportMembersPreviewQuery) {
  return queryOptions({
    queryKey: adminKeys.importMembersPreview(query),
    queryFn: async () =>
      unwrapEden(await api.api.admin.catalog.import.members.preview.get({ query })),
  });
}

export function importMembersApplyMutationOptions() {
  return mutationOptions({
    mutationFn: async ({
      body,
      format,
    }: {
      body: ImportMembersApplyBody;
      format?: "json" | "csv";
    }) =>
      unwrapEden(
        await api.api.admin.catalog.import.members.apply.post(body, {
          query: format ? { format } : {},
        }),
      ),
  });
}

export function auditListQueryOptions(query?: AuditListQuery) {
  return queryOptions({
    queryKey: adminKeys.audit(query),
    queryFn: async () => unwrapEden(await api.api.audit.get({ query: query ?? {} })),
  });
}
