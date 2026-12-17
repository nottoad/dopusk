import { panelSystemsListResponseSchema } from "@dopusk/contract";
import { en, ja, ru, zh } from "@dopusk/i18n";
import { expect, type Locator, test } from "@playwright/test";

const languages = [
  { catalog: en, locale: "en-US" },
  { catalog: ru, locale: "ru-RU" },
  { catalog: zh, locale: "zh-CN" },
  { catalog: ja, locale: "ja" },
];
const longName = "Office Infrastructure Access Gateway";

async function checkLine(name: Locator, expected: string) {
  await expect(name).toHaveAttribute("title", expected);
  await name.scrollIntoViewIfNeeded();
  const geometry = await name.evaluate((element) => {
    const row = element.parentElement;
    if (!row) throw new Error("Missing system summary row");
    const parts = [
      element,
      row.querySelector(":scope > .tag"),
      row.querySelector(":scope > .systems-summary-connection"),
    ];
    if (parts.some((part) => !part) || new Set(parts).size !== 3)
      throw new Error("Missing or duplicate summary element");
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = [...new Set([...range.getClientRects()].map((rect) => rect.top))];
    const markers = parts.map((part) => {
      const marker = document.createElement("span");
      marker.style.cssText = "display:inline-block;width:0;height:0;padding:0;border:0";
      part?.append(marker);
      return marker;
    });
    const baselines = markers.map((marker) => marker.getBoundingClientRect().top);
    for (const marker of markers) marker.remove();
    const style = getComputedStyle(element);
    const bounds = row.getBoundingClientRect();
    const scroll = element.closest(".tbl-scroll")?.getBoundingClientRect();
    if (!scroll) throw new Error("Missing table scroll container");
    return {
      lines: lines.length,
      baselines,
      widths: parts.map((part) => part?.getBoundingClientRect().width ?? 0),
      visible: parts.map((part) =>
        part?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      ),
      hit: parts.map((part) => {
        if (!part) return false;
        const rect = part.getBoundingClientRect();
        const left = Math.max(rect.left, bounds.left, scroll.left, 0);
        const right = Math.min(rect.right, bounds.right, scroll.right, window.innerWidth);
        const top = Math.max(rect.top, scroll.top, 0);
        const bottom = Math.min(rect.bottom, scroll.bottom, window.innerHeight);
        if (right <= left || bottom <= top) return false;
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return hit === part || (hit !== null && part.contains(hit));
      }),
      outside: parts.some((part) => {
        const rect = part?.getBoundingClientRect();
        return !rect || rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
      }),
      whiteSpace: style.whiteSpace,
      overflow: style.textOverflow,
    };
  });
  expect(geometry.lines).toBe(1);
  expect(geometry.whiteSpace).toBe("nowrap");
  expect(geometry.overflow).toBe("ellipsis");
  for (const width of geometry.widths) expect(width).toBeGreaterThan(0);
  expect(geometry.visible).toEqual([true, true, true]);
  expect(geometry.hit).toEqual([true, true, true]);
  expect(geometry.outside).toBe(false);
  expect(Math.max(...geometry.baselines) - Math.min(...geometry.baselines)).toBeLessThanOrEqual(1);
}

for (const { catalog, locale } of languages) {
  for (const width of [360, 1280]) {
    test(`${locale} ${width}px systems names and summary share one line`, async ({ browser }) => {
      const context = await browser.newContext({ locale, viewport: { width, height: 900 } });
      const page = await context.newPage();
      await page.goto("/demo/#/admin/systems");
      await page.getByRole("button", { name: catalog["demo.persona.admin"], exact: true }).click();
      const table = page.locator(".systems-table");
      const kubernetes = table.locator(".systems-summary-name", { hasText: "Kubernetes Sandbox" });
      await expect(kubernetes).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const names = table.locator(".systems-summary-name");
      for (const name of await names.all()) {
        const title = await name.getAttribute("title");
        if (!title) throw new Error("Missing system name title");
        await checkLine(name, title);
      }

      await table.getByRole("button", { name: "GitLab panel", exact: true }).click();
      await page.getByLabel(catalog["panelSystems.field.name"], { exact: true }).fill(longName);
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.next"], exact: true })
        .click();
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          response.url().includes("/api/admin/panel-systems/") &&
          response.status() === 200,
      );
      // The table is read again from the list, which can answer after the wizard is closed.
      const listed = page.waitForResponse(async (response) => {
        if (
          response.request().method() !== "GET" ||
          new URL(response.url()).pathname !== "/api/admin/panel-systems" ||
          !response.ok()
        )
          return false;
        const list = panelSystemsListResponseSchema.safeParse(await response.json());
        return list.success && list.data.items.some((item) => item.name === longName);
      });
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.check"], exact: true })
        .click();
      await saved;
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.close"], exact: true })
        .click();
      await listed;
      const renamed = table.locator(".systems-summary-name", { hasText: longName });
      await expect(renamed).toBeVisible();
      await checkLine(renamed, longName);

      const dimensions = await table.evaluate((element) => {
        const scroll = element.closest(".tbl-scroll");
        if (!scroll) throw new Error("Missing table scroll container");
        return {
          client: scroll.clientWidth,
          scroll: scroll.scrollWidth,
          page: document.documentElement.scrollWidth,
          viewport: document.documentElement.clientWidth,
          edge: scroll.getBoundingClientRect().right,
        };
      });
      expect(dimensions.page).toBeLessThanOrEqual(dimensions.viewport);
      if (locale === "ru-RU" && width === 1280) {
        expect(dimensions.scroll).toBe(dimensions.client);
        const guide = table.getByRole("link", {
          name: catalog["systems.guideLinkAria"].replace("{system}", "Office VPN"),
          exact: true,
        });
        const right = await guide.evaluate((element) => element.getBoundingClientRect().right);
        expect(right).toBeLessThanOrEqual(dimensions.edge);
      }
      await context.close();
    });
  }
}

test("systems row remains clickable from its summary and mark", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/demo/#/admin/systems");
  await page.getByRole("button", { name: en["demo.persona.admin"], exact: true }).click();
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: "Office VPN" }) });
  await row.locator(".systems-summary-connection").click();
  await expect(page).toHaveURL(/#\/systems\/office-vpn/);
  await page.goBack();
  const mark = await row.locator(".col-main .row > :first-child").boundingBox();
  if (!mark) throw new Error("Missing system mark");
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await expect(page).toHaveURL(/#\/systems\/office-vpn/);
});
