import {
  ConnectorError,
  type ConnectorErrorReason,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";

const API_VERSION = "2026-03-10";
const errorSchema = z.object({ message: z.string() });

export interface GitHubRequest {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly body?: Record<string, unknown>;
  readonly notFound?: ConnectorErrorReason;
}

export interface GitHubConnectorOptions {
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

function headerSeconds(header: string | null): number | undefined {
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const seconds = Number(header);
  return Number.isSafeInteger(seconds * 1000) ? seconds : undefined;
}

export class GitHubHttp {
  private readonly base: URL;
  private readonly fetcher: NonNullable<GitHubConnectorOptions["fetch"]>;
  private readonly timeoutMs: number;
  readonly now: () => number;

  constructor(baseUrl: string, options: GitHubConnectorOptions) {
    let end = baseUrl.length;
    while (baseUrl[end - 1] === "/") end -= 1;
    this.base = new URL(`${baseUrl.slice(0, end)}/`);
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  url(path: string): URL {
    return new URL(path, this.base);
  }

  graphqlUrl(): URL {
    return this.url(this.base.pathname.endsWith("/api/v3/") ? "../graphql" : "graphql");
  }

  async request<T>(
    url: URL,
    token: string,
    schema: z.ZodType<T>,
    options: GitHubRequest = {},
  ): Promise<{ data: T; link: string | null }> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: options.method ?? "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": API_VERSION,
          ...(options.body ? { "content-type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "GitHub request failed");
    }

    if (!response.ok) await this.throwResponseError(response, options.notFound);

    let body: unknown;
    try {
      body = response.status === 204 ? undefined : await response.json();
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "Invalid GitHub response");
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ConnectorError("retryable", "system_unavailable", "Invalid GitHub response");
    }
    return { data: parsed.data, link: response.headers.get("link") };
  }

  private async throwResponseError(
    response: Response,
    notFound: ConnectorErrorReason = "system_denied",
  ): Promise<never> {
    const { status, headers } = response;
    if (status === 401) {
      throw new ConnectorSecretRejectedError("GitHub rejected the credentials");
    }

    if (status === 403 || status === 429) {
      const exhausted = headers.get("x-ratelimit-remaining") === "0";
      const retryAfter = headerSeconds(headers.get("retry-after"));
      if (
        status === 429 ||
        exhausted ||
        retryAfter !== undefined ||
        (await secondaryLimit(response))
      ) {
        const now = this.now();
        const resetAt = exhausted ? headerSeconds(headers.get("x-ratelimit-reset")) : undefined;
        const resetDelay = resetAt === undefined ? 0 : resetAt * 1000 - now;
        const retryAfterMs = Math.max((retryAfter ?? 0) * 1000, resetDelay, 0) || 60_000;
        throw new ConnectorError("retryable", "system_unavailable", "GitHub rate limit reached", {
          retryAfterMs,
        });
      }
    }

    if (status >= 500) {
      throw new ConnectorError("retryable", "system_unavailable", `GitHub returned HTTP ${status}`);
    }
    throw new ConnectorError(
      "permanent",
      status === 404 ? notFound : "system_denied",
      `GitHub returned HTTP ${status}`,
    );
  }
}

async function secondaryLimit(response: Response): Promise<boolean> {
  const body: unknown = await response.json().catch(() => undefined);
  const error = errorSchema.safeParse(body);
  return error.success && error.data.message.toLowerCase().includes("secondary rate limit");
}
