import {
  createDriftItem,
  createMeResponse,
  createPersonSummary,
  createReconcileSummaryResponse,
  createSystemSummaryRef,
  createTaskResponse,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getDirectRoleDriftBreakdown } from "../../src/features/drift/driftHelpers";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderDrift(locale: "en" | "ru", initialEntry = "/drift") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    context: { productName: "dopusk" },
  });

  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale={locale}>
        <ToastProvider closeLabel="Close">
          <RouterProvider router={router} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("drift direct_role filter, details, enforcement, bulk removal, and default role warning", () => {
  it("computes direct_role breakdown from real listDrift shape without outsideCatalogRoles", () => {
    const keycloak = createSystemSummaryRef({ code: "keycloak", name: "Keycloak", mark: 0 });
    const withComposite = createDriftItem({
      id: 411,
      kind: "direct_role",
      system: keycloak,
      entitlement: undefined,
      effectiveMode: "enforce",
      directRoles: {
        roles: ["realm:dashboard-editor", "realm:ops-bundle"],
        catalogRoles: ["client:dashboards:writer", "realm:dashboard-editor"],
        viaComposite: [
          { directRole: "realm:ops-bundle", catalogRoles: ["client:dashboards:writer"] },
        ],
      },
    });
    const withoutComposite = createDriftItem({
      id: 412,
      kind: "direct_role",
      system: keycloak,
      entitlement: undefined,
      effectiveMode: "enforce",
      directRoles: {
        roles: ["realm:dashboard-editor"],
        catalogRoles: ["realm:dashboard-editor"],
      },
    });

    expect(getDirectRoleDriftBreakdown(withComposite)).toEqual({
      catalogRoles: ["client:dashboards:writer", "realm:dashboard-editor"],
      viaComposite: [
        { directRole: "realm:ops-bundle", catalogRoles: ["client:dashboards:writer"] },
      ],
    });
    expect(getDirectRoleDriftBreakdown(withoutComposite)).toEqual({
      catalogRoles: ["realm:dashboard-editor"],
      viaComposite: [],
    });
  });

  it.each([
    {
      locale: "en" as const,
      kindLabel: "Kind",
      filterLabel: "Direct roles",
      catalogLine: "Catalog roles: client:dashboards:writer, realm:dashboard-editor",
      compositeLine: "Via composite realm:ops-bundle: client:dashboards:writer",
      closedTab: "Closed",
      enforcedLabel: "enforced",
      closedResolutionText: "direct roles removed",
      searchPlaceholder: "Access, account or person",
      enforceButtonLabel: "Enforce",
      ownAccountHint: "another admin decides",
      nextRunText: "will be removed on the next run",
      moreActions: "More actions",
      enforceDialogConfirm: "Remove direct roles",
      bulkRemoveAllLabel: "Remove all access (2)",
      bulkDialogConfirm: "Remove all access (2)",
      warningBannerText:
        "Keycloak: the realm default role includes catalog roles (realm:dashboard-editor). New users receive them outside dopusk — remove them from the default role in Keycloak.",
    },
    {
      locale: "ru" as const,
      kindLabel: "Вид",
      filterLabel: "Прямые роли",
      catalogLine: "Роли каталога: client:dashboards:writer, realm:dashboard-editor",
      compositeLine: "Через композит realm:ops-bundle: client:dashboards:writer",
      closedTab: "Закрытые",
      enforcedLabel: "приведено",
      closedResolutionText: "прямые роли сняты",
      searchPlaceholder: "Доступ, учётка или сотрудник",
      enforceButtonLabel: "Привести",
      ownAccountHint: "решает другой администратор",
      nextRunText: "будет снято при следующем прогоне",
      moreActions: "Ещё действия",
      enforceDialogConfirm: "Снять прямые роли",
      bulkRemoveAllLabel: "Снять все доступы (2)",
      bulkDialogConfirm: "Снять все доступы (2)",
      warningBannerText:
        "Keycloak: роль по умолчанию в области включает роли каталога (realm:dashboard-editor). Новые пользователи получают их мимо dopusk — уберите эти роли из роли по умолчанию в Keycloak.",
    },
  ])(
    "filters direct_role drift, enforces manually and in bulk, shows default role warning, and disables own-account enforce in $locale",
    async ({
      locale,
      kindLabel,
      filterLabel,
      catalogLine,
      compositeLine,
      closedTab,
      enforcedLabel,
      closedResolutionText,
      searchPlaceholder,
      enforceButtonLabel,
      ownAccountHint,
      nextRunText,
      moreActions,
      enforceDialogConfirm,
      bulkRemoveAllLabel,
      bulkDialogConfirm,
      warningBannerText,
    }) => {
      const keycloak = createSystemSummaryRef({ code: "keycloak", name: "Keycloak", mark: 0 });
      const requestedKinds: Array<string | null> = [];
      const enforcedDriftIds: number[] = [];
      const bulkEnforcedAccountIds: number[] = [];

      const openExtra = createDriftItem({
        id: 401,
        kind: "extra",
        system: keycloak,
        entitlement: { id: 10, code: "grafana-editor", name: "Dashboard Editor", system: keycloak },
        account: {
          id: 301,
          externalId: "kc-extra-user",
          login: "extra.user",
          personId: 2,
          openExtraCount: 2,
        },
        person: createPersonSummary({ id: 2, login: "extra.user", fullName: "Extra User" }),
        isOwnAccount: false,
      });

      const openOtherDirectRole = createDriftItem({
        id: 412,
        kind: "direct_role",
        system: keycloak,
        entitlement: undefined,
        effectiveMode: "enforce",
        account: {
          id: 301,
          externalId: "kc-extra-user",
          login: "extra.user",
          personId: 2,
          openExtraCount: 2,
        },
        person: createPersonSummary({ id: 2, login: "extra.user", fullName: "Extra User" }),
        directRoles: {
          roles: ["realm:dashboard-editor"],
          catalogRoles: ["realm:dashboard-editor"],
        },
        isOwnAccount: false,
      });

      const openSecondDirectRole = createDriftItem({
        id: 413,
        kind: "direct_role",
        system: keycloak,
        entitlement: undefined,
        effectiveMode: "enforce",
        account: {
          id: 302,
          externalId: "kc-bulk-user",
          login: "bulk.user",
          personId: 4,
          openExtraCount: 2,
        },
        person: createPersonSummary({ id: 4, login: "bulk.user", fullName: "Bulk User" }),
        directRoles: {
          roles: ["realm:dashboard-editor"],
          catalogRoles: ["realm:dashboard-editor"],
        },
        isOwnAccount: false,
      });

      const openOwnDirectRole = createDriftItem({
        id: 411,
        kind: "direct_role",
        system: keycloak,
        entitlement: undefined,
        effectiveMode: "enforce",
        account: { id: 315, externalId: "kc-own-direct", login: "elena.sokolova", personId: 1 },
        person: createPersonSummary({ id: 1, login: "elena.sokolova", fullName: "Elena Sokolova" }),
        directRoles: {
          roles: ["realm:dashboard-editor", "realm:ops-bundle"],
          catalogRoles: ["client:dashboards:writer", "realm:dashboard-editor"],
          viaComposite: [
            { directRole: "realm:ops-bundle", catalogRoles: ["client:dashboards:writer"] },
          ],
        },
        isOwnAccount: true,
      });

      const closedDirectRole = createDriftItem({
        id: 396,
        kind: "direct_role",
        system: keycloak,
        entitlement: undefined,
        effectiveMode: "enforce",
        account: { id: 316, externalId: "kc-closed-direct", login: "anna.smirnova", personId: 3 },
        person: createPersonSummary({ id: 3, login: "anna.smirnova", fullName: "Anna Smirnova" }),
        directRoles: {
          roles: ["realm:dashboard-editor"],
          catalogRoles: ["realm:dashboard-editor"],
        },
        resolvedAt: "2026-11-27T12:00:00Z",
        resolution: "enforced",
        isOwnAccount: false,
      });

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(
            createReconcileSummaryResponse({
              systems: [
                {
                  system: keycloak,
                  ceiling: "enforce",
                  snapshotAt: "2026-11-27T12:00:00Z",
                  snapshotMissing: false,
                  openDriftCount: 3,
                  defaultRoleCatalogRoles: ["realm:dashboard-editor"],
                },
              ],
            }),
          ),
        ),
        http.get("*/api/drift", ({ request }) => {
          const url = new URL(request.url);
          const open = url.searchParams.get("open");
          const kind = url.searchParams.get("kind");
          if (open === "true") {
            requestedKinds.push(kind);
            const openItems = [
              openExtra,
              openOtherDirectRole,
              openSecondDirectRole,
              openOwnDirectRole,
            ].filter((item) => !kind || item.kind === kind);
            return HttpResponse.json({ items: openItems, nextCursor: null });
          }
          return HttpResponse.json({ items: [closedDirectRole], nextCursor: null });
        }),
        http.post("*/api/drift/:id/enforce", ({ params }) => {
          enforcedDriftIds.push(Number(params.id));
          return HttpResponse.json({ taskId: 6101 }, { status: 202 });
        }),
        http.post("*/api/drift/accounts/:id/enforce", ({ params }) => {
          bulkEnforcedAccountIds.push(Number(params.id));
          return HttpResponse.json(
            {
              tasks: [
                { driftId: 401, taskId: 6201 },
                { driftId: 412, taskId: 6202 },
              ],
            },
            { status: 202 },
          );
        }),
        http.get("*/api/tasks/:id", ({ params }) =>
          HttpResponse.json(
            createTaskResponse({
              id: Number(params.id),
              operation: "resolve_drift",
              status: "queued",
            }),
          ),
        ),
      );

      renderDrift(locale);

      // Default role catalog nesting warning banner
      expect(await screen.findByText(warningBannerText)).toBeTruthy();

      const ownDirectRowPerson = await screen.findByRole("link", { name: "Elena Sokolova" });
      const ownDirectRow = ownDirectRowPerson.closest("tr");
      if (!ownDirectRow) throw new Error("Expected own direct_role row");

      // Own-account direct_role row renders disabled Enforce button + caption
      const ownEnforceButton = within(ownDirectRow).getByRole("button", {
        name: enforceButtonLabel,
      }) as HTMLButtonElement;
      expect(ownEnforceButton.disabled).toBe(true);
      expect(within(ownDirectRow).getByLabelText(ownAccountHint)).toBeTruthy();
      expect(within(ownDirectRow).getByText(nextRunText)).toBeTruthy();

      // Breakdown details
      expect(within(ownDirectRow).getByText(catalogLine)).toBeTruthy();
      expect(within(ownDirectRow).queryByText(/Outside catalog|Вне каталога/)).toBeNull();
      expect(within(ownDirectRow).getByText(compositeLine)).toBeTruthy();

      // Filter pill
      fireEvent.click(screen.getByRole("combobox", { name: kindLabel }));
      const kindOption = await screen.findByRole("option", { name: filterLabel });
      fireEvent.pointerDown(kindOption);
      fireEvent.mouseDown(kindOption);
      fireEvent.click(kindOption);
      await waitFor(() => {
        expect(requestedKinds).toContain("direct_role");
      });
      expect(screen.queryByText("Dashboard Editor")).toBeNull();

      // Non-own direct_role rows support manual Enforce and bulk Remove all access (2)
      const otherDirectRowPerson = await screen.findByRole("link", { name: "Extra User" });
      const otherDirectRow = otherDirectRowPerson.closest("tr");
      if (!otherDirectRow) throw new Error("Expected other direct_role row");

      fireEvent.click(within(otherDirectRow).getByRole("button", { name: enforceButtonLabel }));
      const enforceDialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(enforceDialog).getByRole("button", { name: enforceDialogConfirm }));
      await waitFor(() => {
        expect(enforcedDriftIds).toEqual([412]);
        expect(screen.queryByRole("alertdialog")).toBeNull();
      });

      // Open popover menu on second direct_role row and trigger bulk Remove all access (2)
      const bulkDirectRowPerson = await screen.findByRole("link", { name: "Bulk User" });
      const bulkDirectRow = bulkDirectRowPerson.closest("tr");
      if (!bulkDirectRow) throw new Error("Expected bulk direct_role row");

      fireEvent.click(within(bulkDirectRow).getByRole("button", { name: moreActions }));
      const bulkItem = await screen.findByRole("menuitem", { name: bulkRemoveAllLabel });
      fireEvent.click(bulkItem);
      const bulkDialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(bulkDialog).getByRole("button", { name: bulkDialogConfirm }));
      await waitFor(() => {
        expect(bulkEnforcedAccountIds).toEqual([302]);
        expect(screen.queryByRole("alertdialog")).toBeNull();
      });

      // Search matches directRoles strings
      const searchInput = screen.getByPlaceholderText(searchPlaceholder);
      fireEvent.change(searchInput, { target: { value: "non-matching-role" } });
      await waitFor(() => {
        expect(screen.queryByRole("link", { name: "Elena Sokolova" })).toBeNull();
      });
      fireEvent.change(searchInput, { target: { value: "ops-bundle" } });
      await waitFor(() => {
        expect(screen.getByRole("link", { name: "Elena Sokolova" })).toBeTruthy();
      });
      fireEvent.change(searchInput, { target: { value: "" } });
      await waitFor(() => {
        expect(screen.getByRole("link", { name: "Elena Sokolova" })).toBeTruthy();
      });

      // Closed tab resolution text
      fireEvent.click(screen.getByRole("tab", { name: closedTab }));
      const closedPerson = await screen.findByRole("link", { name: "Anna Smirnova" });
      const closedRow = closedPerson.closest("tr");
      if (!closedRow) throw new Error("Expected closed direct_role row");
      expect(within(closedRow).getByText(enforcedLabel)).toBeTruthy();
      expect(within(closedRow).getByText(closedResolutionText)).toBeTruthy();
    },
  );
});
