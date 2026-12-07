import { ConnectorError } from "@dopusk/connector-kit";
import { z } from "zod";

type GoogleFetch = (url: URL, init: RequestInit) => Promise<Response>;

const directoryErrorSchema = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string() })).optional() }),
});
const quotaReasons = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "backendError",
]);

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const milliseconds = Number(value) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export class GoogleHttp {
  private readonly fetch: GoogleFetch;
  private readonly timeoutMs: number;
  readonly now: () => number;

  constructor(fetch: GoogleFetch, timeoutMs: number, now: () => number) {
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  async request(url: URL, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ConnectorError("retryable", "system_unavailable", "Google request failed");
    }
  }

  throwResponseError(response: Response, body: unknown): never {
    const status = response.status;
    const message = `Google returned HTTP ${status}`;
    const parsedError = directoryErrorSchema.safeParse(body);
    const quotaError =
      parsedError.success &&
      parsedError.data.error.errors?.some(({ reason }) => quotaReasons.has(reason));
    if (status === 429 || status >= 500 || (status === 403 && quotaError)) {
      throw new ConnectorError("retryable", "system_unavailable", message, {
        retryAfterMs: retryAfterMs(response.headers.get("retry-after"), this.now()),
      });
    }
    throw new ConnectorError("permanent", "system_denied", message);
  }
}

export async function readJson(response: Response): Promise<unknown> {
  return await response.json().catch(() => undefined);
}

export function parseGoogleResponse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ConnectorError("retryable", "system_unavailable", "Invalid Google response");
  }
  return result.data;
}
