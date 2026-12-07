import { createServer } from "node:net";
import {
  createAdminCatalogItem,
  createAdminUser,
  createApprovalQueueItem,
  createCatalogDetail,
  createCatalogItem,
  createDriftItem,
  createEffectiveSettings,
  createErrorEnvelope,
  createGitLabSystemRef,
  createGrantsMineResponse,
  createMeResponse,
  createMyGrant,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonGrant,
  createPersonSummary,
  createReconcileSummaryResponse,
  createRequestDetail,
  createRequestItemDetail,
  createRequestListItem,
  createSecondPersonSummary,
  createSetupState,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { type Browser, chromium, expect, type Locator } from "@playwright/test";

interface Screen {
  path: string;
  api: string;
  object?: boolean;
  canFilter?: boolean;
  canPaginate?: boolean;
  canHide?: boolean;
  canRestrict?: boolean;
  largeSegments?: number;
}

const screens: readonly Screen[] = [
  {
    path: "/requests",
    api: "/api/requests",
    canFilter: true,
    canPaginate: true,
    canRestrict: true,
    largeSegments: 3,
  },
  { path: "/requests/214", api: "/api/requests/214", object: true, largeSegments: 6 },
  { path: "/approvals", api: "/api/approvals" },
  { path: "/", api: "/api/grants/mine", canPaginate: true, largeSegments: 2 },
  { path: "/catalog", api: "/api/catalog", canFilter: true },
  { path: "/people", api: "/api/people", canFilter: true, canPaginate: true, largeSegments: 2 },
  { path: "/people/1", api: "/api/people/1", object: true, canHide: true, largeSegments: 2 },
  { path: "/drift", api: "/api/reconcile/summary", largeSegments: 2 },
  {
    path: "/admin/catalog",
    api: "/api/admin/catalog",
    canFilter: true,
    canPaginate: true,
    largeSegments: 3,
  },
  {
    path: "/admin/users",
    api: "/api/admin/users",
    canFilter: true,
    canPaginate: true,
    largeSegments: 2,
  },
  { path: "/catalog/10", api: "/api/catalog/10", object: true, canHide: true },
];

const locales = ["en", "ru"] as const;
const screenWidths = [320, 390, 1100, 1440];
const scenarios = [
  "small",
  "large",
  "empty",
  "error",
  "filtered",
  "paginated",
  "hidden",
  "restricted",
] as const;
type Scenario = (typeof scenarios)[number];
const person = createPersonSummary({
  login: "sam",
  fullName: "Sam Lee",
  title: undefined,
  team: undefined,
});
const recipient = createSecondPersonSummary();

function screenResponses(scenario: Scenario) {
  const count = scenario === "empty" ? 0 : scenario === "small" || scenario === "hidden" ? 1 : 49;
  const list = <T>(factory: (id: number) => T, length = count) => ({
    items: Array.from({ length }, (_, index) => factory(index + 1)),
    nextCursor: scenario === "paginated" ? "more" : null,
  });
  const requestStatuses = ["pending", "failed", "completed"] as const;
  const itemStatuses = [
    "provisioned",
    "pending",
    "approved",
    "failed",
    "rejected",
    "cancelled",
  ] as const;
  const adminStates = ["applied", "pending", "failed"] as const;
  const system = createSystemSummaryRef({ name: "Grafana" });
  const reconcile = createReconcileSummaryResponse();
  return new Map<string, unknown>([
    [
      "/api/requests",
      list((id) =>
        createRequestListItem({
          id,
          author: person,
          beneficiary: person,
          status: requestStatuses[(id - 1) % requestStatuses.length],
        }),
      ),
    ],
    [
      "/api/requests/214",
      createRequestDetail({
        author: person,
        beneficiary: scenario === "large" ? recipient : person,
        canCancel: false,
        items: list(
          (id) =>
            createRequestItemDetail({ id, status: itemStatuses[(id - 1) % itemStatuses.length] }),
          scenario === "empty" ? 0 : scenario === "small" ? 1 : 6,
        ).items,
      }),
    ],
    [
      "/api/approvals",
      list((id) =>
        createApprovalQueueItem({
          itemId: id,
          requestId: id,
          author: createPersonSummary({ id: 2 }),
          beneficiary: createPersonSummary({ id: 2 }),
        }),
      ),
    ],
    [
      "/api/grants/mine",
      createGrantsMineResponse(
        list((id) => createMyGrant({ id, ...(id % 2 === 0 ? { expiresAt: undefined } : {}) })),
      ),
    ],
    ["/api/catalog", list((id) => createCatalogItem({ id, system }))],
    [
      "/api/people",
      list((id) => createPersonDirectoryItem({ id, kind: id % 2 === 0 ? "guest" : "employee" })),
    ],
    [
      "/api/people/1",
      createPersonCard({
        person: { ...createPersonCard().person, ...person },
        accessVisible: scenario !== "hidden",
        grants:
          scenario === "hidden"
            ? []
            : list((id) =>
                createPersonGrant({ id, ...(id % 2 === 0 ? { expiresAt: undefined } : {}) }),
              ).items,
      }),
    ],
    [
      "/api/reconcile/summary",
      {
        ...reconcile,
        systems: reconcile.systems.map((entry) => ({ ...entry, openDriftCount: count })),
      },
    ],
    ["/api/drift", list((id) => createDriftItem({ id, kind: id % 2 === 0 ? "missing" : "extra" }))],
    [
      "/api/admin/catalog",
      list((id) =>
        createAdminCatalogItem({
          id,
          system,
          applyState: adminStates[(id - 1) % adminStates.length],
        }),
      ),
    ],
    [
      "/api/admin/users",
      list((id) => createAdminUser({ id: `user-${id}`, role: id % 2 === 0 ? "user" : "admin" })),
    ],
    [
      "/api/catalog/10",
      createCatalogDetail({
        system,
        name: "Editor",
        description: "Edit dashboards.",
        holdersVisible: scenario !== "hidden",
        holdersCount: count,
      }),
    ],
    [
      "/api/settings/effective",
      createEffectiveSettings({
        requestVisibility: scenario === "restricted" ? "participants" : "all",
      }),
    ],
    ["/api/admin/setup", createSetupState({ completedAt: "2026-11-27T12:00:00Z", openSteps: 0 })],
    ["/api/systems", { items: [system, createGitLabSystemRef()] }],
  ]);
}

async function measureHeader(header: Locator) {
  return header.evaluateAll(([element]) => {
    if (!element) return undefined;
    const summary = element.querySelector(".summary");
    const box = summary?.getBoundingClientRect();
    return {
      height: element.getBoundingClientRect().height,
      summaryWidth: box?.width,
      summaryHeight: box?.height,
      loading: summary?.getAttribute("aria-busy") === "true",
    };
  });
}

async function checkScreen(
  browser: Browser,
  origin: string,
  screen: Screen,
  width: number,
  locale: (typeof locales)[number],
  scenario: Scenario,
  responses: ReadonlyMap<string, unknown>,
) {
  const label = `${screen.path}\t${width}\t${locale}\t${scenario}`;
  const page = await browser.newPage({ locale, viewport: { width, height: 900 } });
  const gate = Promise.withResolvers<void>();
  const delayedApi = scenario === "restricted" ? "/api/settings/effective" : screen.api;
  let filterRequested = false;
  let listRequested = false;
  try {
    await page.route("**/api/**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === screen.api) listRequested = true;
      if (pathname === delayedApi || (screen.path === "/drift" && pathname === "/api/drift")) {
        await gate.promise;
      }
      if (pathname === screen.api && scenario === "error") {
        await route.fulfill({ status: 500, json: createErrorEnvelope("internal") });
        return;
      }
      if (pathname === screen.api && searchParams.has("q")) {
        filterRequested = true;
        await route.fulfill({ json: { items: [], nextCursor: null } });
        return;
      }
      const response =
        pathname === "/api/me"
          ? createMeResponse({
              locale,
              theme: "light",
              person,
              role: scenario === "restricted" ? "user" : "admin",
            })
          : (responses.get(pathname) ?? { items: [], nextCursor: null });
      await route.fulfill({ json: response });
    });
    const search =
      scenario === "filtered"
        ? "?q=no-match"
        : scenario === "restricted" || (scenario === "paginated" && screen.path === "/requests")
          ? "?tab=all"
          : "";
    await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === delayedApi),
      page.goto(`${origin}${screen.path}${search}`),
    ]);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const header = page.locator(".page-head").first();
    const before = await measureHeader(header);
    gate.resolve();

    const summary = header.locator(".summary");
    if (
      scenario === "empty" ||
      scenario === "error" ||
      scenario === "hidden" ||
      scenario === "restricted"
    ) {
      await expect(summary, label).toHaveAttribute("aria-hidden", "true");
      await expect(summary, label).toHaveText("");
    } else {
      const figure = scenario === "small" || screen.path === "/requests/214" ? "1" : "49";
      await expect(summary.locator(".sum-n"), label).toHaveText(
        scenario === "paginated" ? `${figure}+` : figure,
      );
    }
    if (scenario === "large" && screen.largeSegments) {
      await expect(summary.locator(".sleg > span"), label).toHaveCount(screen.largeSegments);
    }
    if (screen.path === "/requests/214" && scenario !== "error") {
      const participants = header.locator(".who");
      await expect(
        participants.getByRole("link", { name: person.fullName }),
        label,
      ).toHaveAttribute("href", `/people/${person.id}`);
      if (scenario === "large") {
        await expect(
          participants.getByRole("link", { name: recipient.fullName }),
          label,
        ).toHaveAttribute("href", `/people/${recipient.id}`);
      }
    }
    const after = await measureHeader(header);
    console.log(`${label}\t${before?.height ?? "absent"} → ${after?.height ?? "absent"}`);
    expect(before?.loading, `${label} loading summary`).toBe(true);
    expect(after?.summaryWidth, `${label} summary width`).toBe(before?.summaryWidth);
    expect(after?.summaryHeight, `${label} summary height`).toBe(before?.summaryHeight);
    await checkSummaryGeometry(summary, width, label);
    if (!screen.object || (scenario !== "error" && scenario !== "hidden")) {
      expect(after?.height, `${label} header height`).toBe(before?.height);
    }
    if (scenario === "filtered") {
      await expect
        .poll(() => filterRequested, { message: `${label} filtered table query` })
        .toBe(true);
    }
    if (scenario === "restricted") expect(listRequested, `${label} requests query`).toBe(false);
    if (scenario === "paginated") await expect(summary.locator(".sleg"), label).toHaveCount(0);
    if (width < 768 && (await header.locator(".ph-acts:visible").count())) {
      await expect(header.locator(".ph-acts"), label).toHaveCSS("padding-left", "16px");
    }
  } catch (error) {
    return `${label}: ${String(error)}`;
  } finally {
    gate.resolve();
    await page.close();
  }
}

async function checkScreens(browser: Browser, origin: string) {
  const failures: string[] = [];
  console.log("Screen\tWidth\tLocale\tResponse\tHeader before → after");
  for (const locale of locales) {
    for (const width of screenWidths) {
      for (const scenario of scenarios) {
        const responses = screenResponses(scenario);
        const applicable = screens.filter((screen) => {
          if (scenario === "filtered") return screen.canFilter;
          if (scenario === "paginated") return screen.canPaginate;
          if (scenario === "hidden") return screen.canHide;
          if (scenario === "restricted") return screen.canRestrict;
          return true;
        });
        for (let offset = 0; offset < applicable.length; offset += 4) {
          const results = await Promise.all(
            applicable
              .slice(offset, offset + 4)
              .map((screen) =>
                checkScreen(browser, origin, screen, width, locale, scenario, responses),
              ),
          );
          for (const failure of results) {
            if (failure) failures.push(failure);
          }
        }
      }
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

async function checkSummaryGeometry(summary: Locator, width: number, context: string) {
  const { actualWidth, actualHeight, rowWidth } = await summary.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      actualWidth: box.width,
      actualHeight: box.height,
      rowWidth: element.parentElement?.clientWidth,
    };
  });
  const expectedWidth = width >= 1024 ? 360 : rowWidth;
  const expectedHeight = width < 768 ? 99 : width < 1024 ? 107 : 106;
  expect(actualWidth, `${context} summary width`).toBe(expectedWidth);
  expect(actualHeight, `${context} summary height`).toBe(expectedHeight);
  return `${actualWidth}×${actualHeight}`;
}

const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const address = reservation.address();
if (!address || typeof address === "string") throw new Error("Could not reserve a port");
const port = String(address.port);
await new Promise<void>((resolve, reject) =>
  reservation.close((error) => (error ? reject(error) : resolve())),
);
const origin = `http://127.0.0.1:${port}`;
const server = Bun.spawn(
  [
    "env",
    "VITE_USE_MOCKS=false",
    "node",
    "node_modules/vite/bin/vite.js",
    "--host",
    "127.0.0.1",
    "--port",
    port,
    "--strictPort",
  ],
  { cwd: "apps/web", stdout: "ignore", stderr: "inherit" },
);

try {
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (server.exitCode !== null) break;
    ready = await fetch(origin, { signal: AbortSignal.timeout(1000) })
      .then((response) => response.ok)
      .catch(() => false);
    if (ready) break;
    await Bun.sleep(200);
  }
  if (!ready) throw new Error("Dev server did not start");

  const browser = await chromium.launch();
  try {
    for (const locale of locales) {
      for (const theme of ["light", "dark"] as const) {
        const page = await browser.newPage({ locale });
        await page.route("**/api/**", (route) =>
          route.fulfill({ status: 404, json: { code: "not_found", message: "Not found" } }),
        );
        await page.route("**/api/me", (route) =>
          route.fulfill({ json: createMeResponse({ role: "user", owns: [], locale, theme }) }),
        );
        for (const width of [1440, 1100, 900, 390, 320]) {
          const context = `${locale} ${theme} ${width}`;
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${origin}/__kit`);
          const mainSummary = page.locator(".page-head .summary").first();
          await expect(mainSummary).toBeVisible({ timeout: 15_000 });
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await expect(page.locator(".dk[data-theme]")).toHaveAttribute("data-theme", theme);
          await page.evaluate(async () => {
            await document.fonts.ready;
          });
          const size = await checkSummaryGeometry(mainSummary, width, context);

          const examples = page.locator("[data-summary-examples]");
          const summaries = examples.locator(".summary");
          await expect(summaries).toHaveCount(5);
          for (const summary of await summaries.all()) {
            await checkSummaryGeometry(summary, width, context);
          }
          const heights = await examples
            .locator(".ph-main")
            .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
          expect(new Set(heights).size, `${context} example row heights`).toBe(1);
          await expect(summaries.first()).toHaveAttribute("aria-busy", "true");
          const unavailable = summaries.last();
          await expect(unavailable).toHaveText("");
          const unavailableAria = await unavailable.evaluate((element) => ({
            hidden: element.getAttribute("aria-hidden"),
            label: element.getAttribute("aria-label"),
          }));
          expect(unavailableAria, `${context} unavailable summary accessibility`).toEqual({
            hidden: "true",
            label: null,
          });

          const legend = examples.locator(".sleg");
          await expect(legend.locator(":scope > span")).toHaveCount(6);
          const parts = (await legend.locator(":scope > span").allTextContents()).map((part) =>
            part.trim(),
          );
          await expect(legend).toHaveAttribute("title", parts.join(", "));
          await expect(legend).toHaveCSS("white-space", "nowrap");
          await expect(legend).toHaveCSS("text-overflow", "ellipsis");
          if (width === 320) {
            const clipped = await legend.evaluate(
              (element) => element.scrollWidth > element.clientWidth,
            );
            expect(clipped, `${context} long legend clips`).toBe(true);
          }

          const skeleton = page.locator(".page-head[aria-busy=true]");
          await checkSummaryGeometry(skeleton.locator(".summary"), width, context);
          await expect(skeleton.locator(".ph-tabs")).toHaveCSS("height", "44px");
          await expect(skeleton.locator(".ph-acts .sk")).toHaveCSS(
            "height",
            width < 768 ? "44px" : "36px",
          );
          if (width < 1024) {
            await expect(skeleton.locator(".ph-acts")).toHaveCSS("padding-left", "16px");
          }
          console.log(`${context}: summary ${size}, example row ${heights[0]}`);
        }
        await page.close();
      }
    }
    await checkScreens(browser, origin);
  } finally {
    await browser.close();
  }
} finally {
  server.kill();
  await server.exited;
}
