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
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const STATIC_ROUTES: Readonly<Record<string, DemoScreenCode>> = {
  "/": "dashboard",
  "/access": "access",
  "/catalog": "catalog",
  "/requests": "requests",
  "/requests/new": "request_new",
  "/requests/new/review": "request_new_review",
  "/approvals": "approvals",
  "/people": "people",
  "/drift": "drift",
  "/audit": "audit",
  "/onboarding": "onboarding",
  "/login": "login",
  "/admin/catalog": "admin_catalog",
  "/admin/catalog/new": "admin_catalog_new",
  "/admin/import": "admin_import",
  "/admin/metrics": "admin_metrics",
  "/admin/settings": "admin_settings",
  "/admin/setup": "admin_setup",
  "/admin/systems": "admin_systems",
  "/admin/users": "admin_users",
};

const DYNAMIC_ROUTES: ReadonlyArray<readonly [RegExp, DemoScreenCode]> = [
  [/^\/catalog\/[^/]+$/, "catalog_detail"],
  [/^\/requests\/[^/]+$/, "request_detail"],
  [/^\/people\/[^/]+$/, "person_detail"],
  [/^\/systems\/[^/]+$/, "system_detail"],
  [/^\/admin\/catalog\/[^/]+$/, "admin_catalog_detail"],
];

let lastReportedScreen: DemoScreenCode | null = null;

export function isDemoMode(): boolean {
  return import.meta.env.MODE === "demo";
}

function normalizePathname(raw: string): string | null {
  const withoutQuery = raw.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (!withoutQuery.startsWith("/")) return null;

  let path = withoutQuery;
  if (path === "/demo") {
    path = "/";
  } else if (path.startsWith("/demo/")) {
    path = path.slice("/demo".length);
  }

  if (path.length > 1) {
    path = path.replace(/\/+$/, "");
    if (path === "") path = "/";
  }
  return path;
}

export function mapDemoPathToScreenCode(pathname: string): DemoScreenCode | null {
  const normalized = normalizePathname(pathname);
  if (normalized === null) return null;
  if (normalized === "/__kit" || normalized.startsWith("/__kit/")) return null;

  if (Object.hasOwn(STATIC_ROUTES, normalized)) {
    return STATIC_ROUTES[normalized] ?? null;
  }

  for (const [pattern, code] of DYNAMIC_ROUTES) {
    if (pattern.test(normalized)) {
      return code;
    }
  }

  return null;
}

export function resetDemoStatsState(): void {
  lastReportedScreen = null;
}

export function reportDemoScreen(
  pathname: string,
  options?: { fetchImpl?: FetchLike; demoMode?: boolean },
): boolean {
  const demoMode = options?.demoMode ?? isDemoMode();
  if (!demoMode) return false;

  const screen = mapDemoPathToScreenCode(pathname);
  if (screen === null || screen === lastReportedScreen) return false;

  lastReportedScreen = screen;
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return false;

  void fetchFn("/_stats", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ screen }),
    keepalive: true,
    credentials: "omit",
  }).catch(() => {});

  return true;
}
