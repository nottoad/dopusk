export const SITE_PAGE_CODES = ["home_en", "home_ru", "demo"] as const;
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

export type SiteMetricKind = "page_view" | "demo_screen";

export type SiteRollupEnv = {
  DB: D1Database;
  ANALYTICS_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  SITE_ANALYTICS_DATASET?: string;
};

export type SiteRollupResult =
  | { skipped: true }
  | { skipped: false; upserted: number; dropped: number };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_DATASET = "dopusk_site";
const DATASET_NAME_RE = /^[a-zA-Z0-9_]+$/;
const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]+$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ROLLUP_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const QUERY_TIMEOUT_MS = 15_000;

const SITE_PAGE_SET: ReadonlySet<string> = new Set(SITE_PAGE_CODES);
const DEMO_SCREEN_SET: ReadonlySet<string> = new Set(DEMO_SCREEN_CODES);

function isAllowedMetricValue(metric: unknown, value: unknown): metric is SiteMetricKind {
  if (typeof value !== "string") return false;
  if (metric === "page_view") return SITE_PAGE_SET.has(value);
  if (metric === "demo_screen") return DEMO_SCREEN_SET.has(value);
  return false;
}

function parseCount(raw: unknown): number | null {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

export async function aggregateSiteAnalytics(
  env: SiteRollupEnv,
  nowMs: number,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<SiteRollupResult> {
  const token = env.ANALYTICS_API_TOKEN?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !accountId) {
    return { skipped: true };
  }

  if (!ACCOUNT_ID_RE.test(accountId)) {
    throw new Error("Invalid CLOUDFLARE_ACCOUNT_ID");
  }

  const dataset = env.SITE_ANALYTICS_DATASET ?? DEFAULT_DATASET;
  if (!DATASET_NAME_RE.test(dataset)) {
    throw new Error("Invalid SITE_ANALYTICS_DATASET");
  }

  const nowDate = new Date(nowMs);
  const todayUtcStart = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const today = new Date(todayUtcStart).toISOString().slice(0, 10);
  const windowStart = new Date(todayUtcStart - ROLLUP_WINDOW_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);

  const sql = [
    "SELECT",
    "  toDate(timestamp) AS day,",
    "  blob1 AS metric,",
    "  blob2 AS value,",
    "  SUM(_sample_interval * double1) AS total",
    `FROM ${dataset}`,
    `WHERE timestamp >= toDateTime('${windowStart} 00:00:00')`,
    `  AND timestamp < toDateTime('${today} 00:00:00')`,
    "GROUP BY day, metric, value",
    "FORMAT JSON",
  ].join("\n");

  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "text/plain; charset=utf-8",
      },
      body: sql,
      redirect: "manual",
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    throw new Error(`Cloudflare Analytics Engine query failed with status ${response.status}`);
  }

  const parsed: unknown = await response.json();
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("data" in parsed) ||
    !Array.isArray(parsed.data)
  ) {
    throw new Error("Unexpected Cloudflare Analytics Engine response");
  }

  const rows: Array<{ day: string; metric: SiteMetricKind; value: string; count: number }> = [];
  let dropped = 0;

  for (const item of parsed.data) {
    if (typeof item !== "object" || item === null) {
      dropped += 1;
      continue;
    }
    const record = item as Record<string, unknown>;
    const day = record.day;
    const metric = record.metric;
    const value = record.value;
    const count = parseCount(record.total);
    if (
      typeof day !== "string" ||
      !ISO_DAY_RE.test(day) ||
      day < windowStart ||
      day >= today ||
      !isAllowedMetricValue(metric, value) ||
      count === null
    ) {
      dropped += 1;
      continue;
    }
    rows.push({ day, metric, value: value as string, count });
  }

  if (rows.length > 0) {
    const upsert = env.DB.prepare(`
      INSERT INTO site_daily_metric (day, metric, value, count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (day, metric, value) DO UPDATE SET count = excluded.count
    `);
    await env.DB.batch(rows.map((row) => upsert.bind(row.day, row.metric, row.value, row.count)));
  }

  return { skipped: false, upserted: rows.length, dropped };
}
