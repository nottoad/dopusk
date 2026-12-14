import { en, ja, ru, type TranslationKey, zh } from "@dopusk/i18n";
import { expect, type Locator, type Page, test } from "@playwright/test";

const LANGUAGES = [
  { name: "en", locale: "en-US", catalog: en },
  { name: "ru", locale: "ru-RU", catalog: ru },
  { name: "zh", locale: "zh-CN", catalog: zh },
  { name: "ja", locale: "ja", catalog: ja },
] as const;

type Catalog = Readonly<Record<TranslationKey, string>>;

interface Screen {
  name: string;
  path: string;
  // The worst state: every filter of the screen set, so Reset and the counted Filters button show.
  activePath: string;
  // Labelled fields the Filters drawer must reach on a phone.
  drawerLabels: readonly TranslationKey[];
  drawerCheckboxes?: readonly TranslationKey[];
}

const SCREENS: readonly Screen[] = [
  {
    name: "audit",
    path: "/audit",
    activePath:
      "/audit?period=30d&action=request.sent&actorKind=user&objectType=person&objectId=1&actor=sam",
    drawerLabels: [
      "audit.filter.period",
      "audit.filter.actor",
      "audit.filter.actorKind",
      "audit.filter.action",
      "audit.filter.objectType",
      "audit.filter.objectId",
    ],
  },
  {
    name: "audit custom period",
    path: "/audit?period=custom&from=2026-11-01&to=2026-11-30",
    activePath: "/audit?period=custom&from=2026-11-01&to=2026-11-30&action=request.sent&actor=sam",
    drawerLabels: ["audit.filter.period", "audit.filter.from", "audit.filter.to"],
  },
  {
    name: "metrics",
    path: "/admin/metrics",
    activePath: "/admin/metrics?period=custom&from=2026-11-01&to=2026-11-30",
    drawerLabels: ["metrics.filter.period"],
  },
  {
    name: "people",
    path: "/people",
    activePath: "/people?status=active&kind=employee&showOffboarded=true&showMerged=true&q=an",
    drawerLabels: ["people.filterStatus", "people.filterKind"],
    drawerCheckboxes: ["people.showOffboarded", "people.showMerged"],
  },
  {
    name: "requests",
    path: "/requests",
    activePath: "/requests?archive=archived&status=in_progress&type=access&q=a",
    drawerLabels: ["requests.title", "requests.colStatus", "requests.filterTypeLabel"],
  },
  {
    name: "my access",
    path: "/access",
    activePath: "/access?filter=privileged&q=a",
    drawerLabels: ["myAccess.filterLabel"],
  },
  {
    name: "users",
    path: "/admin/users",
    activePath: "/admin/users?blocked=true&q=a",
    drawerLabels: ["users.filterLabel"],
  },
];

async function openScreen(page: Page, catalog: Catalog, path: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/demo/#${path}`);
  await page.getByRole("button", { name: catalog["demo.persona.admin"], exact: true }).click();
  await expect(page.getByRole("main").getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

function getToolbar(page: Page): Locator {
  return page.locator("main .panel-h.tools").first();
}

async function measureToolbar(toolbar: Locator) {
  return toolbar.evaluate((el) => {
    const htmlEl = el as HTMLElement;
    const visibleChildren = [...htmlEl.children].filter((child) => {
      const childEl = child as HTMLElement;
      if (childEl.classList.contains("sp")) return false;
      const cs = getComputedStyle(childEl);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed") {
        return false;
      }
      const box = childEl.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    const centers = visibleChildren.map((child) => {
      const box = child.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    return {
      offsetHeight: htmlEl.offsetHeight,
      scrollWidth: htmlEl.scrollWidth,
      clientWidth: htmlEl.clientWidth,
      docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      flexWrap: getComputedStyle(htmlEl).flexWrap,
      visibleCount: visibleChildren.length,
      maxCenterSpread: centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0,
      searchBoxWidth:
        htmlEl.querySelector<HTMLElement>(".tb-q")?.getBoundingClientRect().width ?? null,
    };
  });
}

function expectOneRow(metrics: Awaited<ReturnType<typeof measureToolbar>>, height: number) {
  expect(metrics.offsetHeight).toBe(height);
  expect(metrics.flexWrap).toBe("nowrap");
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.docOverflow).toBe(false);
  expect(metrics.maxCenterSpread).toBeLessThanOrEqual(1);
}

for (const { name: lang, locale, catalog } of LANGUAGES) {
  test.describe(`filter toolbar T4 (${lang})`, () => {
    test.use({ locale });

    for (const screen of SCREENS) {
      for (const state of ["idle", "active"] as const) {
        const path = state === "idle" ? screen.path : screen.activePath;

        test(`${screen.name} ${state}: 1280px toolbar is one 53px row`, async ({ page }) => {
          await openScreen(page, catalog, path, 1280);
          const toolbar = getToolbar(page);
          await expect(toolbar).toBeVisible();
          expectOneRow(await measureToolbar(toolbar), 53);
        });

        test(`${screen.name} ${state}: 360px toolbar is one 61px row`, async ({ page }) => {
          await openScreen(page, catalog, path, 360);
          const toolbar = getToolbar(page);
          await expect(toolbar).toBeVisible();
          expectOneRow(await measureToolbar(toolbar), 61);
        });
      }

      test(`${screen.name}: 360px Filters drawer reaches every filter and returns focus on Escape`, async ({
        page,
      }) => {
        await openScreen(page, catalog, screen.activePath, 360);
        const filtersButton = getToolbar(page).locator(".tb-filters");
        await expect(filtersButton).toBeVisible();
        await filtersButton.click();

        const dialog = page.getByRole("dialog", { name: catalog["common.filters"] });
        await expect(dialog).toBeVisible();
        for (const key of screen.drawerLabels) {
          await expect(dialog.getByText(catalog[key], { exact: true }).first()).toBeVisible();
        }
        for (const key of screen.drawerCheckboxes ?? []) {
          await expect(dialog.getByRole("checkbox", { name: catalog[key] })).toBeVisible();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(filtersButton).toBeFocused();
      });
    }

    test("audit: 1280px keeps Actor type, Object type and Object ID behind Filters", async ({
      page,
    }) => {
      await openScreen(page, catalog, "/audit", 1280);
      const toolbar = getToolbar(page);
      await expect(toolbar.locator("#audit-filter-period")).toBeVisible();
      await expect(toolbar.locator("#audit-filter-action")).toBeVisible();
      await expect(toolbar.getByRole("searchbox")).toBeVisible();
      await toolbar.locator(".tb-filters").click();
      const dialog = page.getByRole("dialog", { name: catalog["common.filters"] });
      for (const key of [
        "audit.filter.actorKind",
        "audit.filter.objectType",
        "audit.filter.objectId",
      ] as const) {
        await expect(dialog.getByText(catalog[key], { exact: true }).first()).toBeVisible();
      }
    });

    for (const width of [360, 1280]) {
      test(`people: the searchbox stays in the toolbar at ${width}px`, async ({ page }) => {
        await openScreen(page, catalog, "/people", width);
        const search = getToolbar(page).getByRole("searchbox", {
          name: catalog["people.searchAria"],
        });
        await expect(search).toBeVisible();
        const box = await search.boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(100);
      });
    }

    test("people: 360px Show merged lives in the Filters drawer and still filters the list", async ({
      page,
    }) => {
      await openScreen(page, catalog, "/people", 360);
      await expect(
        getToolbar(page).getByRole("checkbox", { name: catalog["people.showMergedShort"] }),
      ).toBeHidden();
      await getToolbar(page).locator(".tb-filters").click();
      const dialog = page.getByRole("dialog", { name: catalog["common.filters"] });
      await dialog.getByRole("checkbox", { name: catalog["people.showMerged"] }).click();
      await expect(page).toHaveURL(/showMerged=true/);
    });
  });
}

test.describe("filter toolbar T4 (dark theme)", () => {
  test.use({ locale: "en-US", colorScheme: "dark" });

  for (const screen of SCREENS) {
    for (const [width, height] of [
      [1280, 53],
      [360, 61],
    ] as const) {
      test(`${screen.name} ${width}px dark toolbar keeps its row`, async ({ page }) => {
        await openScreen(page, en, screen.activePath, width);
        const toolbar = getToolbar(page);
        await expect(toolbar).toBeVisible();
        expectOneRow(await measureToolbar(toolbar), height);
      });
    }
  }
});
