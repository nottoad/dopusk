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
import { resolveAuditReason } from "../../src/features/audit/auditFormat";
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

const gitlab = createSystemSummaryRef({ code: "gitlab", name: "GitLab", mark: 1 });
const backend = { id: 20, code: "gl-backend", name: "Backend Group", system: gitlab };

function missingItem(id: number, personId: number, fullName: string, extra = {}) {
  return createDriftItem({
    id,
    kind: "missing",
    system: gitlab,
    entitlement: backend,
    effectiveMode: "observe",
    account: { id: 300 + id, externalId: `gl-${id}`, login: `user.${id}`, personId },
    person: createPersonSummary({ id: personId, login: `user.${id}`, fullName }),
    grantId: 500 + id,
    isOwnAccount: false,
    ...extra,
  });
}

describe("accepting level-mismatch drift in Reconciliation", () => {
  it.each([
    {
      locale: "en" as const,
      moreActions: "More actions",
      accept: "Accept",
      grantAgain: "Grant again",
      title: "Accept the Maintainer level in Backend Group for Level Holder?",
      description: /from Developer to Maintainer/,
      confirm: "Accept level",
      closedTab: "Closed",
      closedText: "accepted: access level set to Maintainer",
    },
    {
      locale: "ru" as const,
      moreActions: "Ещё действия",
      accept: "Принять",
      grantAgain: "Выдать снова",
      title: "Принять уровень «Maintainer» в Backend Group у Level Holder?",
      description: /изменится с «Developer» на «Maintainer»/,
      confirm: "Принять уровень",
      closedTab: "Закрытые",
      closedText: "принято: уровень доступа — Maintainer",
    },
  ])(
    "offers Accept only on a level mismatch and confirms the level change in $locale",
    async ({
      locale,
      moreActions,
      accept,
      grantAgain,
      title,
      description,
      confirm,
      closedTab,
      closedText,
    }) => {
      const level = { actual: "maintainer", expected: "developer" };
      const levelItem = missingItem(601, 11, "Level Holder", { level, actualLevel: "maintainer" });
      const bareItem = missingItem(602, 12, "Bare Holder");
      const ownItem = missingItem(603, 13, "Own Holder", { level, isOwnAccount: true });
      const disabledItem = missingItem(604, 14, "Disabled Holder", {
        level,
        person: createPersonSummary({
          id: 14,
          login: "user.604",
          fullName: "Disabled Holder",
          status: "disabled",
        }),
      });
      const closedItem = missingItem(605, 15, "Closed Holder", {
        level,
        actualLevel: "maintainer",
        resolvedAt: "2026-12-01T10:00:00Z",
        resolution: "accepted",
      });
      const acceptedIds: number[] = [];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(
            createReconcileSummaryResponse({
              systems: [
                {
                  system: gitlab,
                  ceiling: "observe",
                  snapshotAt: "2026-12-01T09:00:00Z",
                  snapshotMissing: false,
                  openDriftCount: 4,
                },
              ],
            }),
          ),
        ),
        http.get("*/api/drift", ({ request }) => {
          const open = new URL(request.url).searchParams.get("open");
          return HttpResponse.json({
            items: open === "true" ? [levelItem, bareItem, ownItem, disabledItem] : [closedItem],
            nextCursor: null,
          });
        }),
        http.post("*/api/drift/:id/accept", ({ params }) => {
          acceptedIds.push(Number(params.id));
          return HttpResponse.json({
            drift: { ...levelItem, resolution: "accepted", resolvedAt: "2026-12-01T10:00:00Z" },
            grantId: levelItem.grantId,
          });
        }),
      );

      renderDrift(locale);

      const rowOf = async (name: string) => {
        const row = (await screen.findByRole("link", { name })).closest("tr");
        if (!row) throw new Error(`Expected a row for ${name}`);
        return row;
      };

      // A true missing item, an own account and a disabled person offer no Accept.
      expect(
        within(await rowOf("Bare Holder")).queryByRole("button", { name: moreActions }),
      ).toBeNull();
      expect(
        within(await rowOf("Own Holder")).queryByRole("button", { name: moreActions }),
      ).toBeNull();
      expect(
        within(await rowOf("Disabled Holder")).queryByRole("button", { name: moreActions }),
      ).toBeNull();

      // The level mismatch keeps "Grant again" and adds Accept next to it.
      const row = await rowOf("Level Holder");
      expect(within(row).getByRole("button", { name: grantAgain })).toBeTruthy();
      fireEvent.click(within(row).getByRole("button", { name: moreActions }));
      fireEvent.click(await screen.findByRole("menuitem", { name: accept }));

      const dialog = await screen.findByRole("alertdialog");
      expect(
        within(dialog).getByText((text) => text.replaceAll("\u00a0", " ") === title),
      ).toBeTruthy();
      expect(within(dialog).getByText(description)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
      await waitFor(() => {
        expect(acceptedIds).toEqual([601]);
        expect(screen.queryByRole("alertdialog")).toBeNull();
      });

      // An accepted level mismatch is described as a level change, not as an imported record.
      fireEvent.click(screen.getByRole("tab", { name: closedTab }));
      const closedRow = await rowOf("Closed Holder");
      expect(within(closedRow).getByText(closedText)).toBeTruthy();
    },
  );
});

describe("audit text for an accepted level mismatch", () => {
  // Same shape as the audit details written by acceptDrift for a level mismatch.
  const details = { reason: "level_accepted", previousLevel: "developer", level: "maintainer" };

  it("says the level was set, with no placeholder left, instead of an imported record", () => {
    expect(resolveAuditReason(details, "en")).toBe("accepted: access level set to maintainer");
    const ru = resolveAuditReason(details, "ru");
    expect(ru).toContain("maintainer");
    expect(ru).not.toContain("{");
  });
});
