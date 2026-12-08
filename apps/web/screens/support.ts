import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdminUsersListResponse,
  CatalogDetail,
  CatalogItem,
  CatalogListResponse,
  DriftListResponse,
  MeResponse,
} from "@dopusk/contract";
import { createTranslator, type Locale } from "@dopusk/i18n";
import { type Browser, expect, type Page, test } from "@playwright/test";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const LOCALES: readonly Locale[] = ["en", "ru"];
export const THEMES = ["light", "dark"] as const;
const STAND_SSO_PROVIDER = "Keycloak";
const STAND_USER_PASSWORD = "test-user-password";
const ALICE_JUSTIFICATION = "Access to develop and maintain the team's services";
const BOB_JUSTIFICATION = "Access to the test environment to verify the release";

export function screenshotRoot(): string {
  const { screenshotRoot } = test.info().config.metadata;
  return typeof screenshotRoot === "string" ? resolve(screenshotRoot) : REPO_ROOT;
}

export interface StandView {
  locale: Locale;
  theme: (typeof THEMES)[number];
}

export function newStandContext(browser: Pick<Browser, "newContext">, view: StandView) {
  return browser.newContext({
    locale: view.locale === "ru" ? "ru-RU" : "en-US",
    colorScheme: view.theme,
  });
}

interface ApprovalQueueResponse {
  items: Array<{
    itemId: number;
    requestId: number;
    entitlement: { id: number; code: string };
    beneficiary: { id: number; login: string };
    justification: string;
    isOwn?: boolean;
  }>;
}

interface PeopleListResponse {
  items: Array<{ id: number; login: string; fullName: string }>;
}

interface TaskStatusResponse {
  status: "queued" | "running" | "done" | "failed";
}

export async function apiJson<T>(
  page: Page,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await page.request.fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    data: body,
  });
  if (!res.ok()) {
    const body = await res.json().catch(() => undefined);
    throw new Error(
      `${method} ${path} failed with HTTP ${res.status()} (${body?.code ?? "unknown"})`,
    );
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

async function waitForTask(page: Page, taskId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const task = await apiJson<TaskStatusResponse>(page, "GET", `/api/tasks/${taskId}`);
        return task.status;
      },
      { timeout: 60_000, intervals: [500] },
    )
    .toBe("done");
}

export async function openSignIn(page: Page, view: StandView): Promise<void> {
  const t = createTranslator(view.locale);
  await page.addInitScript(
    ({ origin, theme }) => {
      if (window.location.origin === origin) {
        window.localStorage.setItem("dopusk.theme", theme);
        window.localStorage.setItem("dopusk.themePreference", theme);
      }
    },
    { origin: test.info().project.use.baseURL, theme: view.theme },
  );

  await page.goto("/login");
  await expect(
    page.getByRole("button", { name: t("auth.signInProvider", { provider: STAND_SSO_PROVIDER }) }),
  ).toBeVisible();
}

export async function signInInBrowser(
  page: Page,
  username: string,
  view: StandView,
): Promise<void> {
  const t = createTranslator(view.locale);
  await openSignIn(page, view);
  const ssoButton = page.getByRole("button", {
    name: t("auth.signInProvider", { provider: STAND_SSO_PROVIDER }),
  });

  for (let attempt = 0; attempt <= 6; attempt += 1) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes("/api/auth/sign-in/social") && res.request().method() === "POST",
      ),
      attempt === 0
        ? ssoButton.click()
        : page.getByRole("button", { name: t("common.retry") }).click(),
    ]);

    if (response.status() !== 429) {
      expect(response.ok()).toBe(true);
      await page.waitForSelector("#kc-form-login");
      break;
    }

    const retryAfterSec = Number(response.headers()["x-retry-after"] ?? "10");
    const retryDeadline = Date.now() + Math.max(1, retryAfterSec) * 1000;
    await expect
      .poll(() => Date.now() >= retryDeadline, {
        timeout: Math.max(15_000, (retryAfterSec + 5) * 1000),
        intervals: [500],
      })
      .toBe(true);
  }

  await page.locator("#username").fill(username);
  await page.locator("#password").fill(STAND_USER_PASSWORD);
  await page.locator("#kc-login").click();

  // A profile created earlier may still hold another locale, so the first page can be in it.
  await expect(page.getByRole("complementary").getByRole("navigation")).toBeVisible({
    timeout: 20_000,
  });

  const me = await apiJson<MeResponse>(page, "GET", "/api/me");
  if (me.locale !== view.locale || me.theme !== view.theme) {
    await apiJson(page, "PATCH", "/api/me", {
      locale: view.locale,
      theme: view.theme,
      expectedPersonId: me.person.id,
    });
    await page.reload();
  }
  await expectScreenshotView(page, view);
}

async function expectScreenshotView(page: Page, view: StandView): Promise<void> {
  await expect(page.locator("html")).toHaveAttribute("lang", view.locale);
  await expect(page.locator("[data-theme]")).toHaveAttribute("data-theme", view.theme);
}

export async function waitForPageSettled(page: Page): Promise<void> {
  await expect(page.locator("[aria-busy='true'], .skel")).toHaveCount(0, { timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

export async function captureScreen(
  page: Page,
  view: StandView,
  directory: string,
  filename: string,
): Promise<void> {
  await expectScreenshotView(page, view);
  await waitForPageSettled(page);
  await page.mouse.move(0, 0);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, filename),
    fullPage: true,
  });
}

export function docsScreensDir(view: StandView): string {
  const root = resolve(screenshotRoot(), "docs/screens");
  // Both user guides link to the original Russian light screenshots.
  return view.locale === "ru" && view.theme === "light"
    ? root
    : resolve(root, view.locale, view.theme);
}

export async function openCatalog(page: Page, view: StandView) {
  const t = createTranslator(view.locale);
  await page.goto("/catalog");
  await expect(page.getByRole("heading", { name: t("catalog.title"), exact: true })).toBeVisible();
  await expect(page.locator("tbody .catalog-grp-row").first()).toBeVisible();
}

export async function openCatalogCart(page: Page, view: StandView, item: CatalogItem) {
  const t = createTranslator(view.locale);
  const row = page.getByRole("row").filter({
    has: page.getByText(`${item.system.name} · ${item.code}`, { exact: true }),
  });
  await row
    .getByRole("button", {
      name: t("catalog.addToRequestAria", { resource: item.name }),
      exact: true,
    })
    .click();
  await page.goto("/catalog?panel=cart");
  await expect(page.getByRole("button", { name: t("cart.nextStep") })).toBeVisible();
}

export async function openRequestTimeline(
  page: Page,
  view: StandView,
  { pendingRequestId, qaTeam }: StandFixture,
) {
  const t = createTranslator(view.locale);
  await page.goto(`/requests/${pendingRequestId}`);
  const stages = page.getByRole("list", { name: t("requests.timelineAria") }).first();
  const expand = page.getByRole("button", {
    name: t("requests.expandItem", { resource: qaTeam.name }),
  });
  await expect(stages.or(expand).first()).toBeVisible();
  if (await expand.isVisible()) await expand.click();
  await expect(stages).toBeVisible();
}

export async function openResourceCard(page: Page, resource: CatalogItem) {
  const detail = await apiJson<CatalogDetail>(page, "GET", `/api/catalog/${resource.id}`);
  await page.goto(`/catalog/${resource.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(resource.name);
  if (!detail.description) throw new Error(`Missing description for ${resource.code}`);
  await expect(page.getByText(detail.description, { exact: true })).toBeVisible();
}

export interface StandFixture {
  devTeam: CatalogItem;
  releaseEditor: CatalogItem;
  qaTeam: CatalogItem;
  aliceMe: MeResponse;
  bobPerson: { id: number; login: string; fullName: string };
  pendingRequestId: number;
}

export async function prepareStand(
  browser: Browser,
  pages: { employeePage: Page; adminPage: Page },
  view: StandView,
): Promise<StandFixture> {
  const { employeePage, adminPage } = pages;

  // Ensure bob and carol exist as people in dopusk.
  const peopleData = await apiJson<PeopleListResponse>(adminPage, "GET", "/api/people?limit=100");
  for (const login of ["bob", "carol"]) {
    if (!peopleData.items.some((p) => p.login === login)) {
      const ctx = await newStandContext(browser, view);
      try {
        const p = await ctx.newPage();
        await signInInBrowser(p, login, view);
      } finally {
        await ctx.close();
      }
    }
  }

  // Verify the connection so systems and setup have a real check result.
  const checkTask = await apiJson<{ taskId: string }>(
    adminPage,
    "POST",
    "/api/admin/systems/keycloak/check",
  );
  await waitForTask(adminPage, checkTask.taskId);

  const catalog = await apiJson<CatalogListResponse>(employeePage, "GET", "/api/catalog?limit=100");
  const devTeam = catalog.items.find((item) => item.code === "dev-team");
  const devTeamBackend = catalog.items.find((item) => item.code === "dev-team-backend");
  const releaseEditor = catalog.items.find((item) => item.code === "release-editor");
  const qaTeam = catalog.items.find((item) => item.code === "qa-team");
  if (!devTeam || !devTeamBackend || !releaseEditor || !qaTeam) {
    throw new Error("Missing sample catalog entries. Run bun run stand:seed before capture.");
  }

  // Ensure alice has active dev-team (perpetual) and dev-team-backend (timed) grants.
  const toRequestForAlice: Array<{ entitlementId: number; perpetual: boolean }> = [];
  if (!devTeam.mine && !devTeam.pendingItemId) {
    toRequestForAlice.push({ entitlementId: devTeam.id, perpetual: true });
  }
  if (!devTeamBackend.mine && !devTeamBackend.pendingItemId) {
    toRequestForAlice.push({ entitlementId: devTeamBackend.id, perpetual: false });
  }

  if (toRequestForAlice.length > 0) {
    const futureDate = new Date(Date.now() + 25 * 86_400_000).toISOString();
    await apiJson(employeePage, "POST", "/api/requests", {
      justification: ALICE_JUSTIFICATION,
      items: toRequestForAlice.map((entry) =>
        entry.perpetual
          ? { entitlementId: entry.entitlementId, perpetual: true }
          : { entitlementId: entry.entitlementId, perpetual: false, requestedUntil: futureDate },
      ),
    });
  }

  // Approve pending items for alice's dev-team and dev-team-backend via adminPage.
  const approvalsBefore = await apiJson<ApprovalQueueResponse>(
    adminPage,
    "GET",
    "/api/approvals?limit=100",
  );
  for (const item of approvalsBefore.items) {
    if (
      !item.isOwn &&
      item.beneficiary.login === "alice" &&
      (item.entitlement.code === "dev-team" || item.entitlement.code === "dev-team-backend")
    ) {
      await apiJson(adminPage, "POST", `/api/request-items/${item.itemId}/decision`, {
        decision: "approved",
      });
    }
  }

  await expect
    .poll(
      async () => {
        const grants = await apiJson<{
          items: Array<{ entitlement: { code: string }; status: string }>;
        }>(employeePage, "GET", "/api/grants/mine");
        const hasDev = grants.items.some(
          (g) => g.entitlement.code === "dev-team" && g.status === "active",
        );
        const hasBackend = grants.items.some(
          (g) => g.entitlement.code === "dev-team-backend" && g.status === "active",
        );
        return hasDev && hasBackend;
      },
      { timeout: 45_000, intervals: [1000] },
    )
    .toBe(true);

  // Reconcile after the grants are in Keycloak so the remaining differences are genuine.
  const refreshTask = await apiJson<{ taskId: string }>(
    adminPage,
    "POST",
    "/api/admin/systems/keycloak/refresh",
  );
  await waitForTask(adminPage, refreshTask.taskId);
  const closed = await apiJson<DriftListResponse>(adminPage, "GET", "/api/drift?open=false");
  if (closed.items.length === 0) {
    const open = await apiJson<DriftListResponse>(adminPage, "GET", "/api/drift?open=true");
    const carolExtra = open.items.find(
      (item) => item.kind === "extra" && item.person?.login === "carol" && !item.isOwnAccount,
    );
    if (carolExtra) {
      await apiJson(adminPage, "POST", `/api/drift/${carolExtra.id}/accept`);
    }
  }

  // Reconciliation skips administrator accounts, so promote Carol after recording her drift.
  const users = await apiJson<AdminUsersListResponse>(adminPage, "GET", "/api/admin/users?q=carol");
  const carol = users.items.find((user) => user.email.startsWith("carol@"));
  if (!carol) {
    throw new Error("Expected carol among the stand users");
  }
  if (carol.role !== "admin") {
    await apiJson(adminPage, "POST", `/api/admin/users/${carol.id}/grant-admin`);
  }

  // Ensure there is a pending request with the given justification in the approval queue.
  const currentApprovals = await apiJson<ApprovalQueueResponse>(
    adminPage,
    "GET",
    "/api/approvals?limit=100",
  );
  let pendingRequestId = currentApprovals.items.find(
    (item) =>
      !item.isOwn && item.beneficiary.login === "bob" && item.justification === BOB_JUSTIFICATION,
  )?.requestId;
  if (!pendingRequestId) {
    const bobCtx = await newStandContext(browser, view);
    try {
      const bobPage = await bobCtx.newPage();
      await signInInBrowser(bobPage, "bob", view);
      const createdReq = await apiJson<{ id: number }>(bobPage, "POST", "/api/requests", {
        justification: BOB_JUSTIFICATION,
        items: [
          { entitlementId: qaTeam.id, perpetual: true },
          {
            entitlementId: devTeamBackend.id,
            perpetual: false,
            requestedUntil: new Date(Date.now() + 14 * 86_400_000).toISOString(),
          },
        ],
      });
      pendingRequestId = createdReq.id;
    } finally {
      await bobCtx.close();
    }
  }

  const aliceMe = await apiJson<MeResponse>(employeePage, "GET", "/api/me");
  const allPeople = await apiJson<PeopleListResponse>(adminPage, "GET", "/api/people?limit=100");
  const bobPerson = allPeople.items.find((p) => p.login === "bob");
  if (!bobPerson) {
    throw new Error("Expected bob in people list");
  }

  return { devTeam, releaseEditor, qaTeam, aliceMe, bobPerson, pendingRequestId };
}
