import { en, ja, ru, zh } from "@dopusk/i18n";
import { expect, type Locator, type Page, test } from "@playwright/test";

const LANGUAGES = [
  { name: "en", locale: "en-US", catalog: en },
  { name: "ru", locale: "ru-RU", catalog: ru },
  { name: "zh", locale: "zh-CN", catalog: zh },
  { name: "ja", locale: "ja", catalog: ja },
] as const;

type Catalog = (typeof LANGUAGES)[number]["catalog"];

const T5_SCREENS = [
  {
    name: "applications",
    path: "/catalog?tab=applications",
    expectOn1280: true,
    expectOn360: true,
  },
  {
    name: "systems",
    path: "/admin/systems",
    expectOn1280: true,
    expectOn360: true,
  },
  {
    name: "bundles",
    path: "/catalog?tab=bundles",
    expectOn1280: true,
    expectOn360: true,
  },
  {
    name: "import-groups",
    path: "/admin/import",
    expectOn1280: true,
    expectOn360: true,
  },
  {
    name: "import-members",
    path: "/admin/import?step=members&system=keycloak&entitlement=10",
    expectOn1280: false,
    expectOn360: true,
  },
  {
    name: "recertification-campaigns",
    path: "/admin/recertification",
    expectOn1280: true,
    expectOn360: true,
  },
  {
    name: "recertification-tasks",
    path: "/recertification?tab=all",
    expectOn1280: true,
    expectOn360: true,
  },
] as const;

async function openDemoAdmin(page: Page, path: string, catalog: Catalog, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/demo/#${path}`);
  await page.getByRole("button", { name: catalog["demo.persona.admin"], exact: true }).click();
  await expect(page.getByRole("main").getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

async function measureToolbar(toolbar: Locator) {
  return toolbar.evaluate((el) => {
    const htmlEl = el as HTMLElement;
    const style = getComputedStyle(htmlEl);
    const visibleChildren = [...htmlEl.children].filter((child) => {
      const childEl = child as HTMLElement;
      if (childEl.classList.contains("sp")) return false;
      const cs = getComputedStyle(childEl);
      if (
        cs.display === "none" ||
        cs.visibility === "hidden" ||
        cs.opacity === "0" ||
        cs.clipPath !== "none" ||
        cs.position === "fixed"
      ) {
        return false;
      }
      const box = childEl.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    const centers = visibleChildren.map((child) => {
      const box = child.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    const maxCenterSpread = centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0;
    return {
      offsetHeight: htmlEl.offsetHeight,
      scrollWidth: htmlEl.scrollWidth,
      clientWidth: htmlEl.clientWidth,
      docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      flexWrap: style.flexWrap,
      visibleCount: visibleChildren.length,
      maxCenterSpread,
    };
  });
}

async function assertAllVisibleToolbars(
  page: Page,
  expectedHeight: number,
  expectedNonZero: boolean,
) {
  const visibleToolbars = page.locator("main .panel-h.tools:visible");
  const count = await visibleToolbars.count();
  if (expectedNonZero) {
    expect(count).toBeGreaterThan(0);
  } else {
    expect(count).toBe(0);
    return;
  }
  for (let idx = 0; idx < count; idx += 1) {
    const metrics = await measureToolbar(visibleToolbars.nth(idx));
    expect(metrics.offsetHeight).toBe(expectedHeight);
    expect(metrics.flexWrap).toBe("nowrap");
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
    expect(metrics.docOverflow).toBe(false);
    expect(metrics.maxCenterSpread).toBeLessThanOrEqual(1);
    expect(metrics.visibleCount).toBeGreaterThan(0);
  }
}

for (const { name, locale, catalog } of LANGUAGES) {
  test.describe(`T5 filter toolbars (${name})`, () => {
    test.use({ locale });

    for (const screen of T5_SCREENS) {
      test(`${screen.name}: 1280px (53px) and 360px (61px) stay single row without overflow`, async ({
        page,
      }) => {
        await openDemoAdmin(page, screen.path, catalog, 1280);
        await assertAllVisibleToolbars(page, 53, screen.expectOn1280);

        await page.setViewportSize({ width: 360, height: 900 });
        await assertAllVisibleToolbars(page, 61, screen.expectOn360);
      });
    }
  });
}

test.describe("T5 FiltersDrawer and theme checks (ru)", () => {
  test.use({ locale: "ru-RU" });

  for (const theme of ["light", "dark"] as const) {
    test(`360px FiltersDrawer opens, returns focus on Escape, filters and resets (${theme})`, async ({
      page,
    }) => {
      await openDemoAdmin(page, "/admin/recertification", ru, 1280);
      const lightPanelBg = await page
        .locator("main .panel")
        .first()
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === "dark") {
        await page
          .getByRole("button", {
            name: ru["shell.themeSwitch"].replace("{mode}", ru["shell.themeShort.light"]),
            exact: true,
          })
          .click();
      }
      await expect(page.locator(".dk[data-theme]")).toHaveAttribute("data-theme", theme);
      const activePanelBg = await page
        .locator("main .panel")
        .first()
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === "dark") {
        expect(activePanelBg).not.toBe(lightPanelBg);
      } else {
        expect(activePanelBg).toBe(lightPanelBg);
      }
      await page.setViewportSize({ width: 360, height: 900 });
      await assertAllVisibleToolbars(page, 61, true);

      const toolbar = page.locator("main .panel-h.tools").first();
      const filtersBtn = toolbar.locator(".tb-filters");
      await expect(filtersBtn).toBeVisible();

      await filtersBtn.click();
      const dialog = page.getByRole("dialog", { name: ru["common.filters"] });
      await expect(dialog).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(filtersBtn).toBeFocused();

      await filtersBtn.click();
      await expect(dialog).toBeVisible();
      await dialog.locator("#campaigns-drawer-scope").click();
      await page
        .getByRole("option", { name: ru["recertification.admin.scopeEntitlement"], exact: true })
        .click();
      await expect(page).toHaveURL(/scopeKind=entitlement/);
      await expect(filtersBtn).toContainText(`${ru["common.filters"]} · 1`);

      await dialog.getByRole("button", { name: ru["common.resetFilters"], exact: true }).click();
      await expect(page).not.toHaveURL(/scopeKind=/);
      await expect(filtersBtn).toHaveText(ru["common.filters"]);

      await dialog
        .getByRole("button", { name: ru["common.showCount"].replace("{count}", "2") })
        .click();
      await expect(dialog).toBeHidden();
    });
  }

  test("360px Bundles, Import Step 1, and Tasks FiltersDrawer work and preserve URL params", async ({
    page,
  }) => {
    // Bundles
    await openDemoAdmin(page, "/catalog?tab=bundles", ru, 360);
    const bundlesBtn = page.locator("main .panel-h.tools .tb-filters").first();
    await expect(bundlesBtn).toBeVisible();
    await bundlesBtn.click();
    const bundlesDialog = page.getByRole("dialog", { name: ru["common.filters"] });
    await expect(bundlesDialog).toBeVisible();
    await bundlesDialog.getByText(ru["bundles.admin.showRetired"]).click();
    await expect(bundlesBtn).toContainText(`${ru["common.filters"]} · 1`);
    await bundlesDialog
      .getByRole("button", { name: ru["common.resetFilters"], exact: true })
      .click();
    await expect(bundlesBtn).toHaveText(ru["common.filters"]);
    await page.keyboard.press("Escape");
    await expect(bundlesDialog).toBeHidden();
    await expect(bundlesBtn).toBeFocused();

    // Import Step 1
    await page.goto("/demo/#/admin/import");
    await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(0);
    const importBtn = page.locator("main .panel-h.tools .tb-filters").first();
    await expect(importBtn).toBeVisible();
    await importBtn.click();
    const importDialog = page.getByRole("dialog", { name: ru["common.filters"] });
    await expect(importDialog).toBeVisible();
    await importDialog.locator("#catalog-import-drawer-state").click();
    await page.getByRole("option", { name: ru["catalogImport.step1.filterNew"] }).click();
    await expect(page).toHaveURL(/state=new/);
    await expect(importBtn).toContainText(`${ru["common.filters"]} · 1`);
    await importDialog
      .getByRole("button", { name: ru["common.resetFilters"], exact: true })
      .click();
    await expect(importBtn).toHaveText(ru["common.filters"]);
    await page.keyboard.press("Escape");
    await expect(importDialog).toBeHidden();

    // Recertification Tasks (tab=all has 2 campaigns in demo)
    await page.goto("/demo/#/recertification?tab=all");
    await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(0);
    const tasksBtn = page.locator("main .panel-h.tools .tb-filters").first();
    await expect(tasksBtn).toBeVisible();
    await tasksBtn.click();
    const tasksDialog = page.getByRole("dialog", { name: ru["common.filters"] });
    await expect(tasksDialog).toBeVisible();
    await tasksDialog.locator("#tasks-drawer-campaign").click();
    await page.getByRole("option", { name: "Grafana review" }).click();
    await expect(page).toHaveURL(/campaignId=70/);
    await expect(tasksBtn).toContainText(`${ru["common.filters"]} · 1`);
    await tasksDialog.getByRole("button", { name: ru["common.resetFilters"], exact: true }).click();
    await expect(page).not.toHaveURL(/campaignId=/);
    await expect(tasksBtn).toHaveText(ru["common.filters"]);
    await page.keyboard.press("Escape");
    await expect(tasksDialog).toBeHidden();
    await expect(tasksBtn).toBeFocused();
  });
});
