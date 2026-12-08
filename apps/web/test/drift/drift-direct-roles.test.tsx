import {
  createDriftItem,
  createMeResponse,
  createPersonSummary,
  createReconcileSummaryResponse,
  createSystemSummaryRef,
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

describe("drift direct_role filter, details, and own-account guard", () => {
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
      filterLabel: "Direct roles",
      catalogLine: "Catalog roles: client:dashboards:writer, realm:dashboard-editor",
      compositeLine: "Via composite realm:ops-bundle: client:dashboards:writer",
      closedTab: "Closed",
      enforcedLabel: "enforced",
      closedResolutionText: "direct roles removed",
      searchPlaceholder: "Access, account or person",
    },
    {
      locale: "ru" as const,
      filterLabel: "Прямые роли",
      catalogLine: "Роли каталога: client:dashboards:writer, realm:dashboard-editor",
      compositeLine: "Через композит realm:ops-bundle: client:dashboards:writer",
      closedTab: "Закрытые",
      enforcedLabel: "приведено",
      closedResolutionText: "прямые роли сняты",
      searchPlaceholder: "Доступ, учётка или сотрудник",
    },
  ])(
    "filters direct_role drift, renders role breakdown, omits actions on own account, and shows closed resolution in $locale",
    async ({
      locale,
      filterLabel,
      catalogLine,
      compositeLine,
      closedTab,
      enforcedLabel,
      closedResolutionText,
      searchPlaceholder,
    }) => {
      const keycloak = createSystemSummaryRef({ code: "keycloak", name: "Keycloak", mark: 0 });
      const requestedKinds: Array<string | null> = [];

      const openExtra = createDriftItem({
        id: 401,
        kind: "extra",
        system: keycloak,
        entitlement: { id: 10, code: "grafana-editor", name: "Dashboard Editor", system: keycloak },
        account: { id: 301, externalId: "kc-extra-user", login: "extra.user", personId: 2 },
        person: createPersonSummary({ id: 2, login: "extra.user", fullName: "Extra User" }),
        isOwnAccount: false,
      });

      const openDirectRole = createDriftItem({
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
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", ({ request }) => {
          const url = new URL(request.url);
          const open = url.searchParams.get("open");
          const kind = url.searchParams.get("kind");
          if (open === "true") {
            requestedKinds.push(kind);
            const openItems = [openExtra, openDirectRole].filter(
              (item) => !kind || item.kind === kind,
            );
            return HttpResponse.json({ items: openItems, nextCursor: null });
          }
          return HttpResponse.json({ items: [closedDirectRole], nextCursor: null });
        }),
      );

      renderDrift(locale);

      const directRowPerson = await screen.findByRole("link", { name: "Elena Sokolova" });
      const directRow = directRowPerson.closest("tr");
      if (!directRow) throw new Error("Expected direct_role row");

      // M-3: own-account direct_role row must render no action buttons (no disabled Accept button)
      const actionsCell = directRow.querySelector("td.act");
      expect(actionsCell?.querySelector("button")).toBeNull();
      expect(within(directRow).queryByRole("button")).toBeNull();

      // Breakdown details
      expect(within(directRow).getByText(catalogLine)).toBeTruthy();
      expect(within(directRow).queryByText(/Outside catalog|Вне каталога/)).toBeNull();
      expect(within(directRow).getByText(compositeLine)).toBeTruthy();

      // Filter pill
      fireEvent.click(screen.getByRole("button", { name: filterLabel }));
      await waitFor(() => {
        expect(requestedKinds).toContain("direct_role");
      });
      expect(screen.queryByRole("link", { name: "Extra User" })).toBeNull();
      expect(screen.getByRole("link", { name: "Elena Sokolova" })).toBeTruthy();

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
