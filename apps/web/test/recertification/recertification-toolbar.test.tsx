import { createMeResponse, createRecertificationItem } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { createRecertificationMockHandlers } from "../../src/mocks/recertification";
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

function renderRoute(entry: string) {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    ...createRecertificationMockHandlers(() => undefined),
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

describe("@dopusk/web recertification filter toolbars", () => {
  it("renders labelled Status/Scope FilterSelects, tiers, Reset, and FiltersDrawer on Campaigns", async () => {
    const { router } = renderRoute("/admin/recertification");
    await screen.findByText("Grafana review");

    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    expect(toolbar).not.toBeNull();
    if (!toolbar) return;

    const statusTrigger = within(toolbar).getByRole("combobox", { name: "Status" });
    expect(statusTrigger.classList.contains("tb-1")).toBe(true);
    expect(statusTrigger.querySelector(".fsel-l")?.textContent).toBe("Status");
    expect(statusTrigger.querySelector(".fsel-v")?.textContent).toBe("All");
    expect(statusTrigger.classList.contains("on")).toBe(false);

    const scopeTrigger = within(toolbar).getByRole("combobox", { name: "Scope" });
    expect(scopeTrigger.classList.contains("tb-wide")).toBe(true);
    expect(scopeTrigger.querySelector(".fsel-l")?.textContent).toBe("Scope");
    expect(scopeTrigger.querySelector(".fsel-v")?.textContent).toBe("All");
    expect(scopeTrigger.classList.contains("on")).toBe(false);

    expect(toolbar.querySelector(".tb-x")).toBeNull();

    const filtersBtn = toolbar.querySelector<HTMLButtonElement>(".tb-filters");
    expect(filtersBtn).not.toBeNull();
    expect(filtersBtn?.classList.contains("at-compact")).toBe(true);
    expect(filtersBtn?.classList.contains("at-mobile")).toBe(true);

    // Filter by Status -> updates URL, marks .on, shows Reset and active count.
    fireEvent.click(statusTrigger);
    clickSelectOption(await screen.findByRole("option", { name: "Open" }));
    await waitFor(() => expect(router.state.location.search.status).toBe("open"));
    expect(statusTrigger.classList.contains("on")).toBe(true);

    const resetBtn = within(toolbar).getByRole("button", { name: "Reset filters" });
    expect(resetBtn.classList.contains("tb-x")).toBe(true);
    expect(resetBtn.textContent).toBe("Reset");
    expect(filtersBtn?.textContent).toContain("1");

    // Open FiltersDrawer and reset.
    if (filtersBtn) fireEvent.click(filtersBtn);
    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(dialog).getByText("Status")).toBeDefined();
    expect(within(dialog).getByText("Scope")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset filters" }));

    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(toolbar.querySelector(".tb-x")).toBeNull();
  });

  it("renders labelled Campaign FilterSelect, Reset, and mobile FiltersDrawer on Tasks", async () => {
    const { router } = renderRoute("/recertification?tab=all");
    await screen.findAllByText("Grafana review");

    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    expect(toolbar).not.toBeNull();
    if (!toolbar) return;

    const campaignTrigger = within(toolbar).getByRole("combobox", { name: "Campaign" });
    expect(campaignTrigger.classList.contains("tb-1")).toBe(true);
    expect(campaignTrigger.querySelector(".fsel-l")?.textContent).toBe("Campaign");
    expect(campaignTrigger.querySelector(".fsel-v")?.textContent).toBe("All");
    expect(campaignTrigger.classList.contains("on")).toBe(false);

    expect(toolbar.querySelector(".tb-x")).toBeNull();

    const filtersBtn = toolbar.querySelector<HTMLButtonElement>(".tb-filters");
    expect(filtersBtn).not.toBeNull();
    expect(filtersBtn?.classList.contains("at-mobile")).toBe(true);
    expect(filtersBtn?.classList.contains("at-compact")).toBe(false);

    // Filter by Campaign -> updates URL, marks .on, shows Reset and active count.
    fireEvent.click(campaignTrigger);
    clickSelectOption(await screen.findByRole("option", { name: "Grafana review" }));
    await waitFor(() => expect(router.state.location.search.campaignId).toBe(70));
    expect(campaignTrigger.classList.contains("on")).toBe(true);

    const resetBtn = within(toolbar).getByRole("button", { name: "Reset filters" });
    expect(resetBtn.classList.contains("tb-x")).toBe(true);
    expect(resetBtn.textContent).toBe("Reset");
    expect(filtersBtn?.textContent).toContain("1");

    // Open FiltersDrawer and reset.
    if (filtersBtn) fireEvent.click(filtersBtn);
    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(dialog).getByText("Campaign")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset filters" }));

    await waitFor(() => expect(router.state.location.search.campaignId).toBeUndefined());
    expect(toolbar.querySelector(".tb-x")).toBeNull();
  });

  it("keeps FiltersDrawer open when resetting campaignId on a single-campaign task list", async () => {
    const singleTask = createRecertificationItem({
      id: 901,
      campaignId: 71,
      campaignTitle: "Quarterly review",
      status: "pending",
    });
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/recertification/tasks", () =>
        HttpResponse.json({ items: [singleTask], nextCursor: null }),
      ),
    );
    const history = createMemoryHistory({
      initialEntries: ["/recertification?tab=all&campaignId=71"],
    });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await screen.findAllByText("Quarterly review");
    const filtersBtn = document.querySelector<HTMLButtonElement>(".panel-h.tools .tb-filters");
    expect(filtersBtn).not.toBeNull();
    if (filtersBtn) fireEvent.click(filtersBtn);

    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset filters" }));

    await waitFor(() => expect(router.state.location.search.campaignId).toBeUndefined());
    // Drawer stays mounted while open instead of dropping focus to body.
    expect(screen.getByRole("dialog", { name: "Filters" })).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: /Show 1/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull());
  });
});
