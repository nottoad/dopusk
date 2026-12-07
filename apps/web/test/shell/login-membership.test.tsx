import type { Locale } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderLogin(initialPath: string, initialLocale: Locale) {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={initialLocale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("LoginView membership_required refusal", () => {
  it("renders English and Russian messages for membership_required on error and reason query parameters", async () => {
    const cases: Array<[Locale, string, string]> = [
      [
        "en",
        "Sign-in denied",
        "Your sign-in account does not have the required membership. Contact an admin.",
      ],
      [
        "ru",
        "Вход запрещён",
        "У\u00a0учётной записи входа нет нужного членства. Обратитесь к\u00a0администратору.",
      ],
    ];

    for (const [locale, expectedTitle, expectedText] of cases) {
      for (const path of [
        "/login?error=membership_required",
        "/login?reason=membership_required",
      ]) {
        renderLogin(path, locale);
        await waitFor(() => {
          expect(screen.getByText(expectedTitle)).toBeDefined();
          expect(screen.getByText(expectedText, { normalizer: (text) => text })).toBeDefined();
        });
        expect(screen.queryByRole("navigation")).toBeNull();
        cleanup();
      }
    }
  });
});
