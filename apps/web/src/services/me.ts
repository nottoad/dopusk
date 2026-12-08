import type { UpdateMeBody } from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { parseApiError, unwrapEden } from "../lib/errors";

const SIGN_IN_ERROR_CALLBACK_URL = "/login";

export const meKeys = {
  all: ["me"] as const,
  sessions: ["me", "sessions"] as const,
};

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
    mutationFn: async ({ token }: { token: string }): Promise<{ ok: true }> => {
      const response = await fetch("/api/auth/login-link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ token }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        throw parseApiError(payload, response.status);
      }
      return { ok: true };
    },
  });
}
