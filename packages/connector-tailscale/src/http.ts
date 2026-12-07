import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import type { z } from "zod";

export interface PolicyClientOptions {
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
}

export function createPolicyFetch(options: PolicyClientOptions) {
  const fetcher = options.fetch ?? globalThis.fetch;
  return async (url: URL, init: RequestInit, bearer?: string): Promise<Response> => {
    try {
      const headers = new Headers(init.headers);
      if (bearer !== undefined) headers.set("authorization", `Bearer ${bearer}`);
      return await fetcher(url, {
        ...init,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "Policy request failed");
    }
  };
}

export function createPolicyRequest(
  credential: () => string | Promise<string>,
  options: PolicyClientOptions,
) {
  const fetcher = createPolicyFetch(options);
  return async (url: URL, init: RequestInit): Promise<Response> =>
    fetcher(url, init, await credential());
}

export async function assertResponseOk(response: Response): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel();
  const status = response.status;
  if (status === 401) throw new ConnectorSecretRejectedError("Policy API rejected the credentials");
  const message = `Policy API returned HTTP ${status}`;
  if (status === 429 || status >= 500) {
    const header = response.headers.get("retry-after");
    const retryAfterMs = header && /^\d+$/.test(header) ? Number(header) * 1000 : undefined;
    throw new ConnectorError("retryable", "system_unavailable", message, {
      retryAfterMs: Number.isSafeInteger(retryAfterMs) ? retryAfterMs : undefined,
    });
  }
  throw new ConnectorError("permanent", "system_denied", message);
}

export async function readPolicyJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  await assertResponseOk(response);
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ConnectorError("retryable", "system_unavailable", "Invalid policy API response");
  }
  return parsed.data;
}
