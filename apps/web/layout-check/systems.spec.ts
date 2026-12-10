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
  const geometry = await name.evaluate((element) => {
    const row = element.parentElement;
    if (!row) throw new Error("Missing system summary row");
    const parts = [element, row.querySelector(".tag"), row.querySelector("span[title]")];
    if (parts.some((part) => !part)) throw new Error("Missing summary element");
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
    return {
      lines: lines.length,
      baselines,
      whiteSpace: style.whiteSpace,
      overflow: style.textOverflow,
    };
  });
  expect(geometry.lines).toBe(1);
  expect(geometry.whiteSpace).toBe("nowrap");
  expect(geometry.overflow).toBe("ellipsis");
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
      await checkLine(kubernetes, "Kubernetes Sandbox");

      await table.getByRole("button", { name: "GitLab panel", exact: true }).click();
      await page.getByLabel(catalog["panelSystems.field.name"], { exact: true }).fill(longName);
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.next"], exact: true })
        .click();
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.check"], exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: catalog["panelSystems.btn.close"], exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: catalog["panelSystems.btn.close"], exact: true })
        .click();
      await checkLine(table.locator(".systems-summary-name", { hasText: longName }), longName);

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
