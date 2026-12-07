import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import { assertResponseOk } from "../http";
import { TAILSCALE_API } from "./http";

const oauthTokenUrl = new URL(`${TAILSCALE_API}/oauth/token`);
const tokenSchema = z.object({
  access_token: z.string().regex(/^[a-zA-Z0-9._~+/-]+=*$/),
  token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
  expires_in: z
    .number()
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
  scope: z.string().optional(),
});
const oauthErrorSchema = z.object({ error: z.string() });

interface TailscaleToken {
  readonly value: string;
  readonly refreshAt: number;
}

export interface TailscaleTokens {
  get(): Promise<TailscaleToken>;
  invalidate(token: TailscaleToken): void;
}

export class TailscaleScopeDeniedError extends ConnectorError {
  constructor() {
    super("permanent", "system_denied", "Tailscale OAuth client lacks the requested scopes");
  }
}

export function createTailscaleTokens(
  fetcher: (url: URL, init: RequestInit) => Promise<Response>,
  clientId: string,
  clientSecret: string | undefined,
  scopes: readonly string[],
  now: () => number,
): TailscaleTokens {
  let current: TailscaleToken | undefined;
  let pending: Promise<TailscaleToken> | undefined;

  async function exchange(): Promise<TailscaleToken> {
    if (!clientSecret) {
      throw new ConnectorSecretRejectedError("Missing Tailscale OAuth client secret");
    }
    const startedAt = now();
    const response = await fetcher(oauthTokenUrl, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: scopes.join(" "),
      }),
    });

    if (response.status === 400 || response.status === 403) {
      const body: unknown = await response.json().catch(() => undefined);
      const result = oauthErrorSchema.safeParse(body);
      if (result.data?.error === "invalid_client") {
        throw new ConnectorSecretRejectedError("Tailscale rejected the OAuth client credentials");
      }
      if (result.data?.error === "invalid_scope") throw new TailscaleScopeDeniedError();
      throw new ConnectorError("permanent", "system_denied", "Tailscale OAuth request was refused");
    }
    await assertResponseOk(response);

    const body: unknown = await response.json().catch(() => undefined);
    const parsed = tokenSchema.safeParse(body);
    if (!parsed.success) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Invalid Tailscale OAuth response",
      );
    }
    const { access_token, expires_in, scope } = parsed.data;
    if (scope !== undefined) {
      const granted = new Set(scope.split(/\s+/));
      if (!scopes.every((requested) => granted.has(requested))) {
        throw new TailscaleScopeDeniedError();
      }
    }

    const lifetime = expires_in * 1000;
    const expiresAt = startedAt + lifetime;
    if (now() >= expiresAt) {
      throw new ConnectorError("retryable", "system_unavailable", "Tailscale OAuth token expired");
    }
    return {
      value: access_token,
      refreshAt: expiresAt - Math.min(300_000, lifetime / 2),
    };
  }

  return {
    get() {
      if (current && now() < current.refreshAt) return Promise.resolve(current);
      pending ??= exchange()
        .then((token) => {
          current = token;
          return token;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    invalidate(token) {
      if (current === token) current = undefined;
    },
  };
}
