import {
  createDriftItem,
  createGitLabSystemRef,
  createMeResponse,
  createPersonSummary,
  createReconcileSummaryResponse,
  createSystemSummaryRef,
  createTaskAccepted,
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

describe("drift account state rows, actions, and dialogs", () => {
  it.each([
    {
      locale: "en" as const,
      kindLabel: "account state",
      disabledInSystemNote: "Account disabled in GitLab",
      enabledOutsideNote: "Account enabled outside dopusk",
      enableBtn: "Enable account",
      disableBtn: "Disable account",
      enableTitle: "Enable account for Maria Orlova?",
      enableDesc: "Account maria.orlova will be enabled in GitLab.",
      enableCancel: "Back",
      enableToast: "Account enabled: maria.orlova",
      disableTitle: "Disable account for Ivan Petrov?",
      disableDesc:
        "Account ivan.petrov will be disabled in Keycloak. The person is already disabled in dopusk.",
      disableCancel: "Keep",
      disableToast: "Account disabled: ivan.petrov",
    },
    {
      locale: "ru" as const,
      kindLabel: "состояние учётной записи",
      disabledInSystemNote: "Учётная запись отключена в GitLab",
      enabledOutsideNote: "Учётная запись включена вне dopusk",
      enableBtn: "Включить учётку",
      disableBtn: "Отключить учётку",
      enableTitle: "Включить учётную запись Maria Orlova?",
      enableDesc: "Учётная запись maria.orlova будет включена в GitLab.",
      enableCancel: "Назад",
      enableToast: "Учётная запись включена: maria.orlova",
      disableTitle: "Отключить учётную запись Ivan Petrov?",
      disableDesc:
        "Учётная запись ivan.petrov будет отключена в Keycloak. Сотрудник уже отключён в dopusk.",
      disableCancel: "Оставить",
      disableToast: "Учётная запись отключена: ivan.petrov",
    },
  ])(
    "renders A2/B2 rows in observe and enforce modes and confirms POST /api/drift/:id/enforce in $locale",
    async ({
      locale,
      kindLabel,
      disabledInSystemNote,
      enabledOutsideNote,
      enableBtn,
      disableBtn,
      enableTitle,
      enableDesc,
      enableCancel,
      enableToast,
      disableTitle,
      disableDesc,
      disableCancel,
      disableToast,
    }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const keycloak = createSystemSummaryRef({ code: "keycloak", name: "Keycloak", mark: 0 });
      const enforcedIds: string[] = [];

      const items = [
        createDriftItem({
          id: 409,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          effectiveMode: "observe",
          account: {
            id: 311,
            externalId: "gl-user-maria",
            login: "maria.orlova",
            email: "maria.orlova@example.com",
            personId: 6,
            sourceState: "disabled_in_source",
          },
          person: createPersonSummary({
            id: 6,
            login: "maria.orlova",
            fullName: "Maria Orlova",
            status: "active",
          }),
          accountState: {
            actualEnabled: false,
            expectedEnabled: true,
            supported: true,
          },
          isOwnAccount: false,
        }),
        createDriftItem({
          id: 410,
          kind: "account",
          system: keycloak,
          entitlement: undefined,
          effectiveMode: "enforce",
          account: {
            id: 312,
            externalId: "kc-user-ivan",
            login: "ivan.petrov",
            email: "ivan.petrov@example.com",
            personId: 7,
          },
          person: createPersonSummary({
            id: 7,
            login: "ivan.petrov",
            fullName: "Ivan Petrov",
            status: "disabled",
          }),
          accountState: {
            actualEnabled: true,
            expectedEnabled: false,
            supported: true,
          },
          isOwnAccount: false,
        }),
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
        http.post("*/api/drift/:id/enforce", ({ params }) => {
          const id = String(params.id);
          enforcedIds.push(id);
          return HttpResponse.json(createTaskAccepted({ taskId: id === "409" ? 6101 : 6102 }), {
            status: 202,
          });
        }),
        http.get("*/api/tasks/:id", ({ params }) => {
          const taskId = Number(params.id);
          return HttpResponse.json(
            createTaskResponse({
              id: taskId,
              operation: taskId === 6101 ? "enable_account" : "disable_account",
              status: "done",
            }),
          );
        }),
      );

      renderDrift(locale);

      const mariaLink = await screen.findByRole("link", { name: "Maria Orlova" });
      expect(mariaLink.getAttribute("href")).toBe("/people/6");
      const ivanLink = screen.getByRole("link", { name: "Ivan Petrov" });
      expect(ivanLink.getAttribute("href")).toBe("/people/7");

      const mariaRow = mariaLink.closest("tr");
      const ivanRow = ivanLink.closest("tr");
      if (!mariaRow || !ivanRow) throw new Error("Expected table rows");

      expect(within(mariaRow).getAllByText(kindLabel).length).toBeGreaterThan(0);
      expect(within(mariaRow).getByText(disabledInSystemNote)).toBeTruthy();
      expect(within(ivanRow).getAllByText(kindLabel).length).toBeGreaterThan(0);
      expect(within(ivanRow).getByText(enabledOutsideNote)).toBeTruthy();

      fireEvent.click(within(mariaRow).getByRole("button", { name: enableBtn }));
      const enableDialog = await screen.findByRole("alertdialog");
      expect(within(enableDialog).getByText(enableTitle)).toBeTruthy();
      expect(within(enableDialog).getByText(enableDesc)).toBeTruthy();
      expect(within(enableDialog).getByRole("button", { name: enableCancel })).toBeTruthy();
      fireEvent.click(within(enableDialog).getByRole("button", { name: enableBtn }));

      await waitFor(() => {
        expect(enforcedIds).toEqual(["409"]);
      });
      await screen.findByText(enableToast);

      fireEvent.click(within(ivanRow).getByRole("button", { name: disableBtn }));
      const disableDialog = await screen.findByRole("alertdialog");
      expect(within(disableDialog).getByText(disableTitle)).toBeTruthy();
      expect(within(disableDialog).getByText(disableDesc)).toBeTruthy();
      expect(within(disableDialog).getByRole("button", { name: disableCancel })).toBeTruthy();
      fireEvent.click(within(disableDialog).getByRole("button", { name: disableBtn }));

      await waitFor(() => {
        expect(enforcedIds).toEqual(["409", "410"]);
      });
      await screen.findByText(disableToast);
    },
  );

  it.each([
    {
      locale: "en" as const,
      enableBtn: "Enable account",
      disableBtn: "Disable account",
      retryBtn: "Retry",
      ownAccountHint: "another admin decides",
      unsupportedNote: "Change account state in Grafana manually",
      unsupportedHint: "The system does not support this account action.",
      protectedReason: "A protected account cannot be changed",
      notEnforcedStatus: "not enforced",
      systemDeniedReason: "the system denied the operation",
    },
    {
      locale: "ru" as const,
      enableBtn: "Включить учётку",
      disableBtn: "Отключить учётку",
      retryBtn: "Повторить",
      ownAccountHint: "решает другой администратор",
      unsupportedNote: "Измените состояние учётной записи в Grafana вручную",
      unsupportedHint: "Система не\u00a0поддерживает это действие с\u00a0учётной записью.",
      protectedReason: "Защищённую учётную запись менять нельзя",
      notEnforcedStatus: "не приведено",
      systemDeniedReason: "система отклонила операцию",
    },
  ])(
    "handles own account, unsupported connector, error dialog, and Retry in $locale",
    async ({
      locale,
      enableBtn,
      disableBtn,
      retryBtn,
      ownAccountHint,
      unsupportedNote,
      unsupportedHint,
      protectedReason,
      notEnforcedStatus,
      systemDeniedReason,
    }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const grafana = createSystemSummaryRef({ code: "grafana", name: "Grafana", mark: 3 });

      const items = [
        createDriftItem({
          id: 411,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          effectiveMode: "observe",
          account: {
            id: 321,
            externalId: "gl-own-enable",
            login: "elena.sokolova",
            personId: 1,
          },
          person: createPersonSummary({
            id: 1,
            login: "elena.sokolova",
            fullName: "Elena Sokolova",
            status: "active",
          }),
          accountState: {
            actualEnabled: false,
            expectedEnabled: true,
            supported: true,
          },
          isOwnAccount: true,
        }),
        createDriftItem({
          id: 412,
          kind: "account",
          system: grafana,
          entitlement: undefined,
          effectiveMode: "observe",
          account: {
            id: 322,
            externalId: "gf-unsupported",
            login: "pavel.smirnov",
            personId: 8,
          },
          person: createPersonSummary({
            id: 8,
            login: "pavel.smirnov",
            fullName: "Pavel Smirnov",
            status: "disabled",
          }),
          accountState: {
            actualEnabled: true,
            expectedEnabled: false,
            supported: false,
          },
          isOwnAccount: false,
        }),
        createDriftItem({
          id: 413,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          effectiveMode: "observe",
          account: {
            id: 323,
            externalId: "gl-retry",
            login: "olga.novikova",
            personId: 9,
          },
          person: createPersonSummary({
            id: 9,
            login: "olga.novikova",
            fullName: "Olga Novikova",
            status: "active",
          }),
          accountState: {
            actualEnabled: false,
            expectedEnabled: true,
            supported: true,
          },
          lastError: "system_denied",
          isOwnAccount: false,
        }),
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
        http.post("*/api/drift/:id/enforce", () =>
          HttpResponse.json(
            {
              code: "conflict",
              message: "Protected account",
              details: { reason: "protected_account" },
            },
            { status: 409 },
          ),
        ),
      );

      renderDrift(locale);

      const ownRow = (await screen.findByText("elena.sokolova")).closest("tr");
      const unsupportedRow = screen.getByText("pavel.smirnov").closest("tr");
      const retryRow = screen.getByText("olga.novikova").closest("tr");
      if (!ownRow || !unsupportedRow || !retryRow) throw new Error("Expected rows");

      const ownButton = within(ownRow).getByRole("button", {
        name: enableBtn,
      }) as HTMLButtonElement;
      expect(ownButton.disabled).toBe(true);
      expect(within(ownRow).getByRole("button", { name: ownAccountHint })).toBeTruthy();

      const unsupportedButton = within(unsupportedRow).getByRole("button", {
        name: disableBtn,
      }) as HTMLButtonElement;
      expect(unsupportedButton.disabled).toBe(true);
      expect(within(unsupportedRow).getByText(unsupportedNote)).toBeTruthy();
      expect(within(unsupportedRow).getByRole("button", { name: unsupportedHint })).toBeTruthy();

      expect(within(retryRow).getByText(notEnforcedStatus)).toBeTruthy();
      expect(within(retryRow).getByText(systemDeniedReason)).toBeTruthy();
      const retryButton = within(retryRow).getByRole("button", { name: retryBtn });
      fireEvent.click(retryButton);

      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: retryBtn }));
      expect(await within(dialog).findByText(protectedReason)).toBeTruthy();
    },
  );

  it.each([
    {
      locale: "en" as const,
      enabledText: "account enabled",
      disabledText: "account disabled",
      disappearedText: "resolved on its own",
      forbiddenText: "granted again",
    },
    {
      locale: "ru" as const,
      enabledText: "учётная запись включена",
      disabledText: "учётная запись отключена",
      disappearedText: "исчезло само",
      forbiddenText: "выдано заново",
    },
  ])(
    "renders accurate closed-row resolution for kind=account in $locale",
    async ({ locale, enabledText, disabledText, disappearedText, forbiddenText }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const items = [
        createDriftItem({
          id: 394,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          account: { id: 313, externalId: "gl-closed-1", login: "pavel.smirnov", personId: 8 },
          person: createPersonSummary({
            id: 8,
            login: "pavel.smirnov",
            fullName: "Pavel Smirnov",
            status: "active",
          }),
          accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
          resolvedAt: "2026-11-26T09:10:00Z",
          resolution: "enforced",
        }),
        createDriftItem({
          id: 395,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          account: { id: 314, externalId: "gl-closed-2", login: "nikita.frolov", personId: 9 },
          person: createPersonSummary({
            id: 9,
            login: "nikita.frolov",
            fullName: "Nikita Frolov",
            status: "disabled",
          }),
          accountState: { actualEnabled: true, expectedEnabled: false, supported: true },
          resolvedAt: "2026-11-26T10:10:00Z",
          resolution: "enforced",
        }),
        createDriftItem({
          id: 396,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          account: { id: 315, externalId: "gl-closed-3", login: "dmitry.volkov", personId: 4 },
          person: createPersonSummary({
            id: 4,
            login: "dmitry.volkov",
            fullName: "Dmitry Volkov",
            status: "active",
          }),
          accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
          resolvedAt: "2026-11-26T11:10:00Z",
          resolution: "disappeared",
        }),
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(createReconcileSummaryResponse()),
        ),
        http.get("*/api/drift", () => HttpResponse.json({ items, nextCursor: null })),
      );

      renderDrift(locale, "/drift?tab=closed");

      await screen.findByText("Pavel Smirnov");
      expect(screen.getByText(enabledText)).toBeTruthy();
      expect(screen.getByText(disabledText)).toBeTruthy();
      expect(screen.getByText(disappearedText)).toBeTruthy();
      expect(screen.queryByText(forbiddenText)).toBeNull();
    },
  );

  it.each([
    {
      locale: "en" as const,
      unsupportedNote: "Change account state in Grafana manually",
      nextRunDisable: "will be disabled on the next run",
      nextRunEnable: "will be enabled on the next run",
      observeOnly: "Review the drift and resolve it manually.",
    },
    {
      locale: "ru" as const,
      unsupportedNote: "Измените состояние учётной записи в Grafana вручную",
      nextRunDisable: "будет отключена при следующем прогоне",
      nextRunEnable: "будет включена при следующем прогоне",
      observeOnly: "Проверьте расхождение и устраните его вручную.",
    },
  ])(
    "shows next-run auto-enforcement for supported enforce account drift and hides unsupported note on Closed tab in $locale",
    async ({ locale, unsupportedNote, nextRunDisable, nextRunEnable, observeOnly }) => {
      const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
      const keycloak = createSystemSummaryRef({ code: "keycloak", name: "Keycloak", mark: 0 });
      const grafana = createSystemSummaryRef({ code: "grafana", name: "Grafana", mark: 3 });

      const openItems = [
        createDriftItem({
          id: 501,
          kind: "account",
          system: gitlab,
          entitlement: undefined,
          effectiveMode: "enforce",
          account: { id: 401, externalId: "gl-enf-enable", login: "active.enf", personId: 6 },
          person: createPersonSummary({
            id: 6,
            login: "active.enf",
            fullName: "Active Enforce",
            status: "active",
          }),
          accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
          isOwnAccount: false,
        }),
        createDriftItem({
          id: 502,
          kind: "account",
          system: keycloak,
          entitlement: undefined,
          effectiveMode: "enforce",
          account: { id: 402, externalId: "kc-enf-disable", login: "disabled.enf", personId: 7 },
          person: createPersonSummary({
            id: 7,
            login: "disabled.enf",
            fullName: "Disabled Enforce",
            status: "disabled",
          }),
          accountState: { actualEnabled: true, expectedEnabled: false, supported: true },
          isOwnAccount: false,
        }),
        createDriftItem({
          id: 503,
          kind: "account",
          system: grafana,
          entitlement: undefined,
          effectiveMode: "enforce",
          account: { id: 403, externalId: "gf-enf-unsup", login: "unsup.enf", personId: 8 },
          person: createPersonSummary({
            id: 8,
            login: "unsup.enf",
            fullName: "Unsupported Enforce",
            status: "disabled",
          }),
          accountState: { actualEnabled: true, expectedEnabled: false, supported: false },
          isOwnAccount: false,
        }),
      ];

      const closedItems = [
        createDriftItem({
          id: 504,
          kind: "account",
          system: grafana,
          entitlement: undefined,
          effectiveMode: "observe",
          account: { id: 404, externalId: "gf-closed-unsup", login: "closed.unsup", personId: 9 },
          person: createPersonSummary({
            id: 9,
            login: "closed.unsup",
            fullName: "Closed Unsupported",
            status: "disabled",
          }),
          accountState: { actualEnabled: true, expectedEnabled: false, supported: false },
          resolvedAt: "2026-11-26T12:00:00Z",
          resolution: "disappeared",
          isOwnAccount: false,
        }),
      ];

      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
        http.get("*/api/reconcile/summary", () =>
          HttpResponse.json(
            createReconcileSummaryResponse({
              systems: [
                {
                  system: gitlab,
                  ceiling: "enforce",
                  snapshotAt: "2026-11-26T11:00:00Z",
                  snapshotMissing: false,
                  openDriftCount: 1,
                },
                {
                  system: keycloak,
                  ceiling: "enforce",
                  snapshotAt: "2026-11-26T11:00:00Z",
                  snapshotMissing: false,
                  openDriftCount: 1,
                },
                {
                  system: grafana,
                  ceiling: "enforce",
                  snapshotAt: "2026-11-26T11:00:00Z",
                  snapshotMissing: false,
                  openDriftCount: 1,
                },
              ],
            }),
          ),
        ),
        http.get("*/api/drift", ({ request }) => {
          const open = new URL(request.url).searchParams.get("open");
          return HttpResponse.json({
            items: open === "false" ? closedItems : openItems,
            nextCursor: null,
          });
        }),
      );

      renderDrift(locale);

      const enableRow = (await screen.findByText("Active Enforce")).closest("tr");
      const disableRow = screen.getByText("Disabled Enforce").closest("tr");
      const unsupRow = screen.getByText("Unsupported Enforce").closest("tr");
      if (!enableRow || !disableRow || !unsupRow) throw new Error("Expected rows");

      expect(within(enableRow).getByText(nextRunEnable)).toBeTruthy();
      expect(within(enableRow).queryByText(observeOnly)).toBeNull();
      expect(within(disableRow).getByText(nextRunDisable)).toBeTruthy();
      expect(within(disableRow).queryByText(observeOnly)).toBeNull();
      expect(within(unsupRow).getByText(observeOnly)).toBeTruthy();
      expect(within(unsupRow).getByText(unsupportedNote)).toBeTruthy();

      fireEvent.click(screen.getByRole("tab", { name: locale === "ru" ? "Закрытые" : "Closed" }));
      await screen.findByText("Closed Unsupported");
      expect(screen.queryByText(unsupportedNote)).toBeNull();
    },
  );

  it("filters by kind=account and keeps account rows visible when table is grouped (>= 7 rows)", async () => {
    const gitlab = createGitLabSystemRef({ code: "gitlab", name: "GitLab" });
    const requestedKinds: Array<string | null> = [];
    const mixedItems = [
      ...Array.from({ length: 6 }, (_, index) =>
        createDriftItem({
          id: 700 + index,
          kind: index % 2 === 0 ? "extra" : "missing",
          system: gitlab,
        }),
      ),
      createDriftItem({
        id: 707,
        kind: "account",
        system: gitlab,
        entitlement: undefined,
        account: {
          id: 777,
          externalId: "gl-grouped-acc",
          login: "grouped.account",
          personId: 10,
        },
        person: createPersonSummary({
          id: 10,
          login: "grouped.account",
          fullName: "Grouped Account Person",
          status: "active",
        }),
        accountState: {
          actualEnabled: false,
          expectedEnabled: true,
          supported: true,
        },
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/reconcile/summary", () =>
        HttpResponse.json(createReconcileSummaryResponse()),
      ),
      http.get("*/api/drift", ({ request }) => {
        const url = new URL(request.url);
        const kind = url.searchParams.get("kind");
        requestedKinds.push(kind);
        const filtered = kind ? mixedItems.filter((item) => item.kind === kind) : mixedItems;
        return HttpResponse.json({ items: filtered, nextCursor: null });
      }),
    );

    renderDrift("en");

    expect(await screen.findByText("Grouped Account Person")).toBeTruthy();

    fireEvent.click(screen.getByRole("combobox", { name: "Kind" }));
    const accountOption = await screen.findByRole("option", { name: "Account state" });
    fireEvent.pointerDown(accountOption);
    fireEvent.mouseDown(accountOption);
    fireEvent.click(accountOption);

    await waitFor(() => {
      expect(requestedKinds).toContain("account");
    });
    expect(await screen.findByText("Grouped Account Person")).toBeTruthy();
  });
});
