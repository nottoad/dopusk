import { resolve } from "node:path";
import { createTranslator } from "@dopusk/i18n";
import { expect, type Page, test } from "@playwright/test";
import {
  captureScreen,
  newStandContext,
  openCatalog,
  openRequestTimeline,
  openResourceCard,
  prepareStand,
  SCREENSHOT_LOCALES,
  type StandFixture,
  type StandView,
  screenshotRoot,
  signInInBrowser,
  THEMES,
} from "./support";

async function captureLanding(
  employeePage: Page,
  adminPage: Page,
  view: StandView,
  stand: StandFixture,
) {
  const t = createTranslator(view.locale);
  const outDir = resolve(screenshotRoot(), "apps/site/public/screens", view.locale, view.theme);
  const capture = (page: Page, filename: string) => captureScreen(page, view, outDir, filename);

  await openCatalog(employeePage, view);
  await capture(employeePage, "catalog.png");

  await openResourceCard(employeePage, stand.devTeam);
  await capture(employeePage, "resource.png");

  await openRequestTimeline(adminPage, view, stand);
  await capture(adminPage, "request.png");

  await adminPage.goto(`/people/${stand.aliceMe.person.id}`);
  await expect(
    adminPage.getByRole("button", { name: t("offboarding.action.start") }),
  ).toBeVisible();
  await capture(adminPage, "person.png");

  const screens = [
    { page: employeePage, path: "/", title: t("myAccess.title"), filename: "my-access.png" },
    { page: adminPage, path: "/approvals", title: t("nav.approvals"), filename: "approvals.png" },
    { page: adminPage, path: "/drift", title: t("drift.title"), filename: "drift.png" },
  ];
  for (const { page, path, title, filename } of screens) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await capture(page, filename);
  }

  await adminPage.goto("/audit?objectType=access_grant");
  await expect(
    adminPage.getByRole("heading", { name: t("audit.title"), exact: true }),
  ).toBeVisible();
  for (const action of [t("audit.action.grantActivated"), t("audit.action.grantRevoked")]) {
    await expect(adminPage.getByRole("cell", { name: action, exact: true }).first()).toBeVisible();
  }
  await capture(adminPage, "audit.png");

  await adminPage.goto("/admin/setup?step=summary");
  await expect(
    adminPage.getByRole("heading", { name: t("setup.summary.title"), exact: true }),
  ).toBeVisible();
  await expect(adminPage.getByText(t("setup.summary.statusDone"), { exact: true })).toHaveCount(4);
  await capture(adminPage, "setup.png");
}

test("capture localized light and dark landing screenshots", async ({ browser }) => {
  test.setTimeout(600_000);
  let stand: StandFixture | undefined;

  for (const locale of SCREENSHOT_LOCALES) {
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
          await captureLanding(employeePage, adminPage, view, stand);
        } finally {
          await employeeContext.close();
          await adminContext.close();
        }
      });
    }
  }
});
