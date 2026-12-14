import { en, ja, ru, zh } from "@dopusk/i18n";
import { expect, type Locator, type Page, test } from "@playwright/test";

const LANGUAGES = [
  { name: "en", locale: "en-US", catalog: en },
  { name: "ru", locale: "ru-RU", catalog: ru },
  { name: "zh", locale: "zh-CN", catalog: zh },
  { name: "ja", locale: "ja", catalog: ja },
] as const;

async function openKit(
  page: Page,
  catalog: typeof en | typeof ru | typeof zh | typeof ja,
  width: number,
) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/demo/#/__kit");
  await page.getByRole("button", { name: catalog["demo.persona.admin"], exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: catalog["kit.title"] })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

function getToolbar(page: Page): Locator {
  return page.locator("main .panel-h.tools").filter({ has: page.locator("#kit-toolbar-system") });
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

for (const { name, locale, catalog } of LANGUAGES) {
  test.describe(`filter toolbar (${name})`, () => {
    test.use({ locale });

    test(`1280px filter toolbar stays 53px single row with aligned controls and 200px cap`, async ({
      page,
    }) => {
      await openKit(page, catalog, 1280);
      const toolbar = getToolbar(page);
      await expect(toolbar).toBeVisible();

      const metrics = await measureToolbar(toolbar);
      expect(metrics.offsetHeight).toBe(53);
      expect(metrics.flexWrap).toBe("nowrap");
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      expect(metrics.docOverflow).toBe(false);
      expect(metrics.maxCenterSpread).toBeLessThanOrEqual(1);

      await expect(toolbar.locator("#kit-toolbar-system")).toBeVisible();
      await expect(toolbar.locator("#kit-toolbar-system")).toHaveClass(/\bon\b/);
      await expect(toolbar.locator("#kit-toolbar-tags")).toBeVisible();
      await expect(toolbar.locator("#kit-toolbar-status")).toBeHidden();
      await expect(toolbar.locator("#kit-toolbar-group")).toBeVisible();
      await expect(toolbar.locator(".tb-x")).toBeVisible();
      await expect(toolbar.locator(".tb-filters")).toBeVisible();
      await expect(toolbar.locator(".tb-filters")).toContainText(catalog["common.filters"]);
      await expect(toolbar.locator(".tb-filters")).toContainText("1");

      // Pick the longest tag option and verify the 200px cap, ellipsis, title, and no overflow.
      const tagsTrigger = toolbar.locator("#kit-toolbar-tags");
      await tagsTrigger.click();
      await page
        .getByRole("option", { name: catalog["kit.toolbar.tagObservability"], exact: true })
        .click();

      await expect(tagsTrigger).toHaveClass(/\bon\b/);
      await expect(tagsTrigger).toHaveAttribute(
        "title",
        `${catalog["kit.toolbar.tags"]}: ${catalog["kit.toolbar.tagObservability"]}`,
      );
      const tagBox = await tagsTrigger.evaluate((el) => {
        const valueEl = el.querySelector<HTMLElement>(".fsel-v");
        return {
          width: el.getBoundingClientRect().width,
          textOverflow: valueEl ? getComputedStyle(valueEl).textOverflow : "",
        };
      });
      expect(tagBox.width).toBeLessThanOrEqual(200.5);
      expect(tagBox.textOverflow).toBe("ellipsis");

      const afterMetrics = await measureToolbar(toolbar);
      expect(afterMetrics.offsetHeight).toBe(53);
      expect(afterMetrics.scrollWidth).toBeLessThanOrEqual(afterMetrics.clientWidth);
      expect(afterMetrics.docOverflow).toBe(false);
      expect(afterMetrics.maxCenterSpread).toBeLessThanOrEqual(1);
    });

    test(`360px filter toolbar stays 61px single row with Filters button`, async ({ page }) => {
      await openKit(page, catalog, 360);
      const toolbar = getToolbar(page);
      await expect(toolbar).toBeVisible();

      const metrics = await measureToolbar(toolbar);
      expect(metrics.offsetHeight).toBe(61);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      expect(metrics.docOverflow).toBe(false);
      expect(metrics.maxCenterSpread).toBeLessThanOrEqual(1);

      await expect(toolbar.locator(".tb-q")).toBeVisible();
      await expect(toolbar.locator(".tb-filters")).toBeVisible();
      await expect(toolbar.locator(".tb-filters")).toContainText(catalog["common.filters"]);
      await expect(toolbar.locator(".tb-filters")).toContainText("1");
      await expect(toolbar.locator("#kit-toolbar-system")).toBeHidden();
      await expect(toolbar.locator("#kit-toolbar-tags")).toBeHidden();
      await expect(toolbar.locator(".tb-x")).toBeHidden();
    });
  });
}

test.describe("filter toolbar tiers and keyboard interactions (ru)", () => {
  test.use({ locale: "ru-RU" });

  test("900px compact tier and 560px mobile tier switch controls cleanly", async ({ page }) => {
    await openKit(page, ru, 900);
    const toolbar = getToolbar(page);

    const compact = await measureToolbar(toolbar);
    expect(compact.offsetHeight).toBe(53);
    expect(compact.scrollWidth).toBeLessThanOrEqual(compact.clientWidth);
    expect(compact.docOverflow).toBe(false);
    expect(compact.maxCenterSpread).toBeLessThanOrEqual(1);

    await expect(toolbar.locator(".tb-q")).toBeVisible();
    await expect(toolbar.locator("#kit-toolbar-system")).toBeVisible();
    await expect(toolbar.locator(".tb-x")).toBeVisible();
    await expect(toolbar.locator(".tb-filters")).toBeVisible();
    await expect(toolbar.locator(".tb-filters")).toContainText(`${ru["common.filters"]} · 1`);
    await expect(toolbar.locator("#kit-toolbar-tags")).toBeHidden();
    await expect(toolbar.locator("#kit-toolbar-group")).toBeHidden();

    await page.setViewportSize({ width: 560, height: 900 });
    const mobile = await measureToolbar(toolbar);
    expect(mobile.offsetHeight).toBe(61);
    expect(mobile.scrollWidth).toBeLessThanOrEqual(mobile.clientWidth);
    expect(mobile.docOverflow).toBe(false);
    expect(mobile.maxCenterSpread).toBeLessThanOrEqual(1);

    await expect(toolbar.locator(".tb-q")).toBeVisible();
    await expect(toolbar.locator(".tb-filters")).toBeVisible();
    await expect(toolbar.locator("#kit-toolbar-system")).toBeHidden();
    await expect(toolbar.locator(".tb-x")).toBeHidden();
  });

  test("sectioned FilterSelect supports keyboard navigation and typeahead", async ({ page }) => {
    await openKit(page, ru, 1280);
    const toolbar = getToolbar(page);
    const systemTrigger = toolbar.locator("#kit-toolbar-system");

    await systemTrigger.focus();
    await page.keyboard.press("Enter");

    const listbox = page.getByRole("listbox");
    await expect(listbox).toBeVisible();
    await expect(listbox.getByRole("group").first()).toBeVisible();
    await expect(
      listbox.locator(".fsel-gl", { hasText: ru["kit.toolbar.kindIdentity"] }),
    ).toBeVisible();
    await expect(
      listbox.locator(".fsel-gl", { hasText: ru["kit.toolbar.kindDatabase"] }),
    ).toBeVisible();
    await expect(listbox.locator(".fsel-c", { hasText: "PostgreSQL" })).toBeVisible();

    await page.keyboard.type("ana");
    await page.keyboard.press("Enter");

    await expect(listbox).toBeHidden();
    await expect(systemTrigger).toContainText("analytics-db");
    await expect(systemTrigger).toHaveAttribute(
      "title",
      `${ru["kit.toolbar.system"]}: analytics-db`,
    );

    await systemTrigger.focus();
    await page.keyboard.press("Enter");
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listbox).toBeHidden();
    await expect(systemTrigger).toBeFocused();
  });

  test("Filters drawer on 390px closes on Escape with focus return and resets filters", async ({
    page,
  }) => {
    await openKit(page, ru, 390);
    const toolbar = getToolbar(page);
    const filtersBtn = toolbar.locator(".tb-filters");

    await filtersBtn.click();
    const dialog = page.getByRole("dialog", { name: ru["common.filters"] });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(ru["kit.toolbar.groupBy"])).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: ru["common.showCount"].replace("{count}", "2") }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(filtersBtn).toBeFocused();

    await filtersBtn.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: ru["common.resetFilters"], exact: true }).click();
    await expect(
      dialog.getByRole("button", { name: ru["common.showCount"].replace("{count}", "8") }),
    ).toBeVisible();
    await dialog
      .getByRole("button", { name: ru["common.showCount"].replace("{count}", "8") })
      .click();
    await expect(dialog).toBeHidden();
    await expect(filtersBtn).toHaveText(ru["common.filters"]);
  });
});
