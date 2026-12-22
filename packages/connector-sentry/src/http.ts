import {
  ConnectorError,
  type ConnectorErrorReason,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";
import type { SentryConnection } from "./schema";

export interface SentryConnectorOptions {
  readonly fetch?: (url: URL, init: RequestInit & { tls?: { ca: string } }) => Promise<Response>;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

export interface SentryRequest {
  readonly method?: "POST" | "PUT" | "DELETE";
  readonly body?: Record<string, unknown>;
  readonly notFound?: ConnectorErrorReason;
  readonly allowStatuses?: readonly number[];
  readonly signal?: AbortSignal;
}

// No list of an organization of the managed size is longer; a remote cursor must not loop the worker.
const MAX_LIST_PAGES = 1_000;

function invalidResponse(): ConnectorError {
  return new ConnectorError("retryable", "system_unavailable", "Invalid Sentry response");
}

function invalidPagination(): ConnectorError {
  return new ConnectorError("retryable", "system_unavailable", "Invalid Sentry pagination");
}

function headerSeconds(header: string | null): number | undefined {
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const seconds = Number(header);
  return Number.isSafeInteger(seconds * 1000) ? seconds : undefined;
}

function linkParam(params: string, name: string): string | undefined {
  for (const param of params.split(";")) {
    const [key, ...value] = param.trim().split("=");
    if (key?.trim() === name) return value.join("=").trim().replace(/^"|"$/g, "");
  }
  return undefined;
}

// Splits a Link header on the commas outside <...> and quotes.
function linkSegments(link: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quoted = false;
  let angles = 0;
  for (let index = 0; index < link.length; index += 1) {
    const char = link[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angles += 1;
    else if (!quoted && char === ">") angles -= 1;
    else if (!quoted && angles === 0 && char === ",") {
      segments.push(link.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(link.slice(start));
  return segments;
}

// Sentry keeps a `next` link on the last page and marks it results="false". Only the cursor value
// comes from the link: the request keeps the URL built here.
export function nextCursor(link: string | null, url: URL): string | undefined {
  for (const segment of linkSegments(link ?? "")) {
    const [, target, params] = /^\s*<([^>]*)>(.*)$/s.exec(segment) ?? [];
    if (!target || linkParam(params ?? "", "rel") !== "next") continue;
    if (linkParam(params ?? "", "results") !== "true") return undefined;
    const cursor = linkParam(params ?? "", "cursor");
    const linked = URL.parse(target, url);
    if (!cursor || !linked || linked.origin !== url.origin || linked.pathname !== url.pathname) {
      throw invalidPagination();
    }
    return cursor;
  }
  return undefined;
}

export class SentryHttp {
  private readonly base: URL;
  private readonly ca: string | undefined;
  private readonly token: string | undefined;
  private readonly fetcher: NonNullable<SentryConnectorOptions["fetch"]>;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    connection: SentryConnection,
    token: string | undefined,
    options: SentryConnectorOptions = {},
  ) {
    this.base = new URL(`${connection.baseUrl}/api/0/`);
    this.ca = connection.caCert;
    this.token = token;
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  url(path: string): URL {
    return new URL(path, this.base);
  }

  // Resolves for `ok` and the allowed statuses; the caller reads or cancels the body.
  async raw(url: URL, options: SentryRequest = {}): Promise<Response> {
    if (!this.token) throw new ConnectorSecretRejectedError("Sentry auth token is missing");
    if (options.signal?.aborted) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Sentry request was cancelled before it was sent",
      );
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: options.method ?? "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.token}`,
          ...(options.body ? { "content-type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        redirect: "manual",
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
        ...(this.ca ? { tls: { ca: this.ca } } : {}),
      });
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "Sentry request failed");
    }
    if (response.ok || options.allowStatuses?.includes(response.status)) return response;
    return this.throwResponseError(response, options.notFound);
  }

  async read<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    const body: unknown = await response.json().catch(() => undefined);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw invalidResponse();
    return parsed.data;
  }

  async request<T>(
    url: URL,
    schema: z.ZodType<T>,
    options: SentryRequest = {},
  ): Promise<{ data: T; link: string | null }> {
    const response = await this.raw(url, options);
    return { data: await this.read(response, schema), link: response.headers.get("link") };
  }

  // A failure on any page fails the whole list: a truncated list is never a snapshot.
  async pages<T>(
    path: string,
    item: z.ZodType<T>,
    options: Pick<SentryRequest, "notFound" | "signal"> = {},
  ): Promise<T[]> {
    const url = this.url(path);
    url.searchParams.set("per_page", "100");
    const schema = z.union([z.array(item), z.object({ data: z.array(item) })]);
    const result: T[] = [];
    const usedCursors = new Set<string>();
    for (let page = 1; ; page += 1) {
      if (page > MAX_LIST_PAGES) throw invalidPagination();
      const { data, link } = await this.request(url, schema, options);
      result.push(...(Array.isArray(data) ? data : data.data));
      const next = nextCursor(link, url);
      if (next === undefined) return result;
      if (usedCursors.has(next)) throw invalidPagination();
      usedCursors.add(next);
      url.searchParams.set("cursor", next);
    }
  }

  // The explanation of a 4xx rejection, such as a role the token may not set.
  private async detail(response: Response): Promise<string> {
    const body: unknown = await response.json().catch(() => undefined);
    const text =
      body !== null && typeof body === "object" && "detail" in body ? body.detail : undefined;
    const collapsed = typeof text === "string" ? text.replaceAll(/\s+/g, " ").trim() : "";
    return collapsed ? ` (${collapsed.slice(0, 200)})` : "";
  }

  // Sentry names a delay on 429, and on 403 once a quota is exhausted.
  private retryAfterMs(status: number, headers: Headers): number | undefined {
    const retryAfter = headerSeconds(headers.get("retry-after"));
    const exhausted = [
      "x-sentry-rate-limit-remaining",
      "x-sentry-rate-limit-concurrentremaining",
    ].some((name) => headers.get(name) === "0");
    if (status !== 429 && !(status === 403 && (exhausted || retryAfter !== undefined))) {
      return undefined;
    }
    const reset = headerSeconds(headers.get("x-sentry-rate-limit-reset"));
    return (
      Math.max((retryAfter ?? 0) * 1000, reset === undefined ? 0 : reset * 1000 - this.now(), 0) ||
      60_000
    );
  }

  private async throwResponseError(
    response: Response,
    notFound: ConnectorErrorReason = "system_denied",
  ): Promise<never> {
    const { status, headers } = response;
    const detail =
      status >= 400 && status < 500 && status !== 401 ? await this.detail(response) : "";
    await response.body?.cancel().catch(() => undefined);
    if (status === 401) throw new ConnectorSecretRejectedError("Sentry rejected the auth token");
    if (status >= 300 && status < 400) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Sentry redirected HTTP ${status}: set baseUrl to the host that serves the organization`,
      );
    }
    const retryAfterMs = this.retryAfterMs(status, headers);
    if (retryAfterMs !== undefined) {
      throw new ConnectorError("retryable", "system_unavailable", "Sentry rate limit reached", {
        retryAfterMs,
      });
    }
    if (status === 429 || status >= 500) {
      throw new ConnectorError("retryable", "system_unavailable", `Sentry returned HTTP ${status}`);
    }
    throw new ConnectorError(
      "permanent",
      status === 404 ? notFound : "system_denied",
      `Sentry returned HTTP ${status}${detail}`,
    );
  }
}
