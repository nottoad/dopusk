import {
  createMeResponse,
  createSetupCompletion,
  createSetupState,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { browserMockHandlers } from "../../src/mocks/registry";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

// Hoisted above the imports: mock fixtures read the clock when their module loads.
vi.hoisted(() => {
  vi.setSystemTime(new Date("2027-03-01T12:00:00Z"));
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

afterAll(() => {
  mockServer.close();
  vi.useRealTimers();
});

function renderWithBrowserMocks(initialPath: string) {
  mockServer.use(
    ...browserMockHandlers,
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/setup", () =>
      HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
    ),
  );

  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...rendered, router, queryClient };
}

describe("@dopusk/web dev mocks pagination and list behavior", () => {
  it("keeps drift weeks in the default metrics period", async () => {
    renderWithBrowserMocks("/admin/metrics");
    await screen.findAllByText("Request to grant");
    expect(screen.queryByText("Week of 01/03/2027: extra access")).not.toBeNull();
  });

  it("offers approval as the primary action and rejection in the row menu", async () => {
    const { container } = renderWithBrowserMocks("/approvals");
    await screen.findByText("Grafana Editor");
    const cell = container.querySelector("td.act");
    expect(cell).not.toBeNull();
    if (!cell) throw new Error("Missing action cell");
    expect(within(cell as HTMLElement).getByRole("button", { name: "Approve" })).toBeDefined();
    expect(within(cell as HTMLElement).queryByRole("button", { name: "Reject" })).toBeNull();
    fireEvent.click(within(cell as HTMLElement).getByRole("button", { name: /More actions/ }));
    expect(screen.getByRole("menuitem", { name: "Reject" })).toBeDefined();
  });
  it("dev mock handlers return >50 rows and nextCursor across the 8 paginated lists", async () => {
    mockServer.use(...browserMockHandlers);

    const endpoints = [
      "/api/admin/users",
      "/api/admin/catalog",
      "/api/drift?open=true",
      "/api/drift?open=false",
      "/api/reconcile/runs",
      "/api/entitlements/10/holders",
      "/api/grants/mine?history=true",
      "/api/approvals",
      "/api/approvals/decided",
    ];

    for (const path of endpoints) {
      const res1 = await fetch(`http://localhost:3000${path}`);
      expect(res1.status).toBe(200);
      const page1 = (await res1.json()) as { items: unknown[]; nextCursor: string | null };
      expect(page1.items.length, `${path} page 1 length`).toBe(50);
      expect(page1.nextCursor, `${path} page 1 nextCursor`).not.toBeNull();

      const sep = path.includes("?") ? "&" : "?";
      const res2 = await fetch(
        `http://localhost:3000${path}${sep}cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
      );
      expect(res2.status).toBe(200);
      const page2 = (await res2.json()) as { items: unknown[]; nextCursor: string | null };
      expect(page2.items.length, `${path} page 2 length`).toBeGreaterThan(0);
    }
  });
});
