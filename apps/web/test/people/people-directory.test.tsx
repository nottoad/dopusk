import {
  createMeResponse,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonDuplicateSuggestion,
  createPersonMergePreviewResponse,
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

    fireEvent.click(screen.getByRole("checkbox", { name: "Offboarded" }));
    await screen.findByText("Offboarded Person");
    expect(screen.queryByText("Merged Person")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Merged" }));
    await screen.findByText("Merged Person");
    expect(requestedIncludeMerged).toContain("true");
    const directoryTable = document.querySelector<HTMLElement>("table.people-directory-table");
    if (!directoryTable) throw new Error("directory table not rendered");
    expect(within(directoryTable).getByText("Merged")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      expect(screen.queryByText("Merged Person")).toBeNull();
      expect(screen.queryByText("Offboarded Person")).toBeNull();
    });
  });

  it("shows possible duplicate suggestions for admin and opens the merge panel pre-filled for the pair", async () => {
    const left = createPersonDirectoryItem({
      id: 2,
      login: "oleg.kuznetsov",
      fullName: "Oleg Kuznetsov",
      kind: "employee",
      status: "active",
      email: "oleg.kuznetsov@example.com",
    });
    const right = createPersonDirectoryItem({
      id: 9,
      login: "oleg.legacy",
      fullName: "Oleg Kuznetsov",
      kind: "legacy",
      status: "pending",
      email: "oleg.kuznetsov@example.com",
    });
    const previewRequests: Array<{ targetId: string; sourceId: string | null }> = [];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people", () => HttpResponse.json({ items: [left, right], nextCursor: null })),
      http.get("*/api/people/duplicates", () =>
        HttpResponse.json({
          items: [
            createPersonDuplicateSuggestion({
              leftPerson: left,
              rightPerson: right,
              reasons: ["shared_email", "same_full_name"],
              matchedEmails: ["oleg.kuznetsov@example.com"],
            }),
          ],
        }),
      ),
      http.get("*/api/people/:id", ({ params }) => {
        const person = Number(params.id) === right.id ? right : left;
        return HttpResponse.json(
          createPersonCard({
            person: { ...person, createdAt: "2026-09-15T08:00:00Z" },
            owns: [],
            grants: [],
            history: [],
            accounts: [],
          }),
        );
      }),
      http.get("*/api/people/:id/merge-preview", ({ params, request }) => {
        previewRequests.push({
          targetId: String(params.id),
          sourceId: new URL(request.url).searchParams.get("sourceId"),
        });
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            canMerge: true,
            blockers: [],
            moves: { accounts: 1, grants: 2, requests: 0, approvals: 0, owners: 0 },
          }),
        );
      }),
    );

    const { router } = renderRoute("/people");
    await screen.findByText("Possible duplicates");
    expect(screen.getByText("Shared email")).toBeDefined();
    expect(screen.getByText("Same full name")).toBeDefined();
    expect(screen.getAllByText("oleg.kuznetsov@example.com").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("link", { name: "Merge" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/people/2");
      expect(router.state.location.searchStr).toContain("panel=merge");
      expect(router.state.location.searchStr).toContain("mergeWith=9");
    });

    const dialog = await screen.findByRole("dialog", { name: "Merge people" });
    await within(dialog).findByText("Merging: Oleg Kuznetsov · Keeping: Oleg Kuznetsov");
    expect(previewRequests).toContainEqual({ targetId: "2", sourceId: "9" });
    expect(within(dialog).getByRole("button", { name: "Merge people" })).toBeDefined();
  });

  it("hides possible duplicates and does not fetch them for non-admin users", async () => {
    let duplicatesFetched = false;
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "user", adminCount: undefined })),
      ),
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({ id: 1, login: "person.one", fullName: "Person One" }),
          ],
          nextCursor: null,
        }),
      ),
      http.get("*/api/people/duplicates", () => {
        duplicatesFetched = true;
        return HttpResponse.json({ items: [createPersonDuplicateSuggestion()] });
      }),
    );

    renderRoute("/people");
    await screen.findByText("Person One");
    expect(screen.queryByText("Possible duplicates")).toBeNull();
    expect(duplicatesFetched).toBe(false);
  });

  it("omits the possible duplicates panel for admin when there are no suggestions", async () => {
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({ id: 1, login: "person.one", fullName: "Person One" }),
          ],
          nextCursor: null,
        }),
      ),
      http.get("*/api/people/duplicates", () => HttpResponse.json({ items: [] })),
    );

    renderRoute("/people");
    await screen.findByText("Person One");
    expect(screen.queryByText("Possible duplicates")).toBeNull();
  });

  it("keeps status, type and the two toggles in one toolbar row with short labels, and every filter in the Filters drawer", async () => {
    const requestedIncludeMerged: Array<string | null> = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/people/duplicates", () => HttpResponse.json({ items: [] })),
      http.get("*/api/people", ({ request }) => {
        requestedIncludeMerged.push(new URL(request.url).searchParams.get("includeMerged"));
        return HttpResponse.json({
          items: [createPersonDirectoryItem({ id: 1, fullName: "Person One", status: "active" })],
          nextCursor: null,
        });
      }),
    );

    renderRoute("/people");
    await screen.findByText("Person One");
    const toolbar = document.querySelector<HTMLElement>(".panel-h.tools");
    if (!toolbar) throw new Error("toolbar not rendered");

    expect(within(toolbar).getByRole("searchbox", { name: "Search people" })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: /Status/ })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: /Type/ })).toBeTruthy();
    expect(within(toolbar).getByTitle("Show merged")).toBeTruthy();
    expect(within(toolbar).getByTitle("Show offboarded")).toBeTruthy();
    expect(within(toolbar).queryByRole("button", { name: "Reset filters" })).toBeNull();

    fireEvent.click(within(toolbar).getByRole("button", { name: "Filters" }));
    const drawer = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(drawer).getByLabelText("Status")).toBeTruthy();
    expect(within(drawer).getByLabelText("Type")).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("checkbox", { name: "Show merged" }));

    await waitFor(() => expect(requestedIncludeMerged).toContain("true"));
    // The open drawer hides the page from the accessibility tree.
    expect(
      within(toolbar).getByRole("button", { name: "Reset filters", hidden: true }),
    ).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Filters · 1", hidden: true })).toBeTruthy();
  });
});
