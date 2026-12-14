import { createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { createCatalogAdminDevHandlers } from "../../src/mocks/catalogAdmin";
import { resetMockState } from "../../src/mocks/controller";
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

function clickSelectOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

function renderImport(entry = "/admin/import") {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    ...createCatalogAdminDevHandlers(),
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

describe("@dopusk/web catalog import filter toolbar", () => {
  it("uses FilterSelect for System and State, hides Reset at rest, and syncs FiltersDrawer", async () => {
    const { router } = renderImport();
    await screen.findByRole("row", { name: /Billing Viewers/ });

    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    expect(toolbar).not.toBeNull();
    if (!toolbar) return;

    // No raw <select> and no PillGroup in the filter toolbar.
    expect(toolbar.querySelector("select")).toBeNull();
    expect(toolbar.querySelector(".pills")).toBeNull();
    expect(toolbar.querySelector(".tb-q")).not.toBeNull();

    const systemTrigger = within(toolbar).getByRole("combobox", { name: "Filter by system" });
    expect(systemTrigger.classList.contains("fsel")).toBe(true);
    expect(systemTrigger.classList.contains("tb-1")).toBe(true);
    expect(systemTrigger.querySelector(".fsel-l")?.textContent).toBe("System");

    const stateTrigger = within(toolbar).getByRole("combobox", { name: "Filter by state" });
    expect(stateTrigger.classList.contains("fsel")).toBe(true);
    expect(stateTrigger.classList.contains("tb-wide")).toBe(true);
    expect(stateTrigger.querySelector(".fsel-l")?.textContent).toBe("State");
    expect(stateTrigger.classList.contains("on")).toBe(false);

    expect(toolbar.querySelector(".tb-x")).toBeNull();

    const filtersBtn = toolbar.querySelector<HTMLButtonElement>(".tb-filters");
    expect(filtersBtn).not.toBeNull();
    expect(filtersBtn?.classList.contains("at-compact")).toBe(true);
    expect(filtersBtn?.classList.contains("at-mobile")).toBe(true);

    // Filter by State -> marks .on, updates URL, shows Reset and active count.
    fireEvent.click(stateTrigger);
    clickSelectOption(await screen.findByRole("option", { name: "New" }));

    await waitFor(() => expect(router.state.location.search.state).toBe("new"));
    expect(stateTrigger.classList.contains("on")).toBe(true);
    const resetBtn = within(toolbar).getByRole("button", { name: "Reset filters" });
    expect(resetBtn.classList.contains("tb-x")).toBe(true);
    expect(resetBtn.textContent).toBe("Reset");
    expect(filtersBtn?.textContent).toContain("1");

    // Open FiltersDrawer and reset.
    if (filtersBtn) fireEvent.click(filtersBtn);
    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(dialog).getByText("System")).toBeDefined();
    expect(within(dialog).getByText("State")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset filters" }));

    await waitFor(() => expect(router.state.location.search.state).toBe("all"));
    expect(toolbar.querySelector(".tb-x")).toBeNull();

    // Switch system via FilterSelect -> updates URL system param.
    fireEvent.click(within(dialog).getByRole("button", { name: /Show / }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull());
    fireEvent.click(systemTrigger);
    clickSelectOption(await screen.findByRole("option", { name: "GitLab" }));
    await waitFor(() => expect(router.state.location.search.system).toBe("gitlab"));
  });

  it("wraps mobile Select all in .tb-1 without line wrap on step 2", async () => {
    renderImport("/admin/import?step=members&system=keycloak&entitlement=10");
    await screen.findByText("Select all resources");

    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    expect(toolbar).not.toBeNull();
    const selectAllWrap = toolbar?.querySelector<HTMLElement>(".tb-1");
    expect(selectAllWrap).not.toBeNull();
    expect(selectAllWrap?.getAttribute("title")).toBe("Select all resources");
  });
});
