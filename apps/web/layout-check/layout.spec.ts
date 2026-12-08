import { en, ru, type TranslationKey } from "@dopusk/i18n";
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
  "/requests": "/requests",
  "/requests/$id": "/requests/214",
  "/requests/new": "/requests/new",
  "/requests/new/review": "/requests/new/review",
  "/systems/$code": "/systems/keycloak",
} satisfies Record<Exclude<FileRouteTypes["to"], "/__kit" | "/login">, string>;

async function openDemoPage(
  page: Page,
  path: string,
  width: number,
  catalog: Readonly<Record<TranslationKey, string>> = en,
) {
  await page.setViewportSize({ width, height: 900 });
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

for (const width of [360, 768, 1280]) {
  for (const path of Object.values(routes)) {
    if (width === 768 && path !== "/admin/settings") continue;
    test(`${width}px ${path}`, async ({ page }) => {
      await openDemoPage(page, path, width);
      if (path === "/admin/settings") {
        await expect(
          page.getByRole("button", { name: en["settings.telemetry.preview"] }),
        ).toBeVisible();
        await expect(
          page.getByRole("heading", { name: en["hierarchy.levels.title"] }),
        ).toBeVisible();
      }
      expect(await measureLayout(page)).toEqual([]);
      if (path === "/admin/settings") {
        await page.getByRole("button", { name: en["settings.telemetry.preview"] }).click();
        const dialog = page.getByRole("dialog", { name: en["settings.telemetry.preview"] });
        await expect(dialog.getByText(en["settings.telemetry.report.version"])).toBeVisible();
        const pre = dialog.locator("pre");
        await expect(pre).toHaveText(/\n {2}"schema":/);
        const overflow = await dialog.evaluate((panel) => {
          const surfaces = [
            document.documentElement,
            panel,
            ...panel.querySelectorAll(".pnl-b, pre"),
          ];
          return surfaces.filter((surface) => surface.scrollWidth > surface.clientWidth + 1).length;
        });
        expect(overflow, "Usage report has no horizontal overflow").toBe(0);
      }
    });
  }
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
      return { left: r.left, right: r.right, width: r.width, top: r.top, height: r.height };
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

for (const [locale, catalog] of [
  ["en-US", en],
  ["ru-RU", ru],
] as const) {
  test.describe(locale, () => {
    test.use({ locale });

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
        await page
          .getByRole("button", { name: catalog["myAccess.level.action"], exact: true })
          .first()
          .click();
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
          .fill(locale === "ru-RU" ? "svetlana" : "ines");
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
        const targetName = locale === "ru-RU" ? "Олег Кузнецов" : "Theo Georgiou";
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
        await page.getByRole("checkbox", { name: catalog["people.showMerged"] }).click();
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
  });
}
