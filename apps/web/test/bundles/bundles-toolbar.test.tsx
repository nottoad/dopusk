import { createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { createBundleMockHandlers } from "../../src/mocks/bundles";
import { getMockController, resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

function renderBundles(entry = "/catalog?tab=bundles") {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    ...createBundleMockHandlers(getMockController().handlerMap),
  );
  const history = createMemoryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { router };
}

describe("@dopusk/web bundles filter toolbar", () => {
  it("renders single-row toolbar tiers, short retired checkbox with full title, conditional Reset, and FiltersDrawer", async () => {
    const { router } = renderBundles();
    await screen.findByText("Developer onboarding");

    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    expect(toolbar).not.toBeNull();
    if (!toolbar) return;

    const searchWrap = toolbar.querySelector<HTMLElement>(".tb-q");
    expect(searchWrap).not.toBeNull();

    const retiredWrap = toolbar.querySelector<HTMLElement>(".tb-1");
    expect(retiredWrap).not.toBeNull();
    expect(retiredWrap?.getAttribute("title")).toBe("Show retired");
    expect(within(toolbar).getByRole("checkbox", { name: "Retired" })).toBeDefined();

    // Reset button is hidden at rest.
    expect(toolbar.querySelector(".tb-x")).toBeNull();

    const filtersBtn = toolbar.querySelector<HTMLButtonElement>(".tb-filters");
    expect(filtersBtn).not.toBeNull();
    expect(filtersBtn?.classList.contains("at-mobile")).toBe(true);
    expect(filtersBtn?.classList.contains("at-compact")).toBe(false);

    // Toggle retired -> Reset appears and Filters shows count 1.
    fireEvent.click(within(toolbar).getByText("Retired"));
    const resetBtn = within(toolbar).getByRole("button", { name: "Reset filters" });
    expect(resetBtn.classList.contains("tb-x")).toBe(true);
    expect(resetBtn.textContent).toBe("Reset");
    expect(filtersBtn?.textContent).toContain("1");

    // Open FiltersDrawer -> full label inside, reset clears filter.
    if (filtersBtn) fireEvent.click(filtersBtn);
    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(dialog).getByRole("checkbox", { name: "Show retired" })).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset filters" }));
    expect(toolbar.querySelector(".tb-x")).toBeNull();
    expect(filtersBtn?.textContent).toBe("Filters");

    // Search updates URL q and Reset clears it.
    fireEvent.click(within(dialog).getByRole("button", { name: /Show 2/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull());

    const searchInput = within(toolbar).getByRole("searchbox");
    fireEvent.change(searchInput, { target: { value: "oncall" } });
    await waitFor(() => expect(router.state.location.search).toMatchObject({ q: "oncall" }));
    fireEvent.click(within(toolbar).getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(router.state.location.search.q).toBeUndefined());
  });
});
