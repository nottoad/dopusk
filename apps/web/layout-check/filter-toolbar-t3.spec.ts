import { en, ja, ru, zh } from "@dopusk/i18n";
import { expect, type Locator, type Page, test } from "@playwright/test";

const LANGUAGES = [
  { name: "en", locale: "en-US", catalog: en },
  { name: "ru", locale: "ru-RU", catalog: ru },
  { name: "zh", locale: "zh-CN", catalog: zh },
  { name: "ja", locale: "ja", catalog: ja },
] as const;

type Messages = (typeof LANGUAGES)[number]["catalog"];

// What a toolbar shows from the widest tier down; the search is in every tier.
interface Screen {
  name: string;
  path: string;
  persona: "demo.persona.admin" | "demo.persona.employee";
  // Demo data that is on screen once the lists behind the toolbar have answered.
  loaded: string;
  wide: { selects: number; filtersButton: boolean; grouping: boolean };
  // Narrows the screen so that Reset shows next to long values.
  activate: (page: Page, toolbar: Locator, t: Messages) => Promise<void>;
}

async function choose(page: Page, trigger: Locator, option: string | RegExp) {
  await trigger.click();
  await page.getByRole("option", { name: option }).first().click();
  await expect(page.getByRole("listbox")).toBeHidden();
}

const select = (toolbar: Locator, label: string) =>
  toolbar.getByRole("combobox", { name: label, exact: true });

const SCREENS: Screen[] = [
  {
    name: "catalog",
    path: "/catalog",
    persona: "demo.persona.admin",
    loaded: "Grafana Editor",
    wide: { selects: 1, filtersButton: false, grouping: true },
    activate: async (page, toolbar, t) => {
      await choose(page, select(toolbar, t["catalog.systemFilterLabel"]), "Grafana");
      await toolbar.getByRole("checkbox", { name: t["catalog.hideOwnedShort"] }).click();
    },
  },
  {
    name: "catalog management",
    path: "/catalog?tab=manage",
    persona: "demo.persona.admin",
    loaded: "Grafana Editor",
    wide: { selects: 2, filtersButton: true, grouping: true },
    activate: async (page, toolbar, t) => {
      await choose(page, select(toolbar, t["catalog.systemFilterLabel"]), "Grafana");
      await choose(
        page,
        select(toolbar, t["catalogAdmin.colState"]),
        t["catalogAdmin.filterNotRequestable"],
      );
    },
  },
  {
    name: "reconciliation",
    path: "/drift",
    persona: "demo.persona.admin",
    loaded: "Dashboard Editor",
    wide: { selects: 3, filtersButton: false, grouping: false },
    activate: async (page, toolbar, t) => {
      await choose(page, select(toolbar, t["catalog.systemFilterLabel"]), /^Keycloak/);
      await choose(page, select(toolbar, t["drift.col.kind"]), t["drift.filterObject"]);
      await choose(page, select(toolbar, t["common.managedBy"]), t["drift.managedByLeadsShort"]);
    },
  },
  {
    name: "home",
    path: "/",
    persona: "demo.persona.employee",
    loaded: "Backend Developer",
    wide: { selects: 1, filtersButton: false, grouping: false },
    activate: async (page, toolbar, t) => {
      await select(toolbar, t["catalog.systemFilterLabel"]).click();
      // The first option is "All systems"; which system comes next depends on the demo grants.
      await page.getByRole("option").nth(1).click();
      await expect(page.getByRole("listbox")).toBeHidden();
    },
  },
];

// Waits for nothing the toolbar itself provides, so that a broken row fails on its measurements.
async function open(page: Page, screen: Screen, t: Messages, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/demo/#${screen.path}`);
  await page.getByRole("button", { name: t[screen.persona], exact: true }).click();
  await expect(page.locator("main").getByText(screen.loaded).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return page.locator("main .panel-h.tools").filter({ has: page.locator("input[type=search]") });
}

async function measure(toolbar: Locator) {
  return toolbar.evaluate((element) => {
    const toolbarElement = element as HTMLElement;
    const centers = [...toolbarElement.children]
      .filter((child) => {
        // Base UI keeps a visually hidden input next to each select trigger.
        const style = getComputedStyle(child);
        return (
          !child.classList.contains("sp") && style.position !== "fixed" && style.clipPath === "none"
        );
      })
      .map((child) => child.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0)
      .map((box) => box.top + box.height / 2);
    const searchField = toolbarElement.querySelector("input[type=search]")
      ?.parentElement as HTMLElement;
    return {
      height: toolbarElement.offsetHeight,
      overflow: toolbarElement.scrollWidth - toolbarElement.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      centerSpread: centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0,
      searchWidth: searchField.getBoundingClientRect().width,
    };
  });
}

async function expectOneRow(toolbar: Locator, height: number) {
  const metrics = await measure(toolbar);
  expect(metrics.height).toBe(height);
  expect(metrics.overflow).toBeLessThanOrEqual(0);
  expect(metrics.pageOverflow).toBeLessThanOrEqual(0);
  expect(metrics.centerSpread).toBeLessThanOrEqual(1);
  expect(metrics.searchWidth).toBeGreaterThanOrEqual(120);
}

for (const { name, locale, catalog: t } of LANGUAGES) {
  test.describe(`filter toolbar T3 (${name})`, () => {
    test.use({ locale });

    for (const screen of SCREENS) {
      test(`${screen.name}: one 53px row at 1280, idle and filtered`, async ({ page }) => {
        const toolbar = await open(page, screen, t, 1280);
        await expectOneRow(toolbar, 53);
        await expect(toolbar.locator(".tb-1")).toBeVisible();
        await expectOneRow(toolbar, 53);

        await expect(toolbar.getByRole("combobox", { includeHidden: false })).toHaveCount(
          screen.wide.selects + (screen.wide.grouping ? 1 : 0),
        );
        await expect(toolbar.locator(".tb-filters")).toBeVisible({
          visible: screen.wide.filtersButton,
        });
        await expect(toolbar.locator(".tb-x")).toHaveCount(0);

        await screen.activate(page, toolbar, t);
        await expect(toolbar.locator(".tb-x")).toBeVisible();
        await expectOneRow(toolbar, 53);
      });

      test(`${screen.name}: one 61px row at 360 with every filter in the drawer`, async ({
        page,
      }) => {
        const toolbar = await open(page, screen, t, 360);
        await expectOneRow(toolbar, 61);

        await expect(toolbar.getByRole("combobox", { includeHidden: false })).toHaveCount(0);
        await expect(toolbar.locator(".tb-x")).toBeHidden();
        const filters = toolbar.locator(".tb-filters");
        await filters.click();
        const drawer = page.getByRole("dialog", { name: t["common.filters"] });
        await expect(
          drawer.getByRole("combobox", { name: t["catalog.systemFilterLabel"] }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        await expect(filters).toBeFocused();
      });
    }
  });
}

test.describe("filter toolbar T3 tiers and keyboard (ru)", () => {
  test.use({ locale: "ru-RU" });

  for (const screen of SCREENS) {
    test(`${screen.name}: compact and mobile tiers keep one row`, async ({ page }) => {
      const toolbar = await open(page, screen, ru, 1280);
      await screen.activate(page, toolbar, ru);

      await page.setViewportSize({ width: 900, height: 900 });
      await expectOneRow(toolbar, 53);
      await expect(toolbar.locator(".tb-1")).toBeVisible();
      await expect(toolbar.locator(".tb-x")).toBeVisible();

      await page.setViewportSize({ width: 560, height: 900 });
      await expectOneRow(toolbar, 61);
      await expect(toolbar.locator(".tb-1")).toBeHidden();
      await expect(toolbar.locator(".tb-filters")).toBeVisible();
    });
  }

  test("catalog: the keyboard picks an application inside System", async ({ page }) => {
    const toolbar = await open(page, SCREENS[0] as Screen, ru, 1280);
    const system = select(toolbar, ru["catalog.systemFilterLabel"]);

    await system.focus();
    await page.keyboard.press("Enter");
    const listbox = page.getByRole("listbox");
    await expect(
      listbox.locator(".fsel-gl", { hasText: ru["systems.kind.identity"] }),
    ).toBeVisible();
    await expect(listbox.locator(".fsel-c", { hasText: "PostgreSQL" })).toBeVisible();
    await page.keyboard.type("Graf");
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/system=keycloak&applicationId=[0-9a-f-]{36}/);
    await expect(system).toContainText("Grafana");
    await expect(system).toBeFocused();
  });
});
