import {
  createAdminCatalogItem,
  createMeResponse,
  createSetupCompletion,
  createSetupState,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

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

function renderRoute(initialEntry: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return router;
}

describe("row checkbox in clickable tables", () => {
  it("toggles selection in /admin/catalog without opening the row or bubbling, while clicking the row link still opens it", async () => {
    const items = [
      createAdminCatalogItem({ id: 11, name: "Grafana Viewer", isRequestable: false }),
      createAdminCatalogItem({ id: 12, name: "Grafana Editor", isRequestable: true }),
    ];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
      ),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    const router = renderRoute("/admin/catalog");

    const checkbox = await screen.findByRole("checkbox", { name: "Select: Grafana Viewer" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/catalog");
      expect(router.state.location.search).toMatchObject({ tab: "manage" });
    });

    const row = checkbox.closest("tr");
    expect(row).not.toBeNull();
    expect(row?.querySelector("a.row-link")).not.toBeNull();

    // The checkbox must sit above `.row-link::after` (native button matching row-link.css + z-1)
    // so pointer clicks hit the checkbox instead of the stretched row link.
    expect(checkbox.tagName).toBe("BUTTON");
    expect(checkbox.getAttribute("type")).toBe("button");
    expect(checkbox.classList.contains("relative")).toBe(true);
    expect(checkbox.classList.contains("z-1")).toBe(true);

    checkbox.focus();
    fireEvent.click(checkbox);

    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(checkbox);
    expect(router.state.location.pathname).toBe("/catalog");
    expect(router.state.location.search).toMatchObject({ tab: "manage" });

    const bulkBar = await screen.findByRole("region", {
      name: "Selected access items",
    });
    expect(within(bulkBar).getByText("Selected: 1")).toBeDefined();

    fireEvent.click(checkbox);

    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(checkbox);
    expect(screen.queryByRole("region", { name: "Selected access items" })).toBeNull();
    expect(router.state.location.pathname).toBe("/catalog");

    const rowLink = within(row as HTMLElement).getByRole("link", { name: "Grafana Viewer" });
    fireEvent.click(rowLink);
    await waitFor(() => expect(router.state.location.pathname).toBe("/catalog/11"));
  });
});
