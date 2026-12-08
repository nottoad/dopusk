import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");

function extractConstTuple(relPath: string, name: string): string[] {
  const source = readFileSync(join(REPO_ROOT, relPath), "utf8");
  const match = source.match(
    new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as\\s+const`),
  );
  if (!match?.[1]) {
    throw new Error(`Could not find exported const tuple ${name} in ${relPath}`);
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

describe("site & demo stats allowlist consistency", () => {
  it("keeps SITE_PAGE_CODES identical across apps/site and apps/telemetry", () => {
    const sitePages = extractConstTuple("apps/site/src/worker.ts", "SITE_PAGE_CODES");
    const telemetryPages = extractConstTuple(
      "apps/telemetry/src/site-rollup.ts",
      "SITE_PAGE_CODES",
    );
    expect(sitePages.length).toBeGreaterThan(0);
    expect(telemetryPages).toEqual(sitePages);
  });

  it("keeps DEMO_SCREEN_CODES identical across apps/site, apps/web, and apps/telemetry", () => {
    const siteScreens = extractConstTuple("apps/site/src/worker.ts", "DEMO_SCREEN_CODES");
    const webScreens = extractConstTuple(
      "apps/web/src/features/demo/demoStats.ts",
      "DEMO_SCREEN_CODES",
    );
    const telemetryScreens = extractConstTuple(
      "apps/telemetry/src/site-rollup.ts",
      "DEMO_SCREEN_CODES",
    );
    expect(siteScreens.length).toBeGreaterThan(0);
    expect(webScreens).toEqual(siteScreens);
    expect(telemetryScreens).toEqual(siteScreens);
  });
});
