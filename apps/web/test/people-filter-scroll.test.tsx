import {
  createMeResponse,
  createPersonDirectoryItem,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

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

function renderPeople() {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/people"] }),
    context: { productName: "dopusk" },
  });
  return render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("@dopusk/web people directory table stability and scroll reset", () => {
  it("applies column width classes and resets .tbl-scroll scrollLeft when toggling filters", async () => {
    const active = createPersonDirectoryItem({
      id: 1,
      login: "alex.fedorov",
      fullName: "Alex Fedorov",
      email: "alex.fedorov@example.com",
      status: "active",
    });
    const merged = createPersonDirectoryItem({
      id: 2,
      login: "alex.legacy",
      fullName: "Alex Legacy",
      email: "alex.legacy@example.com",
      kind: "legacy",
      status: "disabled",
      mergedInto: createSecondPersonSummary(),
    });

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people/duplicates", () => HttpResponse.json({ items: [] })),
      http.get("*/api/people", ({ request }) => {
        const includeMerged = new URL(request.url).searchParams.get("includeMerged");
        return HttpResponse.json({
          items: includeMerged === "true" ? [active, merged] : [active],
          nextCursor: null,
        });
      }),
    );

    const { container } = renderPeople();
    await screen.findByText("Alex Fedorov");

    const table = container.querySelector("table.tbl.people-directory-table");
    expect(table).not.toBeNull();
    const headers = Array.from(table?.querySelectorAll("thead th") ?? []);
    expect(headers[0]?.className).toContain("col-main");
    expect(headers[1]?.className).toContain("people-col-login");
    expect(headers[2]?.className).toContain("col-fit");
    expect(headers[3]?.className).toContain("people-col-department");
    expect(headers[4]?.className).toContain("people-col-email");
    expect(headers[5]?.className).toContain("col-fit");

    const scrollBox = table?.closest(".tbl-scroll");
    if (!(scrollBox instanceof HTMLElement)) {
      throw new Error("Missing .tbl-scroll container");
    }
    scrollBox.scrollLeft = 140;
    expect(scrollBox.scrollLeft).toBe(140);

    fireEvent.click(screen.getByRole("checkbox", { name: "Show merged" }));
    await screen.findByText("Alex Legacy");

    await waitFor(() => {
      expect(scrollBox.scrollLeft).toBe(0);
    });
  });
});
