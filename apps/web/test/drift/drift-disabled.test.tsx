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
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
      removeAllBtn: "Remove all access (2)",
      observeHint: "In observe mode, dopusk does not remove access automatically",
      unlinkedHint: "link it to a person first",
    },
    {
      locale: "ru" as const,
      disabledInSource: "Отключена в\u00a0GitLab",
      disabledByDopusk: "Отключена dopusk",
      notInSystem: "Нет в\u00a0системе",
      removeAllBtn: "Снять все доступы (2)",
      observeHint: "В\u00a0режиме наблюдения dopusk сам не\u00a0снимает доступ",
      unlinkedHint: "сначала привяжите к\u00a0сотруднику",
    },
  ])(
    "renders the three account state badges, observe hint, and triggers bulk enforce in $locale",
    async ({
      locale,
      disabledInSource,
      disabledByDopusk,
      notInSystem,
      removeAllBtn,
      observeHint,
      unlinkedHint,
    }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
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
        http.post("*/api/drift/accounts/:id/enforce", ({ params }) => {
          enforcedAccountIds.push(String(params.id));
          return HttpResponse.json(
            {
              tasks: [
                { driftId: 901, taskId: 5001 },
                { driftId: 904, taskId: 5002 },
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
              status: "done",
            }),
          ),
        ),
      );

      renderDrift(locale);

      await screen.findByText("GitLab Backend");

      expect(screen.getByText(disabledInSource)).toBeTruthy();
      expect(screen.getByText(disabledByDopusk)).toBeTruthy();
      expect(screen.getByText(notInSystem)).toBeTruthy();
      expect(screen.queryByText(unlinkedHint)).toBeNull();
      expect(screen.getAllByText(observeHint).length).toBeGreaterThan(0);

      const actionButton = screen.getByRole("button", { name: removeAllBtn });
      fireEvent.click(actionButton);

      const dialogButtons = await screen.findAllByRole("button", { name: removeAllBtn });
      const confirmButton = dialogButtons[dialogButtons.length - 1];
      if (!confirmButton) throw new Error("Expected confirmation button");
      fireEvent.click(confirmButton);

      await waitFor(() => {
        expect(enforcedAccountIds).toEqual(["701"]);
      });
    },
  );
});
