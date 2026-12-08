import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
  vi.restoreAllMocks();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function mockBrowserLanguages(languages: readonly string[], language: string) {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
  vi.spyOn(navigator, "language", "get").mockReturnValue(language);
}

function renderLoginWithoutInitialLocale() {
  const history = createMemoryHistory({ initialEntries: ["/login"] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("LoginView pre-sign-in browser language fallback", () => {
  it.each([
    [["zh-CN"], "zh-CN"],
    [["ja"], "ja"],
    [["de-DE"], "de-DE"],
    [["fr-FR"], "fr-FR"],
    [[], ""],
  ])(
    "falls back to English before sign-in for browser locales %j (%s)",
    async (languages, language) => {
      mockBrowserLanguages(languages, language);
      renderLoginWithoutInitialLocale();
      await waitFor(() => {
        expect(
          screen.getByText("Access that is requested, approved, granted and revoked on time."),
        ).toBeDefined();
      });
      expect(document.documentElement.lang).toBe("en");
    },
  );

  it("picks Russian before sign-in when the browser prefers Russian", async () => {
    mockBrowserLanguages(["ru-RU"], "ru-RU");
    renderLoginWithoutInitialLocale();
    await waitFor(() => {
      expect(
        screen.getByText(
          "Доступы, которые запрашивают, согласуют, выдают и\u00a0отзывают вовремя.",
          { normalizer: (text) => text },
        ),
      ).toBeDefined();
    });
    expect(document.documentElement.lang).toBe("ru");
  });

  it("picks Russian from navigator.language when navigator.languages is empty", async () => {
    mockBrowserLanguages([], "ru");
    renderLoginWithoutInitialLocale();
    await waitFor(() => {
      expect(
        screen.getByText(
          "Доступы, которые запрашивают, согласуют, выдают и\u00a0отзывают вовремя.",
          { normalizer: (text) => text },
        ),
      ).toBeDefined();
    });
    expect(document.documentElement.lang).toBe("ru");
  });
});
