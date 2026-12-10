import { createTranslator } from "@dopusk/i18n";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  apiJson,
  captureScreen,
  docsScreensDir,
  newStandContext,
  openCatalog,
  openCatalogCart,
  openRequestTimeline,
  openResourceCard,
  openSignIn,
  prepareStand,
  SCREENSHOT_LOCALES,
  type StandFixture,
  type StandView,
  signInInBrowser,
  THEMES,
  waitForPageSettled,
} from "./support";

const METRICS_BASELINE = new URLSearchParams({
  "baseline.requestToGrantDuration.medianMs": "180000",
  "baseline.approvalToGrantDuration.medianMs": "120000",
  "baseline.revocationDuration.expiryMedianMs": "120000",
  "baseline.revocationDuration.offboardingMedianMs": "240000",
  "baseline.manualStepsPerRequest": "3",
});

async function captureStand(
  browser: Browser,
  employeePage: Page,
  adminPage: Page,
  view: StandView,
  stand: StandFixture,
): Promise<void> {
  const t = createTranslator(view.locale);
  const outDir = docsScreensDir(view);
  const capture = (page: Page, filename: string) => captureScreen(page, view, outDir, filename);

  const visit = async (page: Page, path: string, title: string, filename: string) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await capture(page, filename);
  };

  await visit(employeePage, "/", t("myAccess.title"), "02-my-access.png");

  await openCatalog(employeePage, view);
  await openCatalogCart(employeePage, view, stand.releaseEditor);
  await expect(employeePage.locator("tbody .catalog-grp-row").first()).toBeVisible();
  await waitForPageSettled(employeePage);
  const viewport = employeePage.viewportSize();
  if (!viewport) throw new Error("Catalog cart capture requires a viewport");
  const height = await employeePage.evaluate(() =>
    Math.max(window.innerHeight, document.documentElement.scrollHeight),
  );
  await employeePage.setViewportSize({ ...viewport, height });
  await capture(employeePage, "03-catalog.png");
  await employeePage.setViewportSize(viewport);

  await employeePage.getByRole("button", { name: t("cart.nextStep") }).click();
  await expect(employeePage).toHaveURL(/\/requests\/new$/);
  await employeePage
    .locator("#request-justification")
    .fill(
      view.locale === "ru"
        ? "Нужен доступ к тестовой среде на время дежурства"
        : "Access to the test environment during the on-call rotation",
    );
  await capture(employeePage, "04-request-new.png");

  await employeePage.getByRole("button", { name: t("requestForm.reviewAction") }).click();
  await expect(employeePage).toHaveURL(/\/requests\/new\/review$/);
  await expect(
    employeePage.getByRole("button", { name: t("requestForm.sendRequest") }),
  ).toBeVisible();
  await capture(employeePage, "05-request-review.png");

  await visit(employeePage, "/requests?tab=all", t("requests.title"), "06-requests.png");
  await openRequestTimeline(adminPage, view, stand);
  await capture(adminPage, "07-request-detail.png");

  await visit(adminPage, "/approvals", t("nav.approvals"), "08-approvals.png");
  await visit(employeePage, "/people", t("people.title"), "09-people.png");
  await employeePage.goto(`/people/${stand.aliceMe.person.id}`);
  await expect(employeePage.getByRole("heading", { level: 1 })).toContainText(
    stand.aliceMe.person.fullName,
  );
  await capture(employeePage, "10-person-detail.png");

  await adminPage.goto(`/people/${stand.bobPerson.id}`);
  await expect(
    adminPage.getByRole("button", { name: t("offboarding.action.start") }),
  ).toBeVisible();
  await capture(adminPage, "11-person-offboarding.png");

  await openResourceCard(employeePage, stand.devTeam);
  await capture(employeePage, "12-resource-card.png");

  await adminPage.goto("/onboarding");
  await adminPage.locator("#onboarding-fullName").fill("Evan Example");
  await adminPage.locator("#onboarding-login").fill("evan.example");
  await adminPage.locator("#onboarding-email").fill("evan@example.com");
  await adminPage
    .locator("#onboarding-justification")
    .fill(
      view.locale === "ru"
        ? "Доступ к результатам тестового релиза"
        : "Access to the results of a test release",
    );
  await adminPage.getByRole("button", { name: t("onboarding.chooseInCatalog") }).click();
  await adminPage
    .locator(".li")
    .filter({ has: adminPage.getByText(stand.qaTeam.name, { exact: true }) })
    .getByRole("button", {
      name: t("catalog.addToRequestAria", { resource: stand.qaTeam.name }),
      exact: true,
    })
    .click();
  await adminPage.getByRole("button", { name: t("onboarding.catalogPanelDone") }).click();
  await expect(adminPage.getByRole("button", { name: t("onboarding.submitButton") })).toBeEnabled();
  await capture(adminPage, "13-onboarding.png");
  await visit(adminPage, "/audit", t("audit.title"), "14-audit.png");
  await visit(adminPage, "/drift", t("drift.title"), "15-drift.png");
  await visit(adminPage, "/catalog?tab=manage", t("catalogAdmin.title"), "16-catalog-admin.png");

  await adminPage.goto(`/admin/catalog/${stand.devTeam.id}`);
  await expect(adminPage.locator("main h1")).toBeVisible();
  await capture(adminPage, "17-catalog-admin-form.png");

  await visit(adminPage, "/admin/import", t("catalogImport.title"), "18-catalog-import.png");
  await visit(adminPage, "/admin/users", t("users.title"), "19-users-roles.png");
  await visit(adminPage, "/admin/systems", t("systems.title"), "20-systems.png");

  await adminPage.goto("/systems/keycloak");
  await expect(adminPage.locator("main h1")).toBeVisible();
  await capture(adminPage, "21-system-detail.png");

  await visit(adminPage, "/admin/settings", t("settings.title"), "22-settings.png");

  await adminPage.goto(`/admin/metrics?${METRICS_BASELINE}`);
  await expect(adminPage.getByRole("button", { name: t("metrics.downloadCsv") })).toBeVisible();
  await expect(adminPage.getByRole("spinbutton").first()).toHaveValue("180000");
  await capture(adminPage, "23-metrics.png");

  // Keep the session list stable when the capture is rerun on the same stand.
  await apiJson(employeePage, "POST", "/api/me/sessions/revoke-others");
  const secondSession = await newStandContext(browser, view);
  try {
    await signInInBrowser(await secondSession.newPage(), "alice", view);
  } finally {
    await secondSession.close();
  }

  await employeePage.goto("/");
  await expect(
    employeePage.getByRole("button", {
      name: t("shell.themeSwitch", { mode: t(`shell.themeShort.${view.theme}`) }),
    }),
  ).toBeVisible();
  await employeePage.getByRole("button", { name: t("shell.userMenuAria") }).click();
  const sessions = employeePage.getByRole("menuitem", { name: t("shell.sessions.title") });
  await expect(sessions).toBeVisible();
  await capture(employeePage, "24-profile.png");

  await sessions.click();
  await expect(employeePage.getByText(t("shell.sessions.current"), { exact: true })).toBeVisible();
  await expect(
    employeePage.getByRole("button", { name: t("shell.sessions.endOthers", { count: 1 }) }),
  ).toBeVisible();
  await capture(employeePage, "25-my-sessions.png");

  await adminPage.goto("/admin/setup?step=summary");
  await expect(adminPage.getByRole("heading", { name: t("setup.summary.title") })).toBeVisible();
  await capture(adminPage, "26-setup.png");
  await visit(adminPage, "/drift?tab=closed", t("drift.title"), "27-drift-closed.png");
  await visit(adminPage, "/drift?tab=runs", t("drift.title"), "28-drift-runs.png");
}

async function captureSignIn(browser: Browser, view: StandView): Promise<void> {
  const context = await newStandContext(browser, view);
  try {
    const page = await context.newPage();
    await openSignIn(page, view);
    await captureScreen(page, view, docsScreensDir(view), "01-login.png");
  } finally {
    await context.close();
  }
}

test("capture all stand screenshots for documentation", async ({ browser }) => {
  test.setTimeout(600_000);
  let stand: StandFixture | undefined;

  for (const locale of SCREENSHOT_LOCALES) {
    for (const theme of THEMES) {
      const view: StandView = { locale, theme };
      await test.step(`${locale} / ${theme}`, async () => {
        await captureSignIn(browser, view);
        const employeeContext = await newStandContext(browser, view);
        const adminContext = await newStandContext(browser, view);
        try {
          const employeePage = await employeeContext.newPage();
          const adminPage = await adminContext.newPage();
          await signInInBrowser(employeePage, "alice", view);
          await signInInBrowser(adminPage, "dopusk-admin", view);
          stand ??= await prepareStand(browser, { employeePage, adminPage }, view);
          await captureStand(browser, employeePage, adminPage, view, stand);
        } finally {
          await employeeContext.close();
          await adminContext.close();
        }
      });
    }
  }
});
