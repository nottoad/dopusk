import { en, ja, type Locale, ru, SUPPORTED_LOCALES, type TranslationKey, zh } from "@dopusk/i18n";
import { expect, type Locator, type Page, test } from "@playwright/test";
import type { FileRouteTypes } from "../src/routeTree.gen";

// Each detail route uses a record served by the demo mock handlers.
const routes = {
  "/": "/",
  "/access": "/access",
  "/admin/catalog": "/catalog?tab=manage",
  "/admin/catalog/$id": "/admin/catalog/10",
  "/admin/catalog/new": "/admin/catalog/new",
  "/admin/import": "/admin/import",
  "/admin/metrics": "/admin/metrics",
  "/admin/recertification": "/admin/recertification",
  "/admin/settings": "/admin/settings",
  "/admin/setup": "/admin/setup",
  "/admin/systems": "/admin/systems",
  "/admin/users": "/admin/users",
  "/approvals": "/approvals",
  "/audit": "/audit",
  "/catalog": "/catalog",
  "/catalog/$id": "/catalog/10",
  "/drift": "/drift",
  "/onboarding": "/onboarding",
  "/people": "/people",
  "/people/$id": "/people/1",
  "/people/import": "/people/import",
  "/people/import/$system": "/people/import/keycloak",
  "/recertification": "/recertification",
  "/requests": "/requests",
  "/requests/$id": "/requests/214",
  "/requests/new": "/requests/new",
  "/requests/new/review": "/requests/new/review",
  "/service-identities": "/service-identities",
  "/systems/$code": "/systems/keycloak",
} satisfies Record<Exclude<FileRouteTypes["to"], "/__kit" | "/login">, string>;

// Screens that live in a tab of a route rather than in a route of their own.
const tabRoutes = {
  "/catalog?tab=applications": "/catalog?tab=applications",
} as const;

// Another record of a route listed above.
const recordRoutes = {
  "/people/$id": "/people/5",
  "/systems/$code": "/systems/office-vpn",
} as const;

// `openssl x509 -fingerprint -sha256` of the demo worker certificate.
const workerCertificateFingerprint =
  "B3:19:7F:43:C3:F3:C4:2F:7F:C9:2D:C5:28:00:FB:3A:1E:17:01:A4:AD:D6:D3:A0:FC:21:71:8D:5B:43:69:C6";

const CATALOGS: Record<Locale, Readonly<Record<TranslationKey, string>>> = { en, ru, zh, ja };
// The browser locale that selects each language before sign-in.
const BROWSER_LOCALES: Record<Locale, string> = {
  en: "en-US",
  ru: "ru-RU",
  zh: "zh-CN",
  ja: "ja",
};
// The panel marks a Chinese document with its script, so the browser picks Simplified glyphs (docs/UI.md).
const DOCUMENT_LANGUAGES: Record<Locale, string> = {
  en: "en",
  ru: "ru",
  zh: "zh-Hans",
  ja: "ja",
};
const LANGUAGE_NAME_KEYS: Record<Locale, TranslationKey> = {
  en: "shell.language.en",
  ru: "shell.language.ru",
  zh: "shell.language.zh",
  ja: "shell.language.ja",
};
const LANGUAGE_LABEL_KEYS: Record<Locale, TranslationKey> = {
  en: "settings.language.en",
  ru: "settings.language.ru",
  zh: "settings.language.zh",
  ja: "settings.language.ja",
};
const LANGUAGES = SUPPORTED_LOCALES.map((locale) => ({
  locale,
  browserLocale: BROWSER_LOCALES[locale],
  documentLanguage: DOCUMENT_LANGUAGES[locale],
  catalog: CATALOGS[locale],
}));

const checkedRoutes: string[] = [
  ...Object.values(routes),
  ...Object.values(tabRoutes),
  ...Object.values(recordRoutes),
];

async function openDemoPage(
  page: Page,
  path: string,
  width: number,
  catalog: Readonly<Record<TranslationKey, string>> = en,
  height = 900,
) {
  await page.setViewportSize({ width, height });
  await page.goto(`/demo/#${path}`);
  const persona = path === "/" ? catalog["demo.persona.employee"] : catalog["demo.persona.admin"];
  await page.getByRole("button", { name: persona, exact: true }).click();
  await expect(page).toHaveURL((url) => url.hash.split("?")[0] === `#${path.split("?")[0]}`);
  await expect(page.getByRole("main").getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

async function measureLayout(page: Page) {
  return page.evaluate(() => {
    const tolerance = 1;
    const pixels = (value: string) => Number.parseFloat(value) || 0;
    const result: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) {
      result.push(`Page is ${root.scrollWidth}px wide in a ${root.clientWidth}px viewport`);
    }

    const probe = document.createElement("div");
    probe.style.cssText = "position: absolute; visibility: hidden; width: var(--size-16)";
    document.body.append(probe);
    const panelInset = probe.getBoundingClientRect().width;
    probe.remove();

    const range = document.createRange();
    const panels = document.querySelectorAll<HTMLElement>("main .panel, main .card");
    for (const card of panels) {
      const bounds = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      if (!bounds.width || !bounds.height) continue;

      // Panel regions share the inset of the header and footer. The panel border itself
      // deliberately has no padding so dividers and tables can span its width.
      const inset = card.classList.contains("panel") ? panelInset : 0;
      const left = bounds.left + pixels(style.borderLeftWidth) + pixels(style.paddingLeft) + inset;
      const right =
        bounds.right - pixels(style.borderRightWidth) - pixels(style.paddingRight) - inset;
      const top = bounds.top + pixels(style.borderTopWidth) + pixels(style.paddingTop);
      const bottom = bounds.bottom - pixels(style.borderBottomWidth) - pixels(style.paddingBottom);
      const title = card.querySelector("h2, h3")?.textContent?.trim() || card.className;
      for (const header of card.querySelectorAll<HTMLTableCellElement>("th.act")) {
        const table = header.closest("table");
        if (!header.textContent?.trim() || !header.getBoundingClientRect().width || !table)
          continue;
        range.selectNodeContents(header);
        const headerStart = range.getBoundingClientRect().left;
        for (const row of table.tBodies[0]?.rows ?? []) {
          const cell = row.cells[header.cellIndex];
          const action = cell?.querySelector("button, a");
          const actionBounds = action?.getBoundingClientRect();
          if (!actionBounds?.width) continue;
          const difference = Math.abs(headerStart - actionBounds.left);
          if (difference > tolerance) {
            result.push(
              `${title} / ${header.textContent.trim()} starts ${difference.toFixed(1)}px from the first action`,
            );
          }
        }
      }

      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const label = node.textContent?.trim();
        const parent = node.parentElement;
        if (!label || !parent || getComputedStyle(parent).visibility !== "visible") continue;
        // Chromium lays out the hidden content of a closed <details>; only its summary is shown.
        const closedDetails = parent.closest("details:not([open])");
        const ownSummary = closedDetails?.querySelector(":scope > summary");
        if (closedDetails && !ownSummary?.contains(parent)) continue;
        const clips: { box: DOMRect; x: boolean; y: boolean }[] = [];
        let hidden = false;
        for (
          let element: HTMLElement | null = parent;
          element && element !== card;
          element = element.parentElement
        ) {
          const css = getComputedStyle(element);
          if (css.opacity === "0" || css.clip !== "auto" || css.clipPath !== "none") {
            hidden = true;
            break;
          }
          const x = css.overflowX !== "visible";
          const y = css.overflowY !== "visible";
          if (x || y) clips.push({ box: element.getBoundingClientRect(), x, y });
        }
        if (hidden) continue;

        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          let { left: x1, right: x2, top: y1, bottom: y2 } = rect;
          for (const { box, x, y } of clips) {
            if (x) {
              x1 = Math.max(x1, box.left);
              x2 = Math.min(x2, box.right);
            }
            if (y) {
              y1 = Math.max(y1, box.top);
              y2 = Math.min(y2, box.bottom);
            }
          }
          if (x2 <= x1 || y2 <= y1) continue;
          const outside = Math.max(left - x1, x2 - right, top - y1, y2 - bottom);
          if (outside > tolerance) {
            result.push(
              `${title} / ${label.slice(0, 100)} is ${outside.toFixed(1)}px outside the content box`,
            );
            break;
          }
        }
      }
    }
    return [...new Set(result)];
  });
}

const LONG_DATABASE_HOST = `c-${"a".repeat(63)}.rw.mdb.yandexcloud.net`;
const LONG_DATABASE_NAME = `orders_${"b".repeat(55)}`;
const LONG_DATABASE_RESOURCE = `Service${"W".repeat(90)}`;

interface GrantResponseControls {
  passwordCanOrder: boolean;
  includeOrdersGrant: boolean;
  advanceClock: (milliseconds: number) => void;
}

declare global {
  interface Window {
    __grantResponseControls?: GrantResponseControls;
  }
}

async function installLongDatabaseValues(page: Page) {
  await page.addInitScript(
    ({ host, database, resource }) => {
      const originalFetch = window.fetch.bind(window);
      const patchedFetch = async (...args: Parameters<typeof fetch>) => {
        const response = await originalFetch(...args);
        const input = args[0];
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (response.ok && url.includes("/api/grants/mine") && !url.includes("history=true")) {
          const payload = (await response.clone().json()) as {
            items?: Array<{
              id?: number;
              entitlement?: { name?: string };
              databaseConnection?: { host?: string; databases?: string[] };
            }>;
          };
          const target = payload.items?.find((item) => item.id === 119);
          if (target?.databaseConnection && target.entitlement) {
            target.entitlement.name = resource;
            target.databaseConnection.host = host;
            target.databaseConnection.databases = [database, `${database}_second`];
            return new Response(JSON.stringify(payload), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }
        }
        return response;
      };
      window.fetch = Object.assign(patchedFetch, window.fetch);
    },
    { host: LONG_DATABASE_HOST, database: LONG_DATABASE_NAME, resource: LONG_DATABASE_RESOURCE },
  );
}

async function installMutableGrantResponses(page: Page) {
  await page.addInitScript(() => {
    const nativeNow = Date.now.bind(Date);
    let clockOffset = 0;
    Date.now = () => nativeNow() + clockOffset;
    const controls: GrantResponseControls = {
      passwordCanOrder: true,
      includeOrdersGrant: true,
      advanceClock: (milliseconds) => {
        clockOffset += milliseconds;
      },
    };
    window.__grantResponseControls = controls;
    const originalFetch = window.fetch.bind(window);
    const patchedFetch = async (...args: Parameters<typeof fetch>) => {
      const response = await originalFetch(...args);
      const input = args[0];
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (response.ok && url.includes("/api/grants/mine") && !url.includes("history=true")) {
        const payload = (await response.clone().json()) as {
          items?: Array<{
            id?: number;
            databaseConnection?: {
              auth?: { method?: string; canOrder?: boolean; cannotOrderReason?: string };
            };
          }>;
        };
        if (payload.items) {
          if (!controls.includeOrdersGrant) {
            payload.items = payload.items.filter((item) => item.id !== 119);
          }
          for (const item of payload.items) {
            if (item.id === 120 && item.databaseConnection?.auth?.method === "password") {
              const auth = item.databaseConnection.auth;
              auth.canOrder = controls.passwordCanOrder;
              if (controls.passwordCanOrder) delete auth.cannotOrderReason;
              else auth.cannotOrderReason = "password_reissue_off";
            }
          }
          return new Response(JSON.stringify(payload), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
      }
      return response;
    };
    window.fetch = Object.assign(patchedFetch, window.fetch);
  });
}

async function updateGrantsInBackground(
  page: Page,
  changes: Partial<Pick<GrantResponseControls, "passwordCanOrder" | "includeOrdersGrant">>,
) {
  await page.evaluate((next) => {
    const controls = window.__grantResponseControls;
    if (!controls) throw new Error("Grant response controls are not installed");
    Object.assign(controls, next);
    controls.advanceClock(31_000);
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  }, changes);
}

function databaseRow(page: Page, resourceName: string) {
  return page
    .locator("main table.tbl tbody tr:not(.grp-row)")
    .filter({ hasText: resourceName })
    .first();
}

function connectTrigger(
  page: Page,
  resourceName: string,
  catalog: Readonly<Record<TranslationKey, string>>,
) {
  return page.getByRole("button", {
    name: catalog["myAccess.connection.openAria"].replace("{resource}", resourceName),
  });
}

async function measureDatabaseRowGeometry(page: Page, resourceName: string) {
  return databaseRow(page, resourceName).evaluate((row) => {
    const table = row.closest("table");
    if (!table) throw new Error("Database row is not inside a table");
    const rows = [...table.querySelectorAll("tbody tr:not(.grp-row)")];
    const index = rows.indexOf(row);
    const next = index >= 0 ? rows[index + 1] : undefined;
    return {
      rowHeight: row.getBoundingClientRect().height,
      nextTop: next ? next.getBoundingClientRect().top + window.scrollY : null,
      hasDetails: row.querySelector("td.col-main details") !== null,
    };
  });
}

async function measureDialogOverflow(page: Page) {
  return page.evaluate(() => {
    const table = document.querySelector("main table.tbl");
    const dialog = document.querySelector('[role="dialog"]');
    const surfaces = [document.documentElement, table, dialog].filter(
      (surface): surface is Element => surface !== null,
    );
    return surfaces
      .filter((surface) => surface.scrollWidth > surface.clientWidth + 1)
      .map(
        (surface) =>
          `${surface.tagName.toLowerCase()}: ${surface.scrollWidth}px wide in ${surface.clientWidth}px`,
      );
  });
}

async function measureDialogTelemetry(page: Page) {
  return page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    if (!dialog) throw new Error("No open dialog");
    const box = dialog.getBoundingClientRect();
    const targets = [...dialog.querySelectorAll<HTMLElement>("button, a[href], label.opt")].map(
      (target) => {
        const bounds = target.getBoundingClientRect();
        return {
          label: target.textContent?.trim() || target.getAttribute("aria-label") || target.tagName,
          height: bounds.height,
          width: bounds.width,
        };
      },
    );
    const labels = [...dialog.querySelectorAll<HTMLElement>(".opt > span")].map((label) => ({
      text: label.textContent ?? "",
      clipped: label.scrollWidth > label.clientWidth + 1,
    }));
    const clippedValues = [...dialog.querySelectorAll<HTMLElement>("dd, code, .opt > span")]
      .filter((element) => element.scrollWidth > element.clientWidth + 1)
      .map((element) => element.textContent?.slice(0, 60) ?? "");
    return {
      box: {
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollable: dialog.scrollHeight > dialog.clientHeight,
      overflowY: getComputedStyle(dialog).overflowY,
      targets,
      labels,
      clippedValues,
    };
  });
}

async function expectMobileBottomSheet(page: Page, dialog: Locator) {
  const telemetry = await measureDialogTelemetry(page);
  expect(Math.abs(telemetry.box.bottom - telemetry.viewport.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(telemetry.box.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(telemetry.box.width - telemetry.viewport.width)).toBeLessThanOrEqual(1);
  expect(telemetry.overflowY).toBe("auto");
  expect(telemetry.targets.length).toBeGreaterThan(0);
  for (const target of telemetry.targets) {
    expect(target.height, `Touch target height ${target.label}`).toBeGreaterThanOrEqual(44);
    expect(target.width, `Touch target width ${target.label}`).toBeGreaterThanOrEqual(44);
  }
  for (const label of telemetry.labels) {
    expect(label.clipped, `Clipped option label ${label.text}`).toBe(false);
  }
  expect(telemetry.clippedValues).toEqual([]);
  const lastButton = dialog.locator("button").last();
  await lastButton.scrollIntoViewIfNeeded();
  await expect(lastButton).toBeVisible();
  const box = await lastButton.boundingBox();
  expect(box, "Last button bounds").not.toBeNull();
  if (!box) return;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(telemetry.viewport.height + 1);
  return telemetry;
}

function measureDialogFooter(dialog: Locator) {
  return dialog.locator(".dialog-actions").evaluate((footer) => {
    const tolerance = 1;
    const buttons = [...footer.querySelectorAll<HTMLElement>(".btn")];
    const [lead, ...rest] = buttons.map((button) => ({
      label: button.textContent?.trim() || button.className,
      box: button.getBoundingClientRect(),
    }));
    if (!lead || rest.length === 0) return ["Dialog footer has fewer than two buttons"];
    return rest.flatMap(({ label, box }) => {
      const metrics = [
        ["top", box.top - lead.box.top],
        ["bottom", box.bottom - lead.box.bottom],
        ["height", box.height - lead.box.height],
      ] as const;
      const offsets = metrics.filter(([, offset]) => Math.abs(offset) > tolerance);
      return offsets.length
        ? [
            `${label}: ${offsets.map(([name, offset]) => `${name} ${offset > 0 ? "+" : ""}${offset}px`).join(", ")} from the first button`,
          ]
        : [];
    });
  });
}

async function measureSummaryGeometry(page: Page, width: number) {
  const summary = page.locator("main .page-head .summary").first();
  if ((await summary.count()) === 0) return;
  const metrics = await summary.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      rowWidth: element.parentElement?.clientWidth ?? 0,
    };
  });
  const expectedWidth = width >= 1024 ? 360 : metrics.rowWidth;
  const expectedHeight = width < 768 ? 99 : width < 1024 ? 107 : 106;
  expect(Math.abs(metrics.width - expectedWidth), "summary width").toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.height - expectedHeight), "summary height").toBeLessThanOrEqual(1);
}

// Every panel route of the demo in one language: nothing leaves its card and the page does not scroll sideways.
function registerRouteChecks(language: (typeof LANGUAGES)[number]) {
  const { catalog } = language;
  for (const width of [360, 768, 1280]) {
    for (const path of checkedRoutes) {
      if (width === 768 && path !== "/admin/settings") continue;
      test(`${width}px ${path}`, async ({ page }) => {
        await openDemoPage(page, path, width, catalog);
        await measureSummaryGeometry(page, width);
        if (path === "/admin/settings") {
          await expect(
            page.getByRole("button", { name: catalog["settings.telemetry.preview"] }),
          ).toBeVisible();
          await expect(
            page.getByRole("heading", { name: catalog["hierarchy.levels.title"] }),
          ).toBeVisible();
        }
        expect(await measureLayout(page)).toEqual([]);
        if (path === "/admin/settings") {
          await page.getByRole("button", { name: catalog["settings.telemetry.preview"] }).click();
          const dialog = page.getByRole("dialog", {
            name: catalog["settings.telemetry.preview"],
          });
          await expect(
            dialog.getByText(catalog["settings.telemetry.report.version"]),
          ).toBeVisible();
          const pre = dialog.locator("pre");
          await expect(pre).toHaveText(/\n {2}"schema":/);
          const overflow = await dialog.evaluate((panel) => {
            const surfaces = [
              document.documentElement,
              panel,
              ...panel.querySelectorAll(".pnl-b, pre"),
            ];
            return surfaces.filter((surface) => surface.scrollWidth > surface.clientWidth + 1)
              .length;
          });
          expect(overflow, "Usage report has no horizontal overflow").toBe(0);
        }
      });
    }
  }
}

// The setup wizard of a panel system lives inside /admin/systems and has no route of its own.
for (const width of [360, 768, 1280]) {
  test(`${width}px /admin/systems panel system wizard keeps every step inside its panel`, async ({
    page,
  }) => {
    await openDemoPage(page, "/admin/systems", width);
    await page.getByRole("button", { name: en["panelSystems.connect"], exact: true }).click();
    const stepTitle = (step: "type" | "connection" | "scope" | "check" | "enable") =>
      page.getByRole("heading", { name: en[`panelSystems.step.${step}`], exact: true });
    const next = page.getByRole("button", { name: en["panelSystems.btn.next"], exact: true });
    await expect(stepTitle("type")).toBeVisible();
    expect(await measureLayout(page)).toEqual([]);
    for (const step of ["connection", "scope"] as const) {
      await next.click();
      await expect(stepTitle(step)).toBeVisible();
      expect(await measureLayout(page)).toEqual([]);
    }
    await page.getByRole("button", { name: en["panelSystems.btn.check"], exact: true }).click();
    await expect(stepTitle("check")).toBeVisible();
    await expect(next).toBeEnabled({ timeout: 15_000 });
    expect(await measureLayout(page)).toEqual([]);
    await next.click();
    await expect(stepTitle("enable")).toBeVisible();
    await expect(
      page.getByRole("button", { name: en["panelSystems.btn.enable"], exact: true }),
    ).toBeEnabled();
    expect(await measureLayout(page)).toEqual([]);
  });
}

// The VPN system carries PEM certificates: a rotation bundle, a client certificate and a CA certificate.
// From 1360px the card sits in the 320px sidebar column; below that it spans the page.
for (const width of [360, 1280, 1440]) {
  test(`${width}px /systems/office-vpn certificate values stay compact on the Connection card`, async ({
    page,
  }) => {
    await openDemoPage(page, "/systems/office-vpn", width);
    const card = page.locator("main .panel").filter({
      has: page.getByRole("heading", { name: en["systemDetail.connection.title"] }),
    });
    await expect(card.getByText("dopusk-worker.example.com")).toBeVisible();
    await expect(card.getByText(workerCertificateFingerprint)).toBeVisible();

    // Each subject of the four certificates wraps inside a narrower box instead of leaving the card.
    const wraps = await card.locator(".pem-subject").evaluateAll((subjects) =>
      subjects.map((subject) => {
        const element = subject as HTMLElement;
        element.style.width = "var(--size-80)";
        const fits = element.scrollWidth <= element.clientWidth + 1;
        element.style.width = "";
        return fits;
      }),
    );
    expect(wraps).toEqual([true, true, true, true]);

    // The certificate text stays collapsed until requested.
    expect(await card.locator("pre:visible").count()).toBe(0);
    expect(await measureLayout(page)).toEqual([]);

    if (width < 768) {
      // A touch target of at least 44px, all of it the disclosure itself.
      const summaries = card.locator("summary");
      expect(await summaries.count()).toBe(3);
      for (const summary of await summaries.all()) {
        await summary.scrollIntoViewIfNeeded();
        const target = await summary.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const bottom = document.elementFromPoint(box.left + box.width / 2, box.bottom - 1);
          return { height: box.height, whole: bottom === node };
        });
        expect(target.height).toBeGreaterThanOrEqual(44);
        expect(target.whole).toBe(true);
      }
    }

    for (const summary of await card.locator("summary").all()) await summary.click();
    expect(await card.locator("pre:visible").count()).toBe(3);
    expect(await measureLayout(page)).toEqual([]);
  });
}

for (const [width, titleLength] of [
  [768, 4032],
  [1024, 4032],
  [1280, 8064],
] as const) {
  test(`${width}px /people long title keeps primary name visible`, async ({ page }) => {
    const segment = "Platform Operations and Incident Response ";
    const longTitle = segment.repeat(Math.ceil(titleLength / segment.length)).slice(0, titleLength);
    await page.addInitScript((title: string) => {
      const originalFetch = window.fetch.bind(window);
      const patchedFetch = async (...args: Parameters<typeof fetch>) => {
        const response = await originalFetch(...args);
        const input = args[0];
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (response.ok && url.includes("/api/people") && !url.includes("/api/people/")) {
          const payload = (await response.clone().json()) as {
            items?: Array<{ id?: number; title?: string | null }>;
          };
          const target = payload.items?.find((item) => item.id === 1);
          if (target) target.title = title;
          return new Response(JSON.stringify(payload), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
        return response;
      };
      window.fetch = Object.assign(patchedFetch, window.fetch);
    }, longTitle);

    await openDemoPage(page, "/people", width);
    const longTitleRow = page
      .locator("main table.tbl tbody tr:not(.grp-row)")
      .filter({ hasText: longTitle });
    await expect(
      longTitleRow,
      "The /people list shows a visible row with the substituted long title",
    ).toBeVisible();
    expect(await measureLayout(page)).toEqual([]);

    const metrics = await longTitleRow.evaluate((row) => {
      const probe = document.createElement("div");
      probe.style.cssText =
        "position: absolute; visibility: hidden; width: var(--table-primary-min-width)";
      document.body.append(probe);
      const primaryMinWidth = probe.getBoundingClientRect().width;
      probe.remove();

      const primaryWrapper = row.querySelector<HTMLElement>("td > :first-child");
      const label = row.querySelector<HTMLElement>(".entity-link-label");
      return {
        primaryMinWidth,
        primaryWidth: primaryWrapper?.getBoundingClientRect().width ?? 0,
        labelWidth: label?.getBoundingClientRect().width ?? 0,
        labelScrollWidth: label?.scrollWidth ?? 0,
        labelClientWidth: label?.clientWidth ?? 0,
      };
    });

    expect(metrics.primaryWidth).toBeGreaterThanOrEqual(metrics.primaryMinWidth - 1);
    expect(metrics.labelWidth).toBeGreaterThan(0);
    expect(metrics.labelScrollWidth).toBeLessThanOrEqual(metrics.labelClientWidth + 1);
  });
}

interface RectSnapshot {
  left: number;
  right: number;
  width: number;
  top: number;
  height: number;
}

function expectRectsClose(
  actual: readonly RectSnapshot[],
  expected: readonly RectSnapshot[],
  label: string,
) {
  expect(actual.length, `${label}: element count`).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const b = expected[i];
    if (!a || !b) continue;
    for (const key of ["left", "right", "width", "top", "height"] as const) {
      expect(Math.abs(a[key] - b[key]), `${label} [${i}].${key}`).toBeLessThanOrEqual(1);
    }
  }
}

async function measureCatalogStabilityTargets(page: Page) {
  return page.evaluate(() => {
    const toRect = (el: Element): RectSnapshot => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left + window.scrollX,
        right: r.right + window.scrollX,
        width: r.width,
        top: r.top + window.scrollY,
        height: r.height,
      };
    };
    const headers = [...document.querySelectorAll("main table.tbl thead th")].map(toRect);
    const headerButton = document.querySelector("main .page-head .ph-acts button");
    const summary = document.querySelector("main .page-head .summary");
    return {
      headers,
      headerButton: headerButton ? [toRect(headerButton)] : [],
      summary: summary ? [toRect(summary)] : [],
    };
  });
}

async function measurePickerRowTargets(row: Locator) {
  return row.evaluate((el) => {
    const toRect = (node: Element): RectSnapshot => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, top: r.top, height: r.height };
    };
    const content = el.querySelector(":scope > div");
    const button = el.querySelector(":scope > button");
    return {
      content: content ? [toRect(content)] : [],
      button: button ? [toRect(button)] : [],
    };
  });
}

async function findFirstAddRowIndex(page: Page, addLabel: string) {
  return page.evaluate((label) => {
    const rows = [...document.querySelectorAll("main table.tbl tbody tr:not(.grp-row)")];
    return rows.findIndex((row) =>
      [...row.querySelectorAll("td.act button")].some((btn) => btn.textContent?.includes(label)),
    );
  }, addLabel);
}

// The controls of the block must fit their box: nothing scrolls sideways and no control leaves it.
function measureControlOverflow(scope: Locator) {
  return scope.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const controls = [...element.querySelectorAll("button")];
    const outside = controls.filter((control) => {
      const bounds = control.getBoundingClientRect();
      return bounds.width > 0 && (bounds.left < box.left - 1 || bounds.right > box.right + 1);
    }).length;
    return { scroll: element.scrollWidth > element.clientWidth + 1, outside };
  });
}

for (const language of LANGUAGES) {
  const { catalog } = language;
  const russian = language.locale === "ru";
  const names = SUPPORTED_LOCALES.map((locale) => catalog[LANGUAGE_NAME_KEYS[locale]]);
  const currentName = catalog[LANGUAGE_NAME_KEYS[language.locale]];

  test.describe(language.locale, () => {
    test.use({ locale: language.browserLocale });

    registerRouteChecks(language);

    test("/access How to connect opens on every viewport, keeps rows still, handles long values and hands off to password", async ({
      page,
    }) => {
      await installLongDatabaseValues(page);
      await openDemoPage(page, "/access", 360, catalog, 900);
      for (const [width, height] of [
        [360, 900],
        [390, 844],
        [768, 900],
        [1280, 900],
      ] as const) {
        await page.setViewportSize({ width, height });
        const trigger = connectTrigger(page, LONG_DATABASE_RESOURCE, catalog);
        await trigger.scrollIntoViewIfNeeded();
        const baseline = await measureDatabaseRowGeometry(page, LONG_DATABASE_RESOURCE);
        expect(baseline.hasDetails).toBe(false);
        expect(baseline.rowHeight).toBeGreaterThan(0);
        expect(baseline.nextTop).not.toBeNull();

        await trigger.click();
        const dialog = page.getByRole("dialog", { name: catalog["myAccess.connection.title"] });
        await expect(dialog).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(1);
        await expect(dialog.getByText(LONG_DATABASE_RESOURCE, { exact: true })).toBeVisible();
        await expect(dialog.getByText(LONG_DATABASE_HOST, { exact: true }).first()).toBeVisible();
        await expect(dialog.getByText(LONG_DATABASE_NAME, { exact: true }).first()).toBeVisible();

        const opened = await measureDatabaseRowGeometry(page, LONG_DATABASE_RESOURCE);
        expect(opened.hasDetails).toBe(false);
        expect(Math.abs(opened.rowHeight - baseline.rowHeight)).toBeLessThanOrEqual(1);
        expect(Math.abs((opened.nextTop ?? 0) - (baseline.nextTop ?? 0))).toBeLessThanOrEqual(1);
        expect(await measureDialogOverflow(page)).toEqual([]);

        const dialogBox = await dialog.boundingBox();
        expect(dialogBox, "Dialog bounds").not.toBeNull();
        if (dialogBox && width >= 768) {
          expect(Math.abs(dialogBox.width - 480)).toBeLessThanOrEqual(1);
        }
        if (width <= 767) {
          await expectMobileBottomSheet(page, dialog);
        }

        await dialog.getByRole("button", { name: catalog["common.close"], exact: true }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(trigger).toBeFocused();

        const archiveTrigger = connectTrigger(page, "Archive read-only", catalog);
        await archiveTrigger.scrollIntoViewIfNeeded();
        await archiveTrigger.click();
        const connectionDialog = page.getByRole("dialog", {
          name: catalog["myAccess.connection.title"],
        });
        await expect(connectionDialog).toBeVisible();
        await connectionDialog
          .getByRole("button", { name: catalog["myAccess.databasePassword.title"], exact: true })
          .click();
        const passwordDialog = page.getByRole("dialog", {
          name: catalog["myAccess.databasePassword.title"],
        });
        await expect(passwordDialog).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(1);
        const cancel = passwordDialog.getByRole("button", {
          name: catalog["common.cancel"],
          exact: true,
        });
        await expect(cancel).toBeFocused();
        if (width <= 767) {
          await expectMobileBottomSheet(page, passwordDialog);
        }
        await cancel.click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(archiveTrigger).toBeFocused();
      }

      await page.setViewportSize({ width: 390, height: 844 });
      const trigger = connectTrigger(page, LONG_DATABASE_RESOURCE, catalog);
      await trigger.scrollIntoViewIfNeeded();
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: catalog["myAccess.connection.title"] });
      await expect(dialog).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(1);
      await expect(page.locator(".database-connection-body")).toBeFocused();

      const focusInsideDialog = () =>
        page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
      for (let index = 0; index < 6; index += 1) {
        await page.keyboard.press("Tab");
        await expect.poll(focusInsideDialog, { message: "Tab stays inside the dialog" }).toBe(true);
      }
      for (let index = 0; index < 6; index += 1) {
        await page.keyboard.press("Shift+Tab");
        await expect
          .poll(focusInsideDialog, { message: "Shift+Tab stays inside the dialog" })
          .toBe(true);
      }

      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await page.mouse.click(5, 5);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await page.keyboard.press("Space");
      await expect(dialog).toBeVisible();
      await page.evaluate(() => {
        window.history.pushState(null, "", window.location.href);
      });
      await page.evaluate(() => window.history.back());
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await trigger.click();
      await expect(dialog).toBeVisible();
      await page.evaluate((historyLabel) => {
        const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((element) =>
          (element.textContent ?? "").includes(historyLabel),
        );
        tab?.click();
      }, catalog["myAccess.tabs.history"]);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const search = page.getByRole("searchbox", { name: catalog["myAccess.searchAria"] });
      await expect(search).toBeFocused();
    });

    test("/access How to connect restores focus inside the dialog when Get password becomes disabled", async ({
      page,
    }) => {
      await installMutableGrantResponses(page);
      await openDemoPage(page, "/access", 390, catalog, 844);
      const archiveTrigger = connectTrigger(page, "Archive read-only", catalog);
      await archiveTrigger.click();
      const dialog = page.getByRole("dialog", { name: catalog["myAccess.connection.title"] });
      await expect(dialog).toBeVisible();
      const getPassword = dialog.getByRole("button", {
        name: catalog["myAccess.databasePassword.title"],
        exact: true,
      });
      await expect(getPassword).toBeEnabled();
      await getPassword.focus();
      await expect(getPassword).toBeFocused();

      await updateGrantsInBackground(page, { passwordCanOrder: false });

      await expect(getPassword).toBeDisabled();
      await expect(
        dialog.getByText(catalog["reason.auth.password_reissue_off"], { exact: true }),
      ).toBeVisible();
      expect(await measureDialogOverflow(page)).toEqual([]);
      await expect(dialog.locator(".database-connection-body")).toBeFocused();
      expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("BODY");
    });

    test("/access How to connect closes when the grant disappears and stays closed when it returns", async ({
      page,
    }) => {
      await installMutableGrantResponses(page);
      await openDemoPage(page, "/access", 390, catalog, 844);
      const trigger = connectTrigger(page, "Orders read-only", catalog);
      await trigger.click();
      await expect(
        page.getByRole("dialog", { name: catalog["myAccess.connection.title"] }),
      ).toBeVisible();

      await updateGrantsInBackground(page, { includeOrdersGrant: false });

      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(connectTrigger(page, "Orders read-only", catalog)).toHaveCount(0);
      await expect(
        page.getByRole("searchbox", { name: catalog["myAccess.searchAria"] }),
      ).toBeFocused();

      await updateGrantsInBackground(page, { includeOrdersGrant: true });

      await expect(trigger).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    for (const width of [1024, 1280]) {
      test(`${width}px sidebar opens the language menu with every language inside the viewport`, async ({
        page,
      }) => {
        await openDemoPage(page, "/", width, catalog);
        await expect(page.locator("html")).toHaveAttribute("lang", language.documentLanguage);

        const foot = page.locator("aside.app-side .side-foot");
        expect(await measureControlOverflow(foot)).toEqual({ scroll: false, outside: 0 });
        const languageButton = foot.locator("button[aria-haspopup]");
        await expect(languageButton).toHaveText(currentName);

        await languageButton.click();
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem")).toHaveText(names);
        const box = await menu.boundingBox();
        if (!box) throw new Error("Language menu has no bounds");
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      });
    }

    test("360px drawer lists every language as pills inside the drawer", async ({ page }) => {
      await openDemoPage(page, "/", 360, catalog);
      await page.locator("header.app-top .app-menu-btn").click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();

      const foot = drawer.locator(".side-foot");
      await expect(foot.locator(".pill")).toHaveText(names);
      await expect(foot.locator(".pill[aria-pressed=true]")).toHaveText(currentName);
      expect(await measureControlOverflow(foot)).toEqual({ scroll: false, outside: 0 });
    });

    test("360px settings offer every default language inside the viewport", async ({ page }) => {
      await openDemoPage(page, "/admin/settings", 360, catalog);
      const trigger = page.locator('main [role="combobox"][id$="-language"]');
      await trigger.click();
      const listbox = page.getByRole("listbox");
      await expect(listbox).toBeVisible();
      const options = listbox.getByRole("option");
      await expect(options).toHaveText(
        SUPPORTED_LOCALES.map((locale) => catalog[LANGUAGE_LABEL_KEYS[locale]]),
      );
      const box = await listbox.boundingBox();
      if (!box) throw new Error("Language list has no bounds");
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(360);
      expect(
        await options.evaluateAll(
          (items) => items.filter((item) => item.scrollWidth > item.clientWidth + 1).length,
        ),
      ).toBe(0);
    });

    test("1280px /catalog adding and removing item keeps table columns and header stable", async ({
      page,
    }) => {
      await openDemoPage(page, "/catalog", 1280, catalog);
      const firstAdd = page
        .locator("main table.tbl tbody tr:not(.grp-row) td.act button")
        .filter({ hasText: catalog["catalog.addBtn"] })
        .first();
      await expect(firstAdd).toBeVisible();
      const rowIndex = await findFirstAddRowIndex(page, catalog["catalog.addBtn"]);
      expect(rowIndex).toBeGreaterThanOrEqual(0);
      const rowButton = page
        .locator("main table.tbl tbody tr:not(.grp-row)")
        .nth(rowIndex)
        .locator("td.act button");
      const headerButton = page.locator("main .page-head .ph-acts button");

      const baseline = await measureCatalogStabilityTargets(page);
      expect(baseline.headers.length).toBeGreaterThan(0);
      expect(baseline.headerButton.length).toBe(1);

      await rowButton.click();
      await expect(rowButton).toContainText(catalog["catalog.inRequestBtn"]);
      await expect(headerButton).toHaveText(catalog["catalog.openCart"].replace("{count}", "1"));

      const afterAdd = await measureCatalogStabilityTargets(page);
      expectRectsClose(afterAdd.headers, baseline.headers, "columns after add");
      expectRectsClose(afterAdd.headerButton, baseline.headerButton, "header button after add");
      expectRectsClose(afterAdd.summary, baseline.summary, "header summary after add");
      expect(await measureLayout(page)).toEqual([]);

      await rowButton.click();
      await expect(rowButton).toContainText(catalog["catalog.addBtn"]);
      await expect(headerButton).toHaveText(catalog["catalog.openCartEmpty"]);

      const afterRemove = await measureCatalogStabilityTargets(page);
      expectRectsClose(afterRemove.headers, baseline.headers, "columns after remove");
      expectRectsClose(
        afterRemove.headerButton,
        baseline.headerButton,
        "header button after remove",
      );
      expectRectsClose(afterRemove.summary, baseline.summary, "header summary after remove");
    });

    test("1280px /onboarding picker adding and removing item keeps row layout stable", async ({
      page,
    }) => {
      await openDemoPage(page, "/onboarding", 1280, catalog);
      await page
        .getByRole("button", { name: catalog["onboarding.chooseInCatalog"], exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: catalog["onboarding.catalogPanelTitle"] });
      await expect(dialog).toBeVisible();

      const pickerRow = dialog.locator(".li").first();
      await expect(pickerRow).toBeVisible();
      const rowButton = pickerRow.locator(":scope > button");
      await expect(rowButton).toContainText(catalog["catalog.addBtn"]);

      const baseline = await measurePickerRowTargets(pickerRow);
      expect(baseline.content.length).toBe(1);
      expect(baseline.button.length).toBe(1);

      await rowButton.click();
      await expect(rowButton).toContainText(catalog["catalog.inRequestBtn"]);

      const afterAdd = await measurePickerRowTargets(pickerRow);
      expectRectsClose(afterAdd.content, baseline.content, "picker content after add");
      expectRectsClose(afterAdd.button, baseline.button, "picker button after add");

      await rowButton.click();
      await expect(rowButton).toContainText(catalog["catalog.addBtn"]);

      const afterRemove = await measurePickerRowTargets(pickerRow);
      expectRectsClose(afterRemove.content, baseline.content, "picker content after remove");
      expectRectsClose(afterRemove.button, baseline.button, "picker button after remove");
    });

    test("360px /catalog buttons fit without horizontal overflow", async ({ page }) => {
      await openDemoPage(page, "/catalog", 360, catalog);
      const firstAdd = page
        .locator("main table.tbl tbody tr:not(.grp-row) td.act button")
        .filter({ hasText: catalog["catalog.addBtn"] })
        .first();
      await expect(firstAdd).toBeVisible();
      const rowIndex = await findFirstAddRowIndex(page, catalog["catalog.addBtn"]);
      expect(rowIndex).toBeGreaterThanOrEqual(0);
      const rowButton = page
        .locator("main table.tbl tbody tr:not(.grp-row)")
        .nth(rowIndex)
        .locator("td.act button");
      await rowButton.click();
      await expect(rowButton).toContainText(catalog["catalog.inRequestBtn"]);
      expect(await measureLayout(page)).toEqual([]);
    });

    test("360px /onboarding picker buttons fit without horizontal overflow", async ({ page }) => {
      await openDemoPage(page, "/onboarding", 360, catalog);
      await page
        .getByRole("button", { name: catalog["onboarding.chooseInCatalog"], exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: catalog["onboarding.catalogPanelTitle"] });
      await expect(dialog).toBeVisible();
      const pickerRow = dialog.locator(".li").first();
      await expect(pickerRow).toBeVisible();
      const pickerButton = pickerRow.locator(":scope > button");
      await expect(pickerButton).toContainText(catalog["catalog.addBtn"]);
      await pickerButton.click();
      await expect(pickerButton).toContainText(catalog["catalog.inRequestBtn"]);

      const overflow = await dialog.evaluate((panel) => {
        const surfaces = [document.documentElement, panel, ...panel.querySelectorAll(".pnl-b")];
        const badSurfaces = surfaces.filter((s) => s.scrollWidth > s.clientWidth + 1).length;
        const panelBox = panel.getBoundingClientRect();
        const buttons = [...panel.querySelectorAll<HTMLElement>(".li > button")];
        const clippedButtons = buttons.filter((btn) => {
          const r = btn.getBoundingClientRect();
          return r.left < panelBox.left - 1 || r.right > panelBox.right + 1;
        }).length;
        return { badSurfaces, clippedButtons };
      });
      expect(overflow).toEqual({ badSurfaces: 0, clippedButtons: 0 });
    });

    for (const width of [360, 1280]) {
      test(`${width}px /access change level dialog footer buttons share one row`, async ({
        page,
      }) => {
        await openDemoPage(page, "/access", width, catalog);
        const menuTriggers = page.locator(
          'main table.tbl tbody tr:not(.grp-row) td.act button[aria-haspopup="menu"]',
        );
        const triggerCount = await menuTriggers.count();
        let opened = false;
        for (let i = 0; i < triggerCount; i += 1) {
          await menuTriggers.nth(i).click();
          const menu = page.getByRole("menu");
          await expect(menu).toBeVisible();
          const item = menu.getByRole("menuitem", {
            name: catalog["myAccess.level.action"],
            exact: true,
          });
          if ((await item.count()) > 0) {
            await item.click();
            opened = true;
            break;
          }
          await page.keyboard.press("Escape");
          await expect(menu).toBeHidden();
        }
        expect(opened).toBe(true);
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByRole("combobox")).toBeVisible();
        await expect(
          dialog.getByRole("button", { name: catalog["common.back"], exact: true }),
        ).toBeEnabled();
        await expect(
          dialog.getByRole("button", { name: catalog["myAccess.level.action"], exact: true }),
        ).toBeDisabled();
        expect(
          await measureDialogFooter(dialog),
          "Dialog footer buttons share one height and row",
        ).toEqual([]);
      });
    }

    for (const width of [360, 1280]) {
      test(`${width}px /people/2 merge panel fits without horizontal overflow`, async ({
        page,
      }) => {
        await page.addInitScript(() => {
          const originalFetch = window.fetch.bind(window);
          const patchedFetch = async (...args: Parameters<typeof fetch>) => {
            const input = args[0];
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/merge-preview") && url.includes("sourceId=9")) {
              return new Response(
                JSON.stringify({
                  canMerge: false,
                  blockers: [
                    { reason: "merge_same_system_account", systemCode: "gitlab" },
                    { reason: "merge_open_grant_conflict", entitlementId: 10 },
                    { reason: "merge_open_request", requestId: 214 },
                    { reason: "merge_person_disabled", personId: 9 },
                  ],
                  moves: { accounts: 1, grants: 2, requests: 1, approvals: 0, owners: 0 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return originalFetch(...args);
          };
          window.fetch = Object.assign(patchedFetch, window.fetch);
        });

        await openDemoPage(page, "/people/2", width, catalog);
        expect(await measureLayout(page)).toEqual([]);

        await page
          .getByRole("button", { name: catalog["people.admin.merge.action"], exact: true })
          .click();
        const dialog = page.getByRole("dialog", { name: catalog["people.admin.merge.title"] });
        await expect(dialog).toBeVisible();

        await dialog.getByPlaceholder(catalog["people.searchPlaceholder"]).fill("maria");
        await dialog.locator("button.picker-opt").first().click();
        await expect(
          dialog.locator("dt", { hasText: catalog["people.admin.merge.countAccounts"] }),
        ).toBeVisible();
        await expect(
          dialog.getByRole("button", { name: catalog["people.admin.merge.confirm"], exact: true }),
        ).toBeEnabled();

        const moveRowGeometry = await dialog.evaluate((panel) => {
          const rows = [...panel.querySelectorAll<HTMLElement>("dl > div")];
          return rows.map((row) => {
            const dt = row.querySelector("dt")?.getBoundingClientRect();
            const dd = row.querySelector("dd")?.getBoundingClientRect();
            return {
              flexDirection: getComputedStyle(row).flexDirection,
              sideBySide: Boolean(
                dt && dd && dt.right <= dd.left && Math.abs(dt.top - dd.top) <= 4,
              ),
            };
          });
        });
        expect(moveRowGeometry).toHaveLength(5);
        for (const row of moveRowGeometry) {
          expect(row).toEqual({ flexDirection: "row", sideBySide: true });
        }

        const measurePanel = () =>
          dialog.evaluate((panel) => {
            const surfaces = [
              document.documentElement,
              panel,
              ...panel.querySelectorAll(".pnl-b, .pnl-f"),
            ];
            const badSurfaces = surfaces.filter((s) => s.scrollWidth > s.clientWidth + 1).length;
            const panelBox = panel.getBoundingClientRect();
            const buttons = [...panel.querySelectorAll<HTMLElement>("button")];
            const clippedButtons = buttons.filter((btn) => {
              const r = btn.getBoundingClientRect();
              return r.left < panelBox.left - 1 || r.right > panelBox.right + 1;
            }).length;
            return { badSurfaces, clippedButtons };
          });

        expect(await measurePanel()).toEqual({ badSurfaces: 0, clippedButtons: 0 });

        await dialog
          .getByRole("button", { name: catalog["people.admin.merge.changeSource"], exact: true })
          .click();
        await dialog
          .getByPlaceholder(catalog["people.searchPlaceholder"])
          .fill(russian ? "svetlana" : "ines");
        await dialog.locator("button.picker-opt").first().click();
        await expect(dialog.getByText(catalog["reason.auth.merge_blocked"])).toBeVisible();
        await expect(
          dialog.getByRole("button", { name: catalog["people.admin.merge.confirm"], exact: true }),
        ).toBeDisabled();

        expect(await measurePanel()).toEqual({ badSurfaces: 0, clippedButtons: 0 });
      });

      test(`${width}px /people/16 merged person banner fits without horizontal overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/people/16", width, catalog);
        const banner = page.locator("main .ban.warn");
        await expect(banner).toBeVisible();
        const targetName = russian ? "Олег Кузнецов" : "Theo Georgiou";
        await expect(banner.getByRole("link", { name: targetName })).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);
        const bannerOverflow = await banner.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return {
            scrollOverflow: el.scrollWidth > el.clientWidth + 1,
            viewportOverflow: box.right > document.documentElement.clientWidth + 1,
          };
        });
        expect(bannerOverflow).toEqual({ scrollOverflow: false, viewportOverflow: false });
      });

      test(`${width}px /people show merged toggle fits without horizontal overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/people", width, catalog);
        if (width < 568) {
          // Below the compact tier the toggle lives only in the Filters drawer.
          await page.getByRole("button", { name: catalog["common.filters"] }).click();
          const drawer = page.getByRole("dialog", { name: catalog["common.filters"] });
          await drawer.getByRole("checkbox", { name: catalog["people.showMerged"] }).click();
          await page.keyboard.press("Escape");
          await expect(drawer).toBeHidden();
        } else {
          await page.getByRole("checkbox", { name: catalog["people.showMergedShort"] }).click();
        }
        await expect(
          page
            .locator("main table.tbl tbody tr:not(.grp-row)")
            .getByText(catalog["people.mergedTag"]),
        ).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);
      });
    }

    for (const width of [360, 1280]) {
      test(`${width}px /drift account state rows and dialogs fit without overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/drift?kind=account", width, catalog);
        await expect(
          page.getByText(
            catalog["drift.note.accountDisabledInSystem"].replace("{system}", "GitLab"),
          ),
        ).toBeVisible();
        await expect(page.getByText(catalog["drift.note.accountEnabledOutside"])).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);

        await page
          .getByRole("button", { name: catalog["drift.action.enableAccount"], exact: true })
          .first()
          .click();
        const enableDialog = page.getByRole("alertdialog");
        await expect(enableDialog).toBeVisible();
        expect(
          await measureDialogFooter(enableDialog),
          "Enable account dialog footer buttons share one row",
        ).toEqual([]);
        await enableDialog
          .getByRole("button", { name: catalog["common.back"], exact: true })
          .click();

        await page
          .getByRole("button", { name: catalog["drift.action.disableAccount"], exact: true })
          .first()
          .click();
        const disableDialog = page.getByRole("alertdialog");
        await expect(disableDialog).toBeVisible();
        expect(
          await measureDialogFooter(disableDialog),
          "Disable account dialog footer buttons share one row",
        ).toEqual([]);
        await disableDialog
          .getByRole("button", { name: catalog["common.keep"], exact: true })
          .click();

        await page.getByRole("tab", { name: catalog["drift.tabs.closed"] }).click();
        await expect(
          page.getByText(catalog["drift.resolution.accountEnabled"], { exact: true }),
        ).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);
      });

      test(`${width}px /people/3 missing account badge and unlink dialog fit without overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/people/3?tab=accounts", width, catalog);
        await expect(
          page.getByText(catalog["people.accountMissingInSnapshot"], { exact: true }),
        ).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);

        const unlinkButton = page.getByRole("button", {
          name: catalog["people.accounts.unlinkShort"],
          exact: true,
        });
        await expect(unlinkButton).toHaveCount(1);
        await unlinkButton.click();

        const dialog = page.getByRole("alertdialog");
        await expect(dialog).toBeVisible();
        expect(
          await measureDialogFooter(dialog),
          "Unlink account dialog footer buttons share one row",
        ).toEqual([]);
        await dialog.getByRole("button", { name: catalog["common.cancel"], exact: true }).click();
      });
    }

    for (const width of [360, 1440]) {
      test(`${width}px /drift?kind=direct_role fits without horizontal overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/drift?kind=direct_role", width, catalog);
        await expect(
          page.getByText("realm:dashboard-editor", { exact: false }).first(),
        ).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);
      });

      test(`${width}px /people/2?tab=accounts directRoles fits without horizontal overflow`, async ({
        page,
      }) => {
        await openDemoPage(page, "/people/2?tab=accounts", width, catalog);
        await expect(
          page.getByText(catalog["people.accounts.outsideCatalog"], { exact: true }).first(),
        ).toBeVisible();
        await expect(page.getByText("realm:dashboard-editor")).toBeVisible();
        await expect(page.getByText("realm:legacy-support")).toBeVisible();
        expect(await measureLayout(page)).toEqual([]);
      });
    }

    if (russian) {
      test("1440px Russian admin settings, catalog and drift values fit without clipping", async ({
        page,
      }) => {
        await openDemoPage(page, "/admin/settings", 1440, catalog);
        const registration = page.getByText(catalog["settings.registration.mode.domain"], {
          exact: true,
        });
        await expect(registration).toBeVisible();
        const registrationFits = await registration.evaluate(
          (element) =>
            element.scrollWidth <= element.clientWidth + 1 &&
            element.scrollHeight <= element.clientHeight + 1,
        );
        expect(registrationFits, "Russian registration value fits at 1440").toBe(true);
        expect(await measureLayout(page)).toEqual([]);

        const routes: ReadonlyArray<{
          path: string;
          ready: () => Locator;
        }> = [
          {
            path: "/catalog?tab=manage",
            ready: () =>
              page
                .locator("main table.tbl")
                .getByRole("columnheader", { name: catalog["catalogAdmin.colClassDuration"] }),
          },
          {
            path: "/drift",
            ready: () =>
              page
                .getByRole("tab", { name: catalog["drift.tabs.drift"] })
                .and(page.locator("[aria-selected=true]")),
          },
          {
            path: "/drift?tab=closed",
            ready: () =>
              page.getByText(catalog["drift.resolution.accountEnabled"], { exact: true }),
          },
        ];
        for (const { path, ready } of routes) {
          await page.goto(`/demo/#${path}`);
          await expect(ready()).toBeVisible();
          await expect(page.locator("main table.tbl tbody tr:not(.grp-row)").first()).toBeVisible();
          await expect(page.locator("main [aria-busy=true]:visible, main .sk:visible")).toHaveCount(
            0,
          );
          expect(await measureLayout(page), `${path} layout at 1440`).toEqual([]);
        }
      });
    }
  });
}

test("/admin/users responsive table columns and status layout", async ({ page }) => {
  await openDemoPage(page, "/admin/users", 1280);
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const blockedRow = page
      .getByRole("row")
      .filter({ hasText: en["users.status.blocked"] })
      .first();
    const status = blockedRow.getByText(en["users.status.blocked"]);
    const action = blockedRow.getByRole("button", { name: en["users.action.unblock"] });
    await expect(status).toBeVisible();
    await expect(action).toBeVisible();
    for (const neighbor of [
      blockedRow.locator(`td[data-label="${en["users.colLastSignIn"]}"]`),
      action,
    ]) {
      if (!(await neighbor.isVisible())) continue;
      const statusBox = await status.boundingBox();
      const neighborBox = await neighbor.boundingBox();
      if (!statusBox || !neighborBox) throw new Error("Missing status or neighboring bounds");
      expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(neighborBox.x + 1);
    }
  }

  await page.setViewportSize({ width: 1700, height: 900 });
  const scroll = page.locator(".tbl-scroll").first();
  const row = scroll.locator("tbody tr:not(.grp-row)").first();
  await expect(row.locator("td.col-main")).toBeVisible();
  const lowCell = row.locator(`td[data-label="${en["users.colLastSignIn"]}"]`);
  const medCell = row.locator(`td[data-label="${en["users.colRole"]}"]`);
  const lowMeta = row.locator(".tbl-meta-low");
  const medMeta = row.locator(".tbl-meta-med:not(.tbl-meta-low)");

  await scroll.evaluate((element) => {
    (element as HTMLElement).style.width = "1200px";
  });
  await expect(lowCell).toBeVisible();
  await expect(medCell).toBeVisible();
  await expect(lowMeta).toBeHidden();

  await scroll.evaluate((element) => {
    (element as HTMLElement).style.width = "900px";
  });
  await expect(lowCell).toBeHidden();
  await expect(medCell).toBeVisible();
  await expect(lowMeta).toBeVisible();

  await scroll.evaluate((element) => {
    (element as HTMLElement).style.width = "700px";
  });
  await expect(medCell).toBeHidden();
  await expect(medMeta).toBeVisible();
  await expect(lowMeta).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await scroll.evaluate((element) => {
    (element as HTMLElement).style.width = "";
  });
  await expect(lowCell).toBeHidden();
  await expect(medCell).toBeHidden();
  await expect(medMeta).toBeVisible();
});

test("/catalog row navigation on desktop and mobile and keyboard focus", async ({ page }) => {
  await openDemoPage(page, "/catalog", 1280);
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
  const cell = row.locator(`td[data-label="${en["catalog.colDuration"]}"]`);
  await cell.scrollIntoViewIfNeeded();
  const box = await cell.boundingBox();
  if (!box) throw new Error("Duration cell is not visible");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page).toHaveURL(/#\/catalog\/10$/);

  await page.goto("/demo/#/catalog?tab=manage");
  const adminRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
  const adminCell = adminRow.locator(`td[data-label="${en["catalogAdmin.colClassDuration"]}"]`);
  await adminCell.scrollIntoViewIfNeeded();
  const adminBox = await adminCell.boundingBox();
  if (!adminBox) throw new Error("Admin catalog cell is not visible");
  const adminPoint = { x: adminBox.x + adminBox.width / 2, y: adminBox.y + adminBox.height / 2 };
  const hoverTitle = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("a")?.getAttribute("title") ?? null,
    adminPoint,
  );
  expect(hoverTitle).toBeNull();
  await page.mouse.click(adminPoint.x, adminPoint.y);
  await expect(page).toHaveURL(/#\/catalog\/10$/);

  await page.goto("/demo/#/catalog");
  const nextRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
  const add = nextRow.getByRole("button", { name: "Add to request: Grafana Editor" });
  await add.press("Enter");
  const remove = nextRow.getByRole("button", { name: "Remove from request: Grafana Editor" });
  await expect(remove).toBeFocused();
  await expect(page).toHaveURL(/#\/catalog$/);
  const proceed = page.getByRole("button", { name: en["catalog.selection.proceed"] });
  await proceed.press("Enter");
  await expect(page).toHaveURL(/#\/catalog\?panel=cart$/);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/#\/catalog$/);
  await expect(proceed).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
  const mobileCell = mobileRow.locator(`td[data-label="${en["catalog.colDuration"]}"]`);
  await mobileCell.scrollIntoViewIfNeeded();
  const mobileBox = await mobileCell.boundingBox();
  if (!mobileBox) throw new Error("Mobile duration cell is not visible");
  await page.mouse.click(mobileBox.x + mobileBox.width / 2, mobileBox.y + mobileBox.height / 2);
  await expect(page).toHaveURL(/#\/catalog\/10$/);
});

test.describe("touch action hints", () => {
  test.use({ hasTouch: true });

  async function expectActionHintAccessible(page: Page, hint: Locator) {
    const id = await hint.getAttribute("aria-describedby");
    if (!id) throw new Error("Missing tooltip description");
    const tooltip = page.locator(`[id="${id}"]`);
    await hint.hover();
    await expect(tooltip).toBeVisible();
    await page.mouse.move(0, 0);
    await hint.focus();
    await expect(tooltip).toBeVisible();
    await hint.blur();
    await hint.tap();
    await expect(tooltip).toBeVisible();
    const box = await tooltip.boundingBox();
    if (!box) throw new Error("Missing tooltip bounds");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    for (const x of [box.x + 2, box.x + box.width / 2, box.x + box.width - 2]) {
      expect(
        await tooltip.evaluate((element, point) => {
          const bounds = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(point, bounds.y + bounds.height / 2));
        }, x),
      ).toBe(true);
    }
    await hint.press("Escape");
    await expect(tooltip).toBeHidden();
  }

  test("390px /approvals and /drift action hints stay within viewport", async ({ page }) => {
    await openDemoPage(page, "/approvals", 390);
    await page.setViewportSize({ width: 390, height: 844 });
    const approvalHint = page
      .getByRole("button", { name: en["approvals.ownItemStandard"] })
      .first();
    await expect(approvalHint).toBeVisible();
    await expectActionHintAccessible(page, approvalHint);

    await page.goto("/demo/#/drift");
    const driftRow = page.getByRole("row").filter({ hasText: "Release Approver" }).first();
    await expect(driftRow).toBeVisible();
    const driftHint = driftRow.getByRole("button", { name: en["drift.ownAccountCaption"] });
    await expect(driftHint).toHaveCount(1);
    await expect(driftRow.getByRole("button", { name: en["drift.action.accept"] })).toBeDisabled();
    await expectActionHintAccessible(page, driftHint);
  });
});
