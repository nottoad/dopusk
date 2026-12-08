import {
  createCatalogDetail,
  createMeResponse,
  createMyGrant,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

describe("@dopusk/web my-access actions menu", () => {
  it("puts Change level inside PopoverMenu instead of a standalone row button", async () => {
    const grant = createMyGrant({
      id: 101,
      entitlement: {
        id: 10,
        code: "gl-backend",
        name: "Backend Repo",
        approvalClass: "standard",
        term: { perpetual: true },
      },
      system: createSystemSummaryRef({ code: "gitlab", name: "GitLab", mark: 1 }),
      level: "developer",
      canChangeLevel: true,
      canExtend: false,
    });

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
      http.get("*/api/grants/mine", ({ request }) => {
        const isHistory = new URL(request.url).searchParams.get("history") === "true";
        return HttpResponse.json({
          items: isHistory ? [] : [grant],
          nextCursor: null,
          serverTime: "2026-11-27T12:40:00Z",
        });
      }),
      http.get("*/api/catalog/10", () =>
        HttpResponse.json(
          createCatalogDetail({
            id: 10,
            name: "Backend Repo",
            levels: ["reporter", "developer", "maintainer"],
          }),
        ),
      ),
    );

    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/access"] }),
      context: { productName: "dopusk" },
    });

    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <RouterProvider router={router} />
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    const row = (await screen.findByText("Backend Repo")).closest("tr");
    if (!row) throw new Error("Expected row for Backend Repo");

    const actionsCell = row.querySelector("td.act");
    if (!(actionsCell instanceof HTMLElement)) throw new Error("Expected td.act");

    expect(within(actionsCell).queryByRole("button", { name: "Change level" })).toBeNull();

    fireEvent.click(
      within(actionsCell).getByRole("button", { name: "More actions: Backend Repo" }),
    );
    const menuItem = await screen.findByRole("menuitem", { name: "Change level" });
    fireEvent.click(menuItem);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Backend Repo/)).toBeDefined();
  });
});
