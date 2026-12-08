import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEMO_SCREEN_CODES,
  type DemoScreenCode,
  type FetchLike,
  mapDemoPathToScreenCode,
  reportDemoScreen,
  resetDemoStatsState,
} from "../src/features/demo/demoStats";

const ROUTE_CASES: ReadonlyArray<readonly [string, DemoScreenCode]> = [
  ["/", "dashboard"],
  ["/demo", "dashboard"],
  ["/demo/", "dashboard"],
  ["/access", "access"],
  ["/access/", "access"],
  ["/demo/access?tab=expiring", "access"],
  ["/catalog", "catalog"],
  ["/catalog/", "catalog"],
  ["/catalog/42", "catalog_detail"],
  ["/demo/catalog/42?panel=cart#details", "catalog_detail"],
  ["/requests", "requests"],
  ["/requests/", "requests"],
  ["/requests/new", "request_new"],
  ["/requests/new/", "request_new"],
  ["/requests/new/review", "request_new_review"],
  ["/requests/108", "request_detail"],
  ["/approvals", "approvals"],
  ["/people", "people"],
  ["/people/", "people"],
  ["/people/7", "person_detail"],
  ["/drift", "drift"],
  ["/audit", "audit"],
  ["/systems/prod-keycloak", "system_detail"],
  ["/onboarding", "onboarding"],
  ["/login", "login"],
  ["/admin/catalog", "admin_catalog"],
  ["/admin/catalog/", "admin_catalog"],
  ["/admin/catalog/new", "admin_catalog_new"],
  ["/admin/catalog/15", "admin_catalog_detail"],
  ["/admin/import", "admin_import"],
  ["/admin/metrics", "admin_metrics"],
  ["/admin/settings", "admin_settings"],
  ["/admin/setup", "admin_setup"],
  ["/admin/systems", "admin_systems"],
  ["/admin/users", "admin_users"],
];

afterEach(() => {
  resetDemoStatsState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("mapDemoPathToScreenCode", () => {
  it("maps every real demo route to its canonical screen code", () => {
    const covered = new Set<DemoScreenCode>();
    for (const [path, expected] of ROUTE_CASES) {
      const code = mapDemoPathToScreenCode(path);
      expect(code).toBe(expected);
      if (code) covered.add(code);
    }
    expect([...covered].sort()).toEqual([...DEMO_SCREEN_CODES].sort());
  });

  it("never leaks dynamic IDs, slugs, queries, or hashes into the screen code", () => {
    const dynamicSamples = [
      "/catalog/secret-entitlement-99?email=alice@example.com#frag",
      "/requests/req-secret-123?q=payroll",
      "/people/person-secret-456",
      "/systems/internal-prod-cluster",
      "/admin/catalog/999?draft=secret",
    ];
    for (const sample of dynamicSamples) {
      const code = mapDemoPathToScreenCode(sample);
      expect(code).not.toBeNull();
      expect(DEMO_SCREEN_CODES).toContain(code);
      expect(code).not.toContain("secret");
      expect(code).not.toContain("payroll");
      expect(code).not.toContain("internal");
      expect(code).not.toContain("999");
    }
  });

  it("returns null for /__kit and unknown paths", () => {
    const ignored = [
      "",
      "relative/path",
      "/__kit",
      "/__kit/",
      "/__kit/tokens",
      "/demo/__kit",
      "/unknown",
      "/demo/unknown",
      "/catalog/42/extra",
      "/requests/new/other",
      "/admin/unknown",
      "/systems",
    ];
    for (const path of ignored) {
      expect(mapDemoPathToScreenCode(path)).toBeNull();
    }
  });
});

describe("reportDemoScreen", () => {
  it("does nothing outside demo mode", () => {
    const fetchSpy = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
    expect(reportDemoScreen("/catalog", { fetchImpl: fetchSpy })).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts typed screen codes in demo mode and deduplicates consecutive identical screens", () => {
    vi.stubEnv("MODE", "demo");
    const fetchSpy = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));

    expect(reportDemoScreen("/catalog/10?q=vpn", { fetchImpl: fetchSpy })).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenLastCalledWith("/_stats", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ screen: "catalog_detail" }),
      keepalive: true,
      credentials: "omit",
    });

    // Consecutive identical screen code (even with a different entity ID) is deduplicated.
    expect(reportDemoScreen("/catalog/25", { fetchImpl: fetchSpy })).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Unknown or /__kit paths are ignored without resetting the previous screen.
    expect(reportDemoScreen("/__kit", { fetchImpl: fetchSpy })).toBe(false);
    expect(reportDemoScreen("/unknown", { fetchImpl: fetchSpy })).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Navigating to another screen reports it, and returning reports the original again.
    expect(reportDemoScreen("/approvals", { fetchImpl: fetchSpy })).toBe(true);
    expect(reportDemoScreen("/catalog/25", { fetchImpl: fetchSpy })).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("ignores network errors without rejecting", async () => {
    const fetchSpy = vi.fn<FetchLike>(async () => {
      throw new Error("network down");
    });

    expect(reportDemoScreen("/audit", { fetchImpl: fetchSpy, demoMode: true })).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
  });
});
