export interface AssetsBinding {
  fetch(request: Request | URL | string, init?: RequestInit): Promise<Response>;
}

export interface AnalyticsEngineDataPoint {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

export interface AnalyticsEngineDataset {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

export interface SiteEnv {
  ASSETS: AssetsBinding;
  SITE_ANALYTICS?: AnalyticsEngineDataset;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export const SITE_PAGE_CODES = ["home_en", "home_ru", "home_zh", "demo"] as const;
export type SitePageCode = (typeof SITE_PAGE_CODES)[number];

export const DEMO_SCREEN_CODES = [
  "dashboard",
  "access",
  "catalog",
  "catalog_detail",
  "requests",
  "request_new",
  "request_new_review",
  "request_detail",
  "approvals",
  "people",
  "person_detail",
  "drift",
  "audit",
  "system_detail",
  "onboarding",
  "login",
  "admin_catalog",
  "admin_catalog_new",
  "admin_catalog_detail",
  "admin_import",
  "admin_metrics",
  "admin_settings",
  "admin_setup",
  "admin_systems",
  "admin_users",
] as const;
export type DemoScreenCode = (typeof DEMO_SCREEN_CODES)[number];

const PAGE_BY_PATHNAME: Readonly<Record<string, SitePageCode>> = {
  "/": "home_en",
  "/ru/": "home_ru",
  "/zh/": "home_zh",
  "/demo/": "demo",
};

const DEMO_SCREEN_SET: ReadonlySet<string> = new Set(DEMO_SCREEN_CODES);
const MAX_STATS_BODY_BYTES = 128;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function isDemoScreenCode(value: unknown): value is DemoScreenCode {
  return typeof value === "string" && DEMO_SCREEN_SET.has(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readStatsScreen(request: Request): Promise<DemoScreenCode | Response> {
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400, headers: NO_STORE_HEADERS });

  const bytes = new Uint8Array(MAX_STATS_BODY_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > MAX_STATS_BODY_BYTES) {
        await reader.cancel();
        return new Response(null, { status: 413, headers: NO_STORE_HEADERS });
      }
      bytes.set(value, length);
      length += value.byteLength;
    }

    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    if (!isPlainRecord(parsed)) {
      return new Response(null, { status: 400, headers: NO_STORE_HEADERS });
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || !isDemoScreenCode(parsed.screen)) {
      return new Response(null, { status: 400, headers: NO_STORE_HEADERS });
    }
    return parsed.screen;
  } catch {
    return new Response(null, { status: 400, headers: NO_STORE_HEADERS });
  } finally {
    reader.releaseLock();
  }
}

async function handleStatsPost(request: Request, env: SiteEnv): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", ...NO_STORE_HEADERS },
    });
  }

  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return new Response(null, { status: 415, headers: NO_STORE_HEADERS });
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return new Response(null, { status: 400, headers: NO_STORE_HEADERS });
    }
    if (Number(trimmed) > MAX_STATS_BODY_BYTES) {
      return new Response(null, { status: 413, headers: NO_STORE_HEADERS });
    }
  }

  const screen = await readStatsScreen(request);
  if (screen instanceof Response) return screen;

  env.SITE_ANALYTICS?.writeDataPoint({
    blobs: ["demo_screen", screen],
    doubles: [1],
    indexes: ["demo_screen"],
  });

  return new Response(null, { status: 204, headers: NO_STORE_HEADERS });
}

export default {
  async fetch(request: Request, env: SiteEnv, _ctx?: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/_stats") {
      return handleStatsPost(request, env);
    }

    const response = await env.ASSETS.fetch(request);
    if (request.method === "GET") {
      const pageCode = Object.hasOwn(PAGE_BY_PATHNAME, pathname)
        ? PAGE_BY_PATHNAME[pathname]
        : undefined;
      const responseType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (pageCode && response.status === 200 && responseType.includes("text/html")) {
        env.SITE_ANALYTICS?.writeDataPoint({
          blobs: ["page_view", pageCode],
          doubles: [1],
          indexes: ["page_view"],
        });
      }
    }

    return response;
  },
};
