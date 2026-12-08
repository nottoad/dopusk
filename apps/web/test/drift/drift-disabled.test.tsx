import {
  createDriftItem,
  createGitLabSystemRef,
  createMeResponse,
  createPersonSummary,
  createReconcileSummaryResponse,
  createTaskResponse,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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

function renderDrift(locale: "en" | "ru") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/drift"] }),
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

describe("drift disabled account state and bulk removal", () => {
  it.each([
    {
      locale: "en" as const,
      disabledInSource: "Disabled in GitLab",
      disabledByDopusk: "Disabled by dopusk",
      notInSystem: "Not in system",
      removeAllUnlinkedBtn: "Remove all access",
      removeAllLinkedBtn: "Remove all access (1)",
      unlinkedDialogDescription:
        "All memberships of former.dev in GitLab within the snapshot scope will be removed, including access outside the catalog. No link to a person is required.",
      linkedDialogDescription:
        "1 open extra access item in Keycloak for offboarded.user will be removed. No link to a person is required.",
      observeHint: "In observe mode, dopusk does not remove access automatically",
      unlinkedHint: "link it to a person first",
    },
    {
      locale: "ru" as const,
      disabledInSource: "Отключена в GitLab",
      disabledByDopusk: "Отключена dopusk",
      notInSystem: "Нет в системе",
      removeAllUnlinkedBtn: "Снять все доступы",
      removeAllLinkedBtn: "Снять все доступы (1)",
      unlinkedDialogDescription:
        "У former.dev в GitLab будут сняты все членства в области снимка, включая доступы вне каталога. Привязка к сотруднику не требуется.",
      linkedDialogDescription:
        "У offboarded.user в Keycloak будет снят 1 открытый лишний доступ. Привязка к сотруднику не требуется.",
      observeHint: "В режиме наблюдения dopusk сам не снимает доступ",
      unlinkedHint: "сначала привяжите к сотруднику",
    },
  ])(
    "renders the three account state badges, observe hint, and triggers remove-all-access for disabled unlinked accounts and bulk enforce for linked accounts in $locale",
    async ({
      locale,
      disabledInSource,
      disabledByDopusk,
      notInSystem,
      removeAllUnlinkedBtn,
      removeAllLinkedBtn,
      unlinkedDialogDescription,
      linkedDialogDescription,
      observeHint,
      unlinkedHint,
    }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const removeAllAccountIds: string[] = [];
      const enforcedAccountIds: string[] = [];

      const items = [
        {
          ...createDriftItem({
            id: 901,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 21,
              code: "gl-backend",
              name: "GitLab Backend",
              system: gitlab,
            },
            person: undefined,
            isOwnAccount: false,
          }),
          account: {
            id: 701,
            externalId: "gl-disabled-src",
            login: "former.dev",
            email: "former.dev@example.com",
            sourceState: "disabled_in_source",
            openExtraCount: 2,
          },
        },
        {
          ...createDriftItem({
            id: 902,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 22,
              code: "kc-ops",
              name: "Keycloak Ops",
              system: { code: "keycloak", name: "Keycloak", mark: 0 },
            },
            person: createPersonSummary({
              id: 42,
              login: "offboarded.user",
              fullName: "Offboarded User",
              status: "disabled",
            }),
            isOwnAccount: false,
          }),
          account: {
            id: 702,
            externalId: "kc-disabled-dopusk",
            login: "offboarded.user",
            personId: 42,
            sourceState: "disabled_by_dopusk",
            openExtraCount: 1,
          },
        },
        {
          ...createDriftItem({
            id: 903,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 23,
              code: "gl-infra",
              name: "GitLab Infra",
              system: gitlab,
            },
            person: undefined,
            isOwnAccount: false,
          }),
          account: {
            id: 703,
            externalId: "gl-deleted",
            login: "deleted.user",
            sourceState: "not_in_system",
            openExtraCount: 1,
          },
        },
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
        http.post("*/api/drift/accounts/:id/remove-all-access", ({ params }) => {
          removeAllAccountIds.push(String(params.id));
          return HttpResponse.json({ taskId: 5000 }, { status: 202 });
        }),
        http.post("*/api/drift/accounts/:id/enforce", ({ params }) => {
          enforcedAccountIds.push(String(params.id));
          return HttpResponse.json(
            {
              tasks: [{ driftId: 902, taskId: 5001 }],
            },
            { status: 202 },
          );
        }),
        http.get("*/api/tasks/:id", ({ params }) => {
          const id = Number(params.id);
          return HttpResponse.json(
            createTaskResponse({
              id,
              operation: id === 5000 ? "remove_account_access" : "resolve_drift",
              status: "done",
            }),
          );
        }),
      );

      renderDrift(locale);

      await screen.findByText("GitLab Backend");

      expect(screen.getByText(disabledInSource)).toBeTruthy();
      expect(screen.getByText(disabledByDopusk)).toBeTruthy();
      expect(screen.getByText(notInSystem)).toBeTruthy();
      expect(screen.queryByText(unlinkedHint)).toBeNull();
      expect(screen.getAllByText(observeHint).length).toBeGreaterThan(0);

      // Unlinked disabled account triggers remove-all-access (including outside catalog).
      const unlinkedRow = screen.getByText("GitLab Backend").closest("tr");
      if (!unlinkedRow) throw new Error("Expected table row for GitLab Backend");
      const unlinkedActionButton = within(unlinkedRow).getByRole("button", {
        name: removeAllUnlinkedBtn,
      });
      fireEvent.click(unlinkedActionButton);

      const unlinkedDialog = await screen.findByRole("alertdialog");
      expect(within(unlinkedDialog).getByText(unlinkedDialogDescription)).toBeTruthy();
      fireEvent.click(within(unlinkedDialog).getByRole("button", { name: removeAllUnlinkedBtn }));

      await waitFor(() => {
        expect(removeAllAccountIds).toEqual(["701"]);
        expect(screen.queryByRole("alertdialog")).toBeNull();
      });

      // Linked disabled account still triggers catalog bulk enforce.
      const linkedRow = screen.getByText("Keycloak Ops").closest("tr");
      if (!linkedRow) throw new Error("Expected table row for Keycloak Ops");
      fireEvent.click(within(linkedRow).getByRole("button", { name: removeAllLinkedBtn }));

      const linkedDialog = await screen.findByRole("alertdialog");
      expect(within(linkedDialog).getByText(linkedDialogDescription)).toBeTruthy();
      fireEvent.click(within(linkedDialog).getByRole("button", { name: removeAllLinkedBtn }));

      await waitFor(() => {
        expect(enforcedAccountIds).toEqual(["702"]);
      });
    },
  );

  it.each([
    {
      locale: "en" as const,
      moreActions: "More actions",
      removeAllOne: "Remove all access (1)",
      singularDescriptions: [
        "1 open extra access item in GitLab for active.unlinked will be removed. No link to a person is required.",
        "1 open extra access item in GitLab for active.linked will be removed. No link to a person is required.",
      ],
    },
    {
      locale: "ru" as const,
      moreActions: "Ещё действия",
      removeAllOne: "Снять все доступы (1)",
      singularDescriptions: [
        "У active.unlinked в GitLab будет снят 1 открытый лишний доступ. Привязка к сотруднику не требуется.",
        "У active.linked в GitLab будет снят 1 открытый лишний доступ. Привязка к сотруднику не требуется.",
      ],
    },
  ])(
    "exposes Remove all access (1) for active accounts with N=1 and sends bulk POST in $locale",
    async ({ locale, moreActions, removeAllOne, singularDescriptions }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const enforcedAccountIds: string[] = [];
      const polledTaskIds: number[] = [];

      const items = [
        {
          ...createDriftItem({
            id: 911,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 31,
              code: "gl-active-unlinked",
              name: "GitLab Active Unlinked",
              system: gitlab,
            },
            person: undefined,
            isOwnAccount: false,
          }),
          account: {
            id: 711,
            externalId: "gl-active-unlinked-acc",
            login: "active.unlinked",
            email: "active.unlinked@example.com",
            openExtraCount: 1,
          },
        },
        {
          ...createDriftItem({
            id: 912,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 32,
              code: "gl-active-linked",
              name: "GitLab Active Linked",
              system: gitlab,
            },
            person: createPersonSummary({
              id: 52,
              login: "active.linked",
              fullName: "Active Linked",
              status: "active",
            }),
            isOwnAccount: false,
          }),
          account: {
            id: 712,
            externalId: "gl-active-linked-acc",
            login: "active.linked",
            personId: 52,
            openExtraCount: 1,
          },
        },
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
        http.post("*/api/drift/accounts/:id/enforce", ({ params }) => {
          const id = String(params.id);
          enforcedAccountIds.push(id);
          return HttpResponse.json(
            {
              tasks: [
                {
                  driftId: id === "711" ? 911 : 912,
                  taskId: id === "711" ? 5101 : 5102,
                },
              ],
            },
            { status: 202 },
          );
        }),
        http.get("*/api/tasks/:id", ({ params }) => {
          const taskId = Number(params.id);
          polledTaskIds.push(taskId);
          return HttpResponse.json(
            createTaskResponse({
              id: taskId,
              operation: "resolve_drift",
              status: "queued",
            }),
          );
        }),
      );

      renderDrift(locale);

      await screen.findByText("GitLab Active Unlinked");

      for (const [index, entitlementName] of [
        "GitLab Active Unlinked",
        "GitLab Active Linked",
      ].entries()) {
        const row = screen.getByText(entitlementName).closest("tr");
        if (!row) throw new Error(`Expected table row for ${entitlementName}`);

        fireEvent.click(within(row).getByRole("button", { name: moreActions }));
        const menuItem = await screen.findByRole("menuitem", { name: removeAllOne });
        fireEvent.click(menuItem);

        const dialog = await screen.findByRole("alertdialog");
        const expectedDescription = singularDescriptions[index];
        if (!expectedDescription) throw new Error("Expected singular description");
        expect(within(dialog).getByText(expectedDescription)).toBeTruthy();
        const confirmButton = within(dialog).getByRole("button", { name: removeAllOne });
        fireEvent.click(confirmButton);

        await waitFor(() => {
          expect(enforcedAccountIds).toHaveLength(index + 1);
          expect(polledTaskIds).toHaveLength(index + 1);
          expect(screen.queryByRole("alertdialog")).toBeNull();
        });
      }

      expect(enforcedAccountIds).toEqual(["711", "712"]);
    },
  );

  it.each([
    {
      locale: "en" as const,
      moreActions: "More actions",
      linkAction: "Link to person",
      removeAllBtn: "Remove all access",
      dialogTitle: "Link account disabled.link to person",
    },
    {
      locale: "ru" as const,
      moreActions: "Ещё действия",
      linkAction: "Привязать к\u00a0сотруднику",
      removeAllBtn: "Снять все доступы",
      dialogTitle: "Привязать учётку disabled.link к сотруднику",
    },
  ])(
    "keeps Link to person available for a disabled unlinked account with email in $locale",
    async ({ locale, moreActions, linkAction, removeAllBtn, dialogTitle }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });

      const items = [
        {
          ...createDriftItem({
            id: 921,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 41,
              code: "gl-disabled-linkable",
              name: "GitLab Disabled Linkable",
              system: gitlab,
            },
            person: undefined,
            isOwnAccount: false,
          }),
          account: {
            id: 721,
            externalId: "gl-disabled-linkable-acc",
            login: "disabled.link",
            email: "disabled.link@example.com",
            sourceState: "disabled_in_source",
            openExtraCount: 2,
          },
        },
        {
          ...createDriftItem({
            id: 922,
            kind: "extra",
            effectiveMode: "observe",
            entitlement: {
              id: 42,
              code: "gl-disabled-no-email",
              name: "GitLab Disabled No Email",
              system: gitlab,
            },
            person: undefined,
            isOwnAccount: false,
          }),
          account: {
            id: 722,
            externalId: "gl-disabled-no-email-acc",
            login: "disabled.noemail",
            sourceState: "not_in_system",
            openExtraCount: 1,
          },
        },
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
        http.get("*/api/people", () => HttpResponse.json({ items: [], nextCursor: null })),
      );

      renderDrift(locale);

      await screen.findByText("GitLab Disabled Linkable");

      const noEmailRow = screen.getByText("GitLab Disabled No Email").closest("tr");
      if (!noEmailRow) throw new Error("Expected table row for GitLab Disabled No Email");
      fireEvent.click(within(noEmailRow).getByRole("button", { name: moreActions }));
      expect(screen.queryByRole("menuitem", { name: linkAction })).toBeNull();
      expect(within(noEmailRow).queryByRole("button", { name: linkAction })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });

      const linkableRow = screen.getByText("GitLab Disabled Linkable").closest("tr");
      if (!linkableRow) throw new Error("Expected table row for GitLab Disabled Linkable");
      expect(within(linkableRow).getByRole("button", { name: removeAllBtn })).toBeTruthy();

      const directLinkButton = within(linkableRow).queryByRole("button", { name: linkAction });
      if (directLinkButton) {
        fireEvent.click(directLinkButton);
      } else {
        fireEvent.click(within(linkableRow).getByRole("button", { name: moreActions }));
        const linkMenuItem = await screen.findByRole("menuitem", { name: linkAction });
        fireEvent.click(linkMenuItem);
      }

      expect(await screen.findByText(dialogTitle)).toBeTruthy();
    },
  );
});
