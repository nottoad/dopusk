import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { LOCALES } from "@dopusk/i18n";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  newStandContext,
  openCatalog,
  openRequestTimeline,
  prepareStand,
  REPO_ROOT,
  type StandFixture,
  type StandView,
  screenshotRoot,
  signInInBrowser,
  THEMES,
  waitForPageSettled,
} from "./support";

const TOKENS_CSS = resolve(REPO_ROOT, "packages/ui/src/styles/tokens.css");
const CANVAS = { width: 1800, height: 1100 };
const MAX_PNG_BYTES = 512_000;

const SHOT_WIDTH = 1440;
const WINDOWS = {
  request: { left: 40, top: 180, width: 1000, shotHeight: 1040 },
  catalog: { left: 1080, top: 96, width: 680, shotHeight: 1120 },
  drift: { left: 1080, top: 668, width: 680, shotHeight: 720 },
} as const;
type WindowName = keyof typeof WINDOWS;

async function shoot(page: Page, name: WindowName): Promise<Buffer> {
  await page.setViewportSize({ width: SHOT_WIDTH, height: WINDOWS[name].shotHeight });
  await waitForPageSettled(page);
  await page.mouse.move(0, 0);
  return page.screenshot();
}

function collageHtml(theme: (typeof THEMES)[number], shots: Record<WindowName, Buffer>): string {
  const windows = (Object.keys(WINDOWS) as WindowName[])
    .map((name) => {
      const { left, top, width, shotHeight } = WINDOWS[name];
      const height = Math.round((width * shotHeight) / SHOT_WIDTH);
      const src = `data:image/png;base64,${shots[name].toString("base64")}`;
      return `<img class="win" alt="" src="${src}" style="left:${left}px;top:${top}px;width:${width}px;height:${height}px">`;
    })
    .join("\n");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${readFileSync(TOKENS_CSS, "utf8").replace(/^@import\s+[^;]+;\s*$/gm, "")}
html, body { margin: 0; }
.canvas { position: relative; width: ${CANVAS.width}px; height: ${CANVAS.height}px; overflow: hidden; background: linear-gradient(160deg, var(--sunken), var(--bg)); }
.win { position: absolute; display: block; border-radius: 12px; box-shadow: 0 0 0 1px var(--line), var(--sh-modal); }
</style>
</head>
<body>
<div class="dk${theme === "dark" ? " dark" : ""} canvas">
${windows}
</div>
</body>
</html>`;
}

async function renderCollage(
  browser: Browser,
  theme: (typeof THEMES)[number],
  shots: Record<WindowName, Buffer>,
): Promise<Buffer> {
  const context = await browser.newContext({ viewport: CANVAS, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.setContent(collageHtml(theme, shots), { waitUntil: "load" });
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
    return await page.screenshot({ type: "png" });
  } finally {
    await context.close();
  }
}

test("build the README collage in English and Russian, light and dark", async ({ browser }) => {
  test.setTimeout(600_000);
  const outDir = resolve(screenshotRoot(), "docs/screens/readme");
  mkdirSync(outDir, { recursive: true });

  let stand: StandFixture | undefined;

  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      const view: StandView = { locale, theme };
      await test.step(`${locale} / ${theme}`, async () => {
        const employeeContext = await newStandContext(browser, view);
        const adminContext = await newStandContext(browser, view);
        try {
          const employeePage = await employeeContext.newPage();
          const adminPage = await adminContext.newPage();
          await signInInBrowser(employeePage, "alice", view);
          await signInInBrowser(adminPage, "dopusk-admin", view);

          stand ??= await prepareStand(browser, { employeePage, adminPage }, view);

          await openCatalog(employeePage, view);
          const catalog = await shoot(employeePage, "catalog");
          await adminPage.goto("/drift");
          await expect(adminPage.locator("main h1")).toBeVisible();
          const drift = await shoot(adminPage, "drift");
          await openRequestTimeline(adminPage, view, stand);
          const request = await shoot(adminPage, "request");

          const png = await renderCollage(browser, theme, { request, catalog, drift });
          const file = resolve(
            outDir,
            locale === "en" ? `hero-${theme}.png` : `hero-ru-${theme}.png`,
          );
          writeFileSync(file, png);
          expect(statSync(file).size).toBeLessThanOrEqual(MAX_PNG_BYTES);
        } finally {
          await employeeContext.close();
          await adminContext.close();
        }
      });
    }
  }
});
