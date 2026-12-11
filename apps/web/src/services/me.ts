import {
  type CreateAgentCredentialBody,
  connectSignInMethodResponseSchema,
  type RedeemLoginLinkBody,
  type RedeemLoginLinkResponse,
  type SignInMethodsResponse,
  signInMethodUnlinkResponseSchema,
  type UpdateMeBody,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import type { z } from "zod";
import { api } from "../lib/api";
import { parseApiError, unwrapEden } from "../lib/errors";

const SIGN_IN_ERROR_CALLBACK_URL = "/login";

export const meKeys = {
  all: ["me"] as const,
  sessions: ["me", "sessions"] as const,
  signInMethods: ["me", "signInMethods"] as const,
  agentCredentials: ["me", "agentCredentials"] as const,
};

export function myAgentCredentialsQueryOptions() {
  return queryOptions({
    queryKey: meKeys.agentCredentials,
    queryFn: async () => unwrapEden(await api.api.me["agent-credentials"].get()),
  });
}

export function createAgentCredentialMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: CreateAgentCredentialBody) =>
      unwrapEden(await api.api.me["agent-credentials"].post(body)),
  });
}

export function revokeMyAgentCredentialMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) =>
      unwrapEden(await api.api.me["agent-credentials"]({ id }).delete()),
  });
}

export function mySessionsQueryOptions() {
  return queryOptions({
    queryKey: meKeys.sessions,
    queryFn: async () => unwrapEden(await api.api.me.sessions.get()),
  });
}

export function revokeMySessionMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) => unwrapEden(await api.api.me.sessions({ id }).revoke.post()),
  });
}

export function mySignInMethodsQueryOptions(enabled = true) {
  return queryOptions({
    queryKey: meKeys.signInMethods,
    queryFn: async (): Promise<SignInMethodsResponse> =>
      unwrapEden(await api.api.me["sign-in-methods"].get()),
    enabled,
  });
}

// Eden types one parameter name per path segment. The two routes below share
// `/api/me/sign-in-methods/` with different names (`:providerId/connect` and `:id`), so they are
// called directly and their answers are checked against the contract schemas.
async function callSignInMethodRoute<T>(
  schema: z.ZodType<T>,
  path: string,
  method: "POST" | "DELETE",
): Promise<T> {
  const response = await fetch(`/api/me/sign-in-methods${path}`, {
    method,
    credentials: "include",
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw parseApiError(payload, response.status);
  }
  return schema.parse(payload);
}

export function unlinkSignInMethodMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: string) =>
      callSignInMethodRoute(
        signInMethodUnlinkResponseSchema,
        `/${encodeURIComponent(id)}`,
        "DELETE",
      ),
  });
}

// Resolves to the authorization URL of the provider; the browser goes there to confirm the account.
export function connectSignInMethodMutationOptions() {
  return mutationOptions({
    mutationFn: async (providerId: string): Promise<string> =>
      (
        await callSignInMethodRoute(
          connectSignInMethodResponseSchema,
          `/${encodeURIComponent(providerId)}/connect`,
          "POST",
        )
      ).url,
  });
}

export function revokeOtherSessionsMutationOptions() {
  return mutationOptions({
    mutationFn: async () => unwrapEden(await api.api.me.sessions["revoke-others"].post()),
  });
}

export function meQueryOptions() {
  return queryOptions({
    queryKey: meKeys.all,
    queryFn: async () => unwrapEden(await api.api.me.get()),
  });
}

export function updateLocaleMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: UpdateMeBody) => unwrapEden(await api.api.me.patch(body)),
  });
}

export interface SignInWithSsoResult {
  redirectUrl?: string;
}

export function authProvidersQueryOptions() {
  return queryOptions({
    queryKey: ["auth", "providers"],
    queryFn: async () => unwrapEden(await api.api.auth.providers.get()),
  });
}

export function signInWithSsoMutationOptions() {
  return mutationOptions({
    mutationFn: async ({
      callbackURL,
      providerId,
    }: {
      callbackURL: string;
      providerId: string;
    }): Promise<SignInWithSsoResult> => {
      const response = await fetch("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          provider: providerId,
          callbackURL,
          errorCallbackURL: SIGN_IN_ERROR_CALLBACK_URL,
        }),
      });

      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        throw parseApiError(payload, response.status);
      }

      if (
        typeof payload === "object" &&
        payload !== null &&
        "url" in payload &&
        typeof payload.url === "string" &&
        payload.url.length > 0
      ) {
        return { redirectUrl: payload.url };
      }

      return {};
    },
  });
}

export function signOutMutationOptions() {
  return mutationOptions({
    mutationFn: async (): Promise<void> => {
      const response = await fetch("/api/auth/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({}),
      });
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null);
        throw parseApiError(payload, response.status);
      }
    },
  });
}

export function redeemLoginLinkMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: RedeemLoginLinkBody): Promise<RedeemLoginLinkResponse> =>
      unwrapEden(await api.api.auth["login-link"].post(body)),
  });
}
