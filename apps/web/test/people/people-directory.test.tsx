import {
  createMeResponse,
  createPersonDirectoryItem,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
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

function renderRoute(initialPath: string) {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...result, router, queryClient };
}

describe("@dopusk/web people directory", () => {
  it("appends the next page with Show more and keeps the cursor out of the address", async () => {
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        return HttpResponse.json(
          cursor === "p-page-2"
            ? {
                items: [
                  createPersonDirectoryItem({
                    id: 3,
                    login: "page.two",
                    fullName: "Person Page Two",
                  }),
                ],
                nextCursor: null,
              }
            : {
                items: [
                  createPersonDirectoryItem({ id: 1, login: "person.one", fullName: "Person One" }),
                  createPersonDirectoryItem({ id: 2, login: "person.two", fullName: "Person Two" }),
                ],
                nextCursor: "p-page-2",
              },
        );
      }),
    );

    const { container, router } = renderRoute("/people");
    await screen.findByText("Person One");
    expect(container.querySelector(".tbl-scroll table.tbl")).not.toBeNull();
    expect(screen.queryByText("Person Page Two")).toBeNull();
    const showMore = screen.getByRole("button", { name: "Show more" });
    expect(screen.getByText("People shown: 2+")).toBeDefined();

    fireEvent.click(showMore);

    await screen.findByText("Person Page Two");
    expect(screen.getByText("Person One")).toBeDefined();
    expect(screen.getByText("People shown: 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "p-page-2"]);
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.href).toBe("/people");
  });

  it("resumes a failed next page from the connection banner", async () => {
    const requestedCursors: Array<string | null> = [];
    let failNextPage = true;
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        if (cursor !== "p-page-2") {
          return HttpResponse.json({
            items: [
              createPersonDirectoryItem({ id: 1, login: "person.one", fullName: "Person One" }),
            ],
            nextCursor: "p-page-2",
          });
        }
        if (failNextPage) {
          failNextPage = false;
          return new HttpResponse(null, { status: 500 });
        }
        return HttpResponse.json({
          items: [
            createPersonDirectoryItem({ id: 3, login: "page.two", fullName: "Person Page Two" }),
          ],
          nextCursor: null,
        });
      }),
    );

    const { container } = renderRoute("/people");
    await screen.findByText("Person One");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(document.querySelector(".ban.err")).not.toBeNull());
    expect(container.querySelector(".panel-f .err-tx")).not.toBeNull();

    const banner = document.querySelector(".ban.err");
    if (!(banner instanceof HTMLElement)) throw new Error("Missing connection banner");
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(requestedCursors).toHaveLength(3));
    expect(requestedCursors).toEqual([null, "p-page-2", "p-page-2"]);
    await screen.findByText("Person Page Two");
    expect(screen.getByText("Person One")).toBeDefined();
  });

  it("hides merged people by default and shows them with a Merged tag when Show merged is toggled", async () => {
    const requestedIncludeMerged: Array<string | null> = [];
    const activePerson = createPersonDirectoryItem({
      id: 1,
      login: "person.one",
      fullName: "Person One",
      status: "active",
    });
    const offboardedPerson = createPersonDirectoryItem({
      id: 6,
      login: "offboarded.person",
      fullName: "Offboarded Person",
      status: "disabled",
    });
    const mergedPerson = createPersonDirectoryItem({
      id: 16,
      login: "merged.person",
      fullName: "Merged Person",
      kind: "legacy",
      status: "disabled",
      mergedInto: createSecondPersonSummary(),
    });

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people", ({ request }) => {
        const params = new URL(request.url).searchParams;
        const includeMerged = params.get("includeMerged");
        requestedIncludeMerged.push(includeMerged);
        const status = params.get("status");
        const pool =
          includeMerged === "true"
            ? [activePerson, offboardedPerson, mergedPerson]
            : [activePerson, offboardedPerson];
        const items = status ? pool.filter((item) => item.status === status) : pool;
        return HttpResponse.json({ items, nextCursor: null });
      }),
    );

    renderRoute("/people");
    await screen.findByText("Person One");
    expect(screen.queryByText("Offboarded Person")).toBeNull();
    expect(screen.queryByText("Merged Person")).toBeNull();
    expect(requestedIncludeMerged).toEqual([null]);

    fireEvent.click(screen.getByRole("checkbox", { name: "Show offboarded" }));
    await screen.findByText("Offboarded Person");
    expect(screen.queryByText("Merged Person")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Show merged" }));
    await screen.findByText("Merged Person");
    expect(requestedIncludeMerged).toContain("true");
    expect(screen.getByText("Merged")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      expect(screen.queryByText("Merged Person")).toBeNull();
      expect(screen.queryByText("Offboarded Person")).toBeNull();
    });
  });
});
