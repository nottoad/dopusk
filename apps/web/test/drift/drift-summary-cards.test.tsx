import {
  createMeResponse,
  createReconcileRun,
  createReconcileSummaryResponse,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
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

describe("@dopusk/web drift summary cards", () => {
  it.each([
    {
      locale: "en" as const,
      enforceBadge: "Auto",
      observeBadge: "Observe",
      offBadge: "Off",
      noDrift: "No drift",
      twoDrift: "2 drift items",
      footerNote:
        "Observe records drift without automatic enforcement. Auto removes extra access and restores missing access. Off disables reconciliation.",
      footerNoteText:
        "Observe records drift without automatic enforcement. Auto removes extra access and restores missing access. Off disables reconciliation.",
    },
    {
      locale: "ru" as const,
      enforceBadge: "Авто",
      observeBadge: "Наблюдение",
      offBadge: "Выкл",
      noDrift: "Расхождений нет",
      twoDrift: "2 расхождения",
      footerNote:
        "Наблюдение\u00a0— только запись расхождений; Авто\u00a0— снятие лишнего и\u00a0повторная выдача; Выкл\u00a0— сверка остановлена.",
      footerNoteText:
        "Наблюдение — только запись расхождений; Авто — снятие лишнего и повторная выдача; Выкл — сверка остановлена.",
    },
  ])(
    "renders .drift-sys-grid compact cards with mode badges, mini-bar, and single PanelFooter note in $locale",
    async ({
      locale,
      enforceBadge,
      observeBadge,
      offBadge,
      noDrift,
      twoDrift,
      footerNote,
      footerNoteText,
    }) => {
      const summary = createReconcileSummaryResponse({
        systems: [
          {
            system: { code: "keycloak", name: "Keycloak", mark: 0 },
            ceiling: "enforce",
            lastRun: createReconcileRun({
              id: 1,
              system: { code: "keycloak", name: "Keycloak", mark: 0 },
              status: "done",
              finishedAt: "2026-11-27T12:35:00Z",
              entitlementsChecked: 20,
            }),
            snapshotAt: "2026-11-27T12:40:00Z",
            snapshotMissing: false,
            openDriftCount: 0,
          },
          {
            system: { code: "gitlab", name: "GitLab", mark: 1 },
            ceiling: "observe",
            lastRun: createReconcileRun({
              id: 2,
              system: { code: "gitlab", name: "GitLab", mark: 1 },
              status: "done",
              finishedAt: "2026-11-27T12:30:00Z",
              entitlementsChecked: 10,
            }),
            snapshotAt: "2026-11-27T12:40:00Z",
            snapshotMissing: false,
            openDriftCount: 2,
          },
          {
            system: { code: "grafana", name: "Grafana", mark: 2 },
            ceiling: "off",
            lastRun: undefined,
            snapshotAt: null,
            snapshotMissing: true,
            openDriftCount: 0,
          },
        ],
      });

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () => HttpResponse.json(summary)),
        http.get("*/api/drift", () => HttpResponse.json({ items: [], nextCursor: null })),
      );

      const router = createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: ["/drift"] }),
        context: { productName: "dopusk" },
      });

      const { container } = render(
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <I18nProvider initialLocale={locale}>
            <ToastProvider closeLabel="Close">
              <RouterProvider router={router} />
            </ToastProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );

      await screen.findAllByText("Keycloak");

      const grid = container.querySelector(".drift-sys-grid");
      expect(grid).not.toBeNull();

      const cards = Array.from(grid?.querySelectorAll(".drift-sys-card") ?? []);
      expect(cards).toHaveLength(3);

      const [kcCard, glCard, grCard] = cards;
      if (!kcCard || !glCard || !grCard) throw new Error("Expected 3 system cards");

      expect(within(kcCard as HTMLElement).getByText(enforceBadge)).toBeDefined();
      expect(within(kcCard as HTMLElement).getByText(noDrift)).toBeDefined();
      expect(kcCard.querySelector(".drift-sys-bar-fill")).not.toBeNull();

      expect(within(glCard as HTMLElement).getByText(observeBadge)).toBeDefined();
      expect(within(glCard as HTMLElement).getByText(twoDrift)).toBeDefined();
      expect(glCard.querySelector(".drift-sys-bar-fill.warn")).not.toBeNull();

      expect(within(grCard as HTMLElement).getByText(offBadge)).toBeDefined();

      const panel = grid?.closest(".panel");
      const footer = panel?.querySelector(".panel-f");
      expect(footer?.textContent).toBe(footerNote);
      expect(screen.getAllByText(footerNoteText)).toHaveLength(1);
    },
  );
});
