import { en, ja, ru, zh } from "@dopusk/i18n";
import { expect, test } from "@playwright/test";

const values = {
  name: "N".repeat(70),
  login: "L".repeat(70),
  email: "E".repeat(70),
  person: "P".repeat(70),
  candidate: "C".repeat(70),
  accountId: "I".repeat(70),
  skippedLogin: "S".repeat(70),
  skippedId: "K".repeat(70),
};

for (const width of [360, 1280]) {
  test(`${width}px people import wraps all account values`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript((fixture) => {
      const originalFetch = window.fetch.bind(window);
      const patchedFetch = async (...args: Parameters<typeof fetch>) => {
        const response = await originalFetch(...args);
        const input = args[0];
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!response.ok || !url.includes("/api/admin/people/import/")) return response;
        const skipped = [
          { externalId: "skipped", login: fixture.skippedLogin, reason: "disabled" },
          { externalId: fixture.skippedId, reason: "not_found" },
        ];
        const payload = url.includes("/preview")
          ? {
              system: "keycloak",
              snapshotAt: null,
              snapshotMissing: false,
              candidates: [
                {
                  externalId: "one",
                  fullName: fixture.name,
                  login: fixture.login,
                  email: fixture.email,
                  kind: "employee",
                  state: "create",
                },
                {
                  externalId: "two",
                  fullName: "Linked account",
                  kind: "guest",
                  state: "link",
                  person: { login: "person", fullName: fixture.person },
                },
                {
                  externalId: "three",
                  fullName: "Duplicate account",
                  kind: "employee",
                  state: "possible_duplicate",
                  candidate: { login: "candidate", fullName: fixture.candidate },
                },
                { externalId: fixture.accountId, login: null, kind: "service", state: "create" },
              ],
              skipped,
            }
          : { created: 2, linked: 0, skipped };
        return new Response(JSON.stringify(payload), {
          status: response.status,
          headers: response.headers,
        });
      };
      window.fetch = Object.assign(patchedFetch, window.fetch);
    }, values);
    await page.goto("/demo/#/people/import/keycloak");
    await page.getByRole("button", { name: en["demo.persona.admin"], exact: true }).click();
    await expect(page.getByRole("checkbox", { name: values.name })).toBeVisible();

    async function checkValues(expected: string[]) {
      const result = await page.evaluate((needles) => {
        const panel = Array.from(document.querySelectorAll<HTMLElement>("main .panel")).find(
          (item) => needles.some((needle) => item.textContent?.includes(needle)),
        );
        if (!panel) return { found: [], overflow: ["panel missing"] };
        const right = panel.getBoundingClientRect().right;
        const overflow: string[] = [];
        const found: string[] = [];
        const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const needle of needles) {
            if (!node.textContent?.includes(needle)) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            found.push(needle);
            if (range.getBoundingClientRect().right > right + 1) overflow.push(needle);
          }
        }
        const table = panel.querySelector<HTMLElement>(".tbl-scroll");
        if (table && table.scrollWidth > table.clientWidth + 1) overflow.push("table");
        if (document.documentElement.scrollWidth > document.documentElement.clientWidth)
          overflow.push("page");
        return { found, overflow };
      }, expected);
      expect(result.found.sort()).toEqual([...expected].sort());
      expect(result.overflow).toEqual([]);
    }

    await checkValues(Object.values(values));
    await page.getByRole("button", { name: "Import selected (2)" }).click();
    await expect(page.getByText(values.skippedLogin, { exact: false })).toBeVisible();
    await checkValues([values.skippedLogin, values.skippedId]);
  });
}

for (const language of [
  { locale: "en-US", catalog: en },
  { locale: "ru-RU", catalog: ru },
  { locale: "zh-CN", catalog: zh },
  { locale: "ja", catalog: ja },
]) {
  test.describe(language.locale, () => {
    test.use({ locale: language.locale });
    test("mobile import conflict is visible and can be retried", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 900 });
      await page.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        let attempts = 0;
        const patchedFetch = async (...args: Parameters<typeof fetch>) => {
          const input = args[0];
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/admin/people/import/apply")) {
            attempts += 1;
            return new Response(
              JSON.stringify(
                attempts === 1
                  ? { code: "conflict", message: "Fictional snapshot conflict" }
                  : { created: 40, linked: 0, skipped: [] },
              ),
              {
                status: attempts === 1 ? 409 : 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          const response = await originalFetch(...args);
          if (!response.ok || !url.includes("/api/admin/people/import/preview")) return response;
          return new Response(
            JSON.stringify({
              system: "keycloak",
              snapshotAt: null,
              snapshotMissing: false,
              candidates: Array.from({ length: 40 }, (_, index) => ({
                externalId: `account-${index}`,
                fullName: `Account ${index + 1}`,
                kind: "employee",
                state: "create",
              })),
              skipped: [],
            }),
            { status: response.status, headers: response.headers },
          );
        };
        window.fetch = Object.assign(patchedFetch, window.fetch);
      });
      await page.goto("/demo/#/people/import/keycloak");
      await page
        .getByRole("button", { name: language.catalog["demo.persona.admin"], exact: true })
        .click();
      const action = page.getByRole("button", {
        name: language.catalog["peopleImport.apply"].replace("{count}", "40"),
        exact: true,
      });
      await action.click();
      const alert = page.getByRole("alert");
      await expect(alert).toHaveText(language.catalog["peopleImport.conflictError"]);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(action).toBeEnabled();
      const last = page.getByRole("checkbox", { name: "Account 40", exact: true });
      await last.scrollIntoViewIfNeeded();
      const lastRow = await last.locator("xpath=ancestor::tr").boundingBox();
      const bar = await page.locator(".m-bar").boundingBox();
      expect(lastRow).not.toBeNull();
      expect(bar).not.toBeNull();
      if (!lastRow || !bar) throw new Error("Last row or action bar has no bounding box");
      expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(bar.y + 1);
      await action.click();
      await expect(
        page.getByRole("heading", { name: language.catalog["peopleImport.result"] }),
      ).toBeVisible();
    });
  });
}

for (const width of [360, 1280]) {
  test(`${width}px people import action stays accessible with 40 candidates`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      const patchedFetch = async (...args: Parameters<typeof fetch>) => {
        const response = await originalFetch(...args);
        const input = args[0];
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!response.ok || !url.includes("/api/admin/people/import/") || !url.includes("/preview"))
          return response;
        return new Response(
          JSON.stringify({
            system: "keycloak",
            snapshotAt: null,
            snapshotMissing: false,
            candidates: Array.from({ length: 40 }, (_, index) => ({
              externalId: `account-${index}`,
              fullName: `Account ${index + 1}`,
              kind: "employee",
              state: "create",
            })),
            skipped: [],
          }),
          { status: response.status, headers: response.headers },
        );
      };
      window.fetch = Object.assign(patchedFetch, window.fetch);
    });
    await page.goto("/demo/#/people/import/keycloak");
    await page.getByRole("button", { name: en["demo.persona.admin"], exact: true }).click();
    const last = page.getByRole("checkbox", { name: "Account 40", exact: true });
    await expect(last).toBeAttached();
    const action = page.getByRole("button", { name: "Import selected (40)", exact: true });
    await expect(action).toBeVisible();
    const initial = await action.boundingBox();
    expect(initial).not.toBeNull();
    if (!initial) throw new Error("Action has no bounding box");
    if (width === 360) {
      expect(initial.y).toBeGreaterThanOrEqual(0);
      expect(initial.y + initial.height).toBeLessThanOrEqual(900);
      await last.scrollIntoViewIfNeeded();
      const lastRow = await last.locator("xpath=ancestor::tr").boundingBox();
      const bar = await page.locator(".m-bar").boundingBox();
      expect(lastRow).not.toBeNull();
      expect(bar).not.toBeNull();
      if (!lastRow || !bar) throw new Error("Last row or action bar has no bounding box");
      expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(bar.y + 1);
      await last.uncheck();
      await expect(page.getByRole("button", { name: "Import selected (39)" })).toBeVisible();
    } else {
      expect(initial.y).toBeGreaterThan(900);
      const lastRow = await last.locator("xpath=ancestor::tr").boundingBox();
      expect(lastRow).not.toBeNull();
      if (!lastRow) throw new Error("Last row has no bounding box");
      expect(initial.y).toBeGreaterThan(lastRow.y + lastRow.height);
    }
  });
}
