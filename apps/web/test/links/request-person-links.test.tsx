import {
  createEffectiveSettings,
  createMeResponse,
  createPersonSummary,
  createRequestDetail,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { effectiveSettingsQueryOptions } from "../../src/services";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

it.each(["all", "admins"] as const)(
  "shows requester and recipient in the request header at access visibility %s",
  async (accessVisibility) => {
    const me = createMeResponse({ role: "user", locale: "en" });
    const author = createSecondPersonSummary();
    const beneficiary = createPersonSummary({ id: 42, fullName: "Sam Lee" });
    const detail = createRequestDetail({ author, beneficiary, canCancel: false });
    const settings = createEffectiveSettings({ accessVisibility, requestVisibility: "all" });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(me)),
      http.get(`*/api/requests/${detail.id}`, () => HttpResponse.json(detail)),
      http.get("*/api/settings/effective", () => HttpResponse.json(settings)),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [`/requests/${detail.id}`] }),
      context: { productName: "dopusk" },
    });
    const queryClient = createQueryClient({ retry: false });
    await queryClient.fetchQuery(effectiveSettingsQueryOptions());
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: "Items" });
    const header = container.querySelector<HTMLElement>(".request-page-head .who");
    if (!header) throw new Error("Missing request participants");
    for (const person of [author, beneficiary]) {
      const label = within(header).getByText(person.fullName);
      expect(label.closest("a")?.getAttribute("href") ?? null).toBe(
        accessVisibility === "all" ? `/people/${person.id}` : null,
      );
    }
  },
);
