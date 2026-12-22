import type { MeResponse, PersonMergeBody, UpdatePersonBody } from "@dopusk/contract";
import {
  createExternalAccount,
  createMeResponse,
  createOffboardingProgress,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonMergePreviewResponse,
  createPersonSummary,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { delay, HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { devPeopleHandlers, resetPeopleMockState } from "../../src/mocks/people";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { peopleListQueryOptions } from "../../src/services";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  resetPeopleMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderPeopleApp(initialPath: string, initialLocale: "en" | "ru" = "en") {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={initialLocale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...result, router, queryClient };
}

function mockMe(me: MeResponse) {
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
}

describe("@dopusk/web Person card (#63)", () => {
  it("submits only changed fields on edit, handles validation and server field errors, shows toast and invalidates person and directory queries", async () => {
    const patchBodies: UpdatePersonBody[] = [];
    let directoryFetchCount = 0;

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people", () => {
        directoryFetchCount += 1;
        return undefined;
      }),
      http.patch("*/api/admin/people/:id", async ({ request }) => {
        const body = (await request.clone().json()) as UpdatePersonBody;
        patchBodies.push(body);
        return undefined;
      }),
      ...devPeopleHandlers,
    );

    const { queryClient, router } = renderPeopleApp("/people/2");
    await queryClient.ensureQueryData(peopleListQueryOptions());
    const initialDirectoryFetches = directoryFetchCount;

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const dialog = await screen.findByRole("dialog");
    const fullNameInput = within(dialog).getByLabelText("Full name") as HTMLInputElement;
    const titleInput = within(dialog).getByLabelText("Title") as HTMLInputElement;
    const teamInput = within(dialog).getByLabelText("Department") as HTMLInputElement;

    expect(fullNameInput.value).toBe("Oleg Kuznetsov");
    expect(titleInput.value).toBe("Engineering Manager");
    expect(teamInput.value).toBe("Platform");

    // Client-side validation: empty full name blocks submission
    fireEvent.change(fullNameInput, { target: { value: "   " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(within(dialog).getByText("Enter full name")).toBeDefined();
    });
    expect(patchBodies).toHaveLength(0);

    // Server-side field error is mapped to the matching field without closing the dialog
    mockServer.use(
      http.patch(
        "*/api/admin/people/:id",
        async ({ request }) => {
          const body = (await request.json()) as UpdatePersonBody;
          patchBodies.push(body);
          return HttpResponse.json(
            {
              code: "validation",
              message: "Validation failed",
              details: { issues: [{ path: "fullName", message: "Full name is reserved" }] },
            },
            { status: 422 },
          );
        },
        { once: true },
      ),
    );

    fireEvent.change(fullNameInput, { target: { value: "Reserved Name" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(within(dialog).getByText("Full name is reserved")).toBeDefined();
    });
    expect(patchBodies).toEqual([{ fullName: "Reserved Name" }]);

    // Restore fullName to original and change only title + clear department
    fireEvent.change(fullNameInput, { target: { value: "Oleg Kuznetsov" } });
    fireEvent.change(titleInput, { target: { value: "VP Engineering" } });
    fireEvent.change(teamInput, { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Edit person" })).toBeNull();
    });

    expect(patchBodies[1]).toEqual({
      title: "VP Engineering",
      team: null,
    });
    expect("fullName" in (patchBodies[1] ?? {})).toBe(false);

    await waitFor(() => {
      expect(screen.getByText("Saved · Oleg Kuznetsov")).toBeDefined();
      expect(screen.getAllByText("VP Engineering").length).toBeGreaterThan(0);
      expect(queryClient.getQueryState(peopleListQueryOptions().queryKey)?.isInvalidated).toBe(
        true,
      );
    });

    await router.navigate({ to: "/people" });
    await waitFor(() => {
      expect(directoryFetchCount).toBeGreaterThan(initialDirectoryFetches);
      expect(screen.getByText("VP Engineering")).toBeDefined();
    });
  });

  it("hides Edit and Reactivate buttons for non-admin and hides Reactivate for self", async () => {
    window.sessionStorage.setItem("dopusk.mockRole", "user");
    mockMe(
      createMeResponse({
        role: "user",
        adminCount: undefined,
        person: createPersonSummary({ id: 1 }),
      }),
    );
    mockServer.use(...devPeopleHandlers);

    renderPeopleApp("/people/6");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
    expect(screen.queryByText(/dopusk admin reactivate/)).toBeNull();

    cleanup();
    window.sessionStorage.clear();

    // Admin viewing their own disabled card: Edit allowed, Reactivate hidden
    mockMe(
      createMeResponse({
        role: "admin",
        adminCount: 2,
        person: createPersonSummary({
          id: 6,
          login: "timur.akhmetov",
          fullName: "Timur Akhmetov",
          status: "disabled",
        }),
      }),
    );
    mockServer.use(...devPeopleHandlers);

    renderPeopleApp("/people/6?tab=offboarding");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
    expect(screen.queryByText(/dopusk admin reactivate/)).toBeNull();
  });

  it("shows only Edit and Request access on an active admin's own card without offboarding note", async () => {
    mockMe(
      createMeResponse({
        role: "admin",
        adminCount: 2,
        person: createPersonSummary({ id: 1 }),
      }),
    );
    mockServer.use(...devPeopleHandlers);

    const { container } = renderPeopleApp("/people/1");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Elena Sokolova/ })).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Request access" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Offboard person" })).toBeNull();

    const headerActions = container.querySelector(".ph-acts");
    expect(headerActions).not.toBeNull();
    expect(headerActions?.querySelector("span")).toBeNull();
    expect(headerActions?.children).toHaveLength(2);
  });

  it("reactivates disabled person via confirmation dialog without CLI text, refreshes card, and surfaces reason codes on error", async () => {
    let reactivateCalls = 0;

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.post("*/api/people/:id/reactivate", () => {
        reactivateCalls += 1;
        return undefined;
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/6?tab=offboarding");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });

    expect(screen.queryByText(/dopusk admin reactivate/)).toBeNull();
    const reactivateButtons = screen.getAllByRole("button", { name: "Reactivate" });
    expect(reactivateButtons.length).toBeGreaterThanOrEqual(2);

    // First attempt returns a reason code error and keeps dialog open
    mockServer.use(
      http.post(
        "*/api/people/:id/reactivate",
        () =>
          HttpResponse.json(
            {
              code: "forbidden",
              message: "Forbidden",
              details: { reason: "own_account" },
            },
            { status: 403 },
          ),
        { once: true },
      ),
    );

    const firstButton = reactivateButtons[0];
    expect(firstButton).toBeDefined();
    if (!firstButton) throw new Error("Missing Reactivate button");
    fireEvent.click(firstButton);

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Person status becomes active")).toBeDefined();
    expect(within(dialog).getByText("Sign-in to dopusk will be allowed")).toBeDefined();
    expect(
      within(dialog).getByText("Access is not restored automatically — request needed access anew"),
    ).toBeDefined();

    fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate person" }));
    await waitFor(() => {
      expect(within(dialog).getByText("Your own account: another admin decides")).toBeDefined();
    });
    expect(reactivateCalls).toBe(0);

    // Second attempt succeeds and refreshes person status to Active
    fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate person" }));

    await waitFor(() => {
      expect(reactivateCalls).toBe(1);
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    await waitFor(() => {
      expect(screen.getByText("Person reactivated · Timur Akhmetov")).toBeDefined();
      expect(screen.getAllByText("Active").length).toBeGreaterThan(0);
      expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
      expect(
        screen.queryByText(
          "Sign-in is blocked, all accounts are disabled and all access is revoked.",
        ),
      ).toBeNull();
      expect(screen.getAllByRole("button", { name: "Offboard person" }).length).toBeGreaterThan(0);
    });
  });

  it("renders responsive table markup on access and accounts tabs", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(...devPeopleHandlers);

    const { container } = renderPeopleApp("/people/1");

    await waitFor(() => {
      expect(screen.getAllByText("Grafana Editor").length).toBeGreaterThan(0);
    });

    const accessScroll = container.querySelector(".tbl-scroll");
    expect(accessScroll).not.toBeNull();
    expect(container.querySelector(".overflow-x-auto")).toBeNull();
    expect(container.querySelector(".px-4")).toBeNull();
    expect(container.querySelectorAll(".px-ui-16").length).toBeGreaterThan(0);

    const grantsTable = accessScroll?.querySelector("table.tbl");
    expect(grantsTable?.querySelector("td.col-main .cell-cut a.b.cut")).not.toBeNull();
    expect(
      grantsTable?.querySelector("td.col-main .tbl-meta.tbl-meta-low.tbl-meta-med"),
    ).not.toBeNull();
    expect(grantsTable?.querySelector("th.col-p-low")).not.toBeNull();
    expect(grantsTable?.querySelector("td.col-p-low[data-label='Origin']")).not.toBeNull();
    expect(grantsTable?.querySelector("td.col-fit[data-label='Expires']")).not.toBeNull();
    expect(grantsTable?.querySelector("td.col-fit[data-label='Status']")).not.toBeNull();
    expect(grantsTable?.querySelector("th.act.col-fit")).not.toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Accounts/ }));

    await waitFor(() => {
      expect(screen.getByText("kc-elena-sokolova")).toBeDefined();
    });

    const accountsTable = container.querySelector(".tbl-scroll table.tbl");
    expect(
      accountsTable?.querySelector(
        "td.col-main .cell-cut span.mono.cut[title='kc-elena-sokolova']",
      ),
    ).not.toBeNull();
    expect(
      accountsTable?.querySelector("td.col-main .tbl-meta.tbl-meta-low.tbl-meta-med"),
    ).not.toBeNull();
    expect(accountsTable?.querySelector("td[data-label='Login'] .cell-cut")).not.toBeNull();
    expect(
      accountsTable?.querySelector("td.col-p-low[data-label='Email'] .cell-cut"),
    ).not.toBeNull();
    expect(
      accountsTable?.querySelector("td.col-p-low.col-fit[data-label='Origin'] .tag"),
    ).not.toBeNull();
    expect(screen.getByText("created", { selector: ".tag" })).toBeDefined();
    expect(screen.getByText("linked", { selector: ".tag" })).toBeDefined();
    expect(accountsTable?.querySelector("td.col-fit[data-label='Status']")).not.toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Owns/ }));

    await waitFor(() => {
      expect(screen.getByText("Core Repository")).toBeDefined();
    });

    const ownsTable = container.querySelector(".tbl-scroll table.tbl");
    expect(ownsTable?.querySelector("td.col-main .cell-cut a.b.cut")).not.toBeNull();
    expect(ownsTable?.querySelector("th.col-fit")).not.toBeNull();
    expect(ownsTable?.querySelector("td.col-fit[data-label='Ownership']")).not.toBeNull();
  });

  it("shows removed membership counts and remaining memberships with reasons on offboarding account steps", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/6", () =>
        HttpResponse.json({
          person: {
            id: 6,
            login: "timur.akhmetov",
            fullName: "Timur Akhmetov",
            email: "timur.akhmetov@example.com",
            kind: "employee",
            status: "disabled",
            createdAt: "2026-01-10T09:00:00.000Z",
            disabledAt: "2026-03-01T10:00:00.000Z",
          },
          owns: [],
          accessVisible: true,
          grants: [],
          historyVisible: true,
          history: [],
          offboarding: {
            requestId: 42,
            status: "failed",
            startedAt: "2026-03-01T10:00:00.000Z",
            accounts: [
              {
                accountId: 101,
                system: { code: "keycloak", name: "Keycloak", mark: 0 },
                login: "timur.akhmetov",
                status: "done",
                removedMemberships: ["/eng", "/ops"],
              },
              {
                accountId: 102,
                system: { code: "gitlab", name: "GitLab", mark: 1 },
                login: "timur.akhmetov",
                status: "failed",
                error: "system_denied",
                removedMemberships: ["group:platform/core"],
                remainingMemberships: [
                  {
                    object: "group:platform/payments",
                    name: "Payments",
                    reason: "system_denied",
                  },
                ],
              },
            ],
            grants: [],
          },
        }),
      ),
    );

    renderPeopleApp("/people/6?tab=offboarding");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });

    expect(screen.getByText(/2 memberships removed/)).toBeDefined();
    expect(screen.getByText(/1 membership removed/)).toBeDefined();
    expect(screen.getByText(/1 membership left/)).toBeDefined();
    expect(screen.getByText(/Payments: the system denied the operation/)).toBeDefined();
  });

  it("shows removed and remaining direct roles next to memberships on offboarding account steps", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/7", () =>
        HttpResponse.json({
          person: {
            id: 7,
            login: "timur.akhmetov",
            fullName: "Timur Akhmetov",
            email: "timur.akhmetov@example.com",
            kind: "employee",
            status: "disabled",
            createdAt: "2026-01-10T09:00:00.000Z",
            disabledAt: "2026-03-01T10:00:00.000Z",
          },
          owns: [],
          accessVisible: true,
          grants: [],
          historyVisible: true,
          history: [],
          offboarding: {
            requestId: 43,
            status: "failed",
            startedAt: "2026-03-01T10:00:00.000Z",
            accounts: [
              {
                accountId: 103,
                system: { code: "keycloak", name: "Keycloak", mark: 0 },
                login: "timur.akhmetov",
                status: "failed",
                error: "system_denied",
                removedMemberships: ["/eng"],
                removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
                remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
              },
            ],
            grants: [],
          },
        }),
      ),
    );

    renderPeopleApp("/people/7?tab=offboarding");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });

    expect(screen.getByText(/1 membership removed/)).toBeDefined();
    expect(screen.getByText(/2 direct roles removed/)).toBeDefined();
    expect(screen.getByText(/1 direct role left/)).toBeDefined();
    expect(screen.getByText(/realm:app-editor: the system denied the operation/)).toBeDefined();
  });
});

describe("@dopusk/web Person merge (#269)", () => {
  it("hides Merge button on admin's own card, disabled person's card, and for non-admins, and shows it on active other person's card", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    mockServer.use(...devPeopleHandlers);

    renderPeopleApp("/people/1");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Elena Sokolova/ })).toBeDefined();
    });
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();

    cleanup();
    renderPeopleApp("/people/6");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Timur Akhmetov/ })).toBeDefined();
    });
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();

    cleanup();
    window.sessionStorage.setItem("dopusk.mockRole", "user");
    mockMe(
      createMeResponse({
        role: "user",
        adminCount: undefined,
        person: createPersonSummary({ id: 1 }),
      }),
    );
    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();

    cleanup();
    window.sessionStorage.clear();
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "Merge" })).toBeDefined();
  });

  it("searches for source person, displays preview counts and blocker object links, and disables confirm when blocked", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/:id/merge-preview", ({ request, params }) => {
        const sourceId = Number(new URL(request.url).searchParams.get("sourceId"));
        if (Number(params.id) === 2 && sourceId === 9) {
          return HttpResponse.json(
            createPersonMergePreviewResponse({
              blockers: [
                { reason: "merge_same_system_account", systemCode: "gitlab" },
                { reason: "merge_open_grant_conflict", entitlementId: 10 },
                { reason: "merge_open_request", requestId: 214 },
                { reason: "merge_person_disabled", personId: 9 },
                { reason: "merge_source_has_sign_in" },
              ],
              moves: { accounts: 2, grants: 3, requests: 1, approvals: 4, owners: 5 },
            }),
          );
        }
        return HttpResponse.json(createPersonMergePreviewResponse());
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Keep")).toBeDefined();
    expect(within(dialog).getByText("Oleg Kuznetsov")).toBeDefined();

    const searchInput = within(dialog).getByPlaceholderText("Name or login");
    fireEvent.change(searchInput, { target: { value: "svetlana" } });

    const candidate = await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ });
    fireEvent.click(candidate);

    await waitFor(() => {
      expect(
        within(dialog).getByText("Both people have an account in the same system"),
      ).toBeDefined();
    });

    for (const [label, expectedCount] of [
      ["Accounts", "2"],
      ["Access items", "3"],
      ["Requests", "1"],
      ["Approvals", "4"],
      ["Ownerships", "5"],
    ] as const) {
      const row = within(dialog).getByText(label).closest("div");
      expect(row).not.toBeNull();
      expect(within(row as HTMLElement).getByText(expectedCount)).toBeDefined();
    }

    expect(within(dialog).getByText("Both people have the same access")).toBeDefined();
    expect(within(dialog).getByText("The person being merged has an open request")).toBeDefined();
    expect(within(dialog).getByText("One of the two people is disabled")).toBeDefined();
    expect(
      within(dialog).getByText("The person being merged has a sign-in. Keep that person instead"),
    ).toBeDefined();

    const links = within(dialog).getAllByRole("link");
    const hrefs = links.map((link) => link.getAttribute("href"));
    expect(hrefs).toContain("/systems/gitlab");
    expect(hrefs).toContain("/catalog/10");
    expect(hrefs).toContain("/requests/214");
    expect(hrefs).toContain("/people/9");

    const confirmButton = within(dialog).getByRole("button", {
      name: "Merge people",
    }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
  });

  it("confirms a clean merge, shows success toast with moved count, and refreshes person and directory queries", async () => {
    const mergePayloads: PersonMergeBody[] = [];
    let detailFetchCount = 0;

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/2", () => {
        detailFetchCount += 1;
        return undefined;
      }),
      http.get("*/api/people/:id/merge-preview", () =>
        HttpResponse.json(
          createPersonMergePreviewResponse({
            moves: { accounts: 1, grants: 2, requests: 3, approvals: 4, owners: 5 },
          }),
        ),
      ),
      http.post("*/api/people/:id/merge", async ({ request }) => {
        const body = (await request.json()) as PersonMergeBody;
        mergePayloads.push(body);
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            moves: { accounts: 1, grants: 2, requests: 3, approvals: 4, owners: 5 },
          }),
        );
      }),
      ...devPeopleHandlers,
    );

    const { queryClient } = renderPeopleApp("/people/2");
    await queryClient.ensureQueryData(peopleListQueryOptions());

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });
    const fetchesBeforeMerge = detailFetchCount;

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana.lebedeva" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    const confirmButton = (await within(dialog).findByRole("button", {
      name: "Merge people",
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(confirmButton.disabled).toBe(false);
    });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(mergePayloads).toEqual([{ sourceId: 9 }]);
      expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
    });

    await waitFor(() => {
      expect(screen.getByText("Merged · Oleg Kuznetsov · moved: 15")).toBeDefined();
      expect(detailFetchCount).toBeGreaterThan(fetchesBeforeMerge);
      expect(queryClient.getQueryState(peopleListQueryOptions().queryKey)?.isInvalidated).toBe(
        true,
      );
    });
  });

  it("shows blockers with object links and disables confirm on 409 merge_blocked race", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/:id/merge-preview", () =>
        HttpResponse.json(createPersonMergePreviewResponse()),
      ),
      http.post("*/api/people/:id/merge", () =>
        HttpResponse.json(
          {
            code: "conflict",
            message: "The two people cannot be merged",
            details: {
              reason: "merge_blocked",
              blockers: [
                { reason: "merge_same_system_account", systemCode: "gitlab" },
                { reason: "merge_open_request", requestId: 214 },
              ],
            },
          },
          { status: 409 },
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    const confirmButton = (await within(dialog).findByRole("button", {
      name: "Merge people",
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(confirmButton.disabled).toBe(false);
    });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "The two people cannot be merged. Fix the listed reasons and retry.",
        ),
      ).toBeDefined();
    });

    expect(
      within(dialog).getByText("Both people have an account in the same system"),
    ).toBeDefined();
    expect(within(dialog).getByText("The person being merged has an open request")).toBeDefined();

    const hrefs = within(dialog)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toContain("/systems/gitlab");
    expect(hrefs).toContain("/requests/214");
    expect(confirmButton.disabled).toBe(true);
  });

  it("closes the merge panel when navigating via a blocker person link and on browser Back (F1)", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/:id/merge-preview", ({ request, params }) => {
        const sourceId = Number(new URL(request.url).searchParams.get("sourceId"));
        if (Number(params.id) === sourceId) {
          return HttpResponse.json(
            {
              code: "validation",
              message: "A person cannot be merged into itself",
              details: {
                issues: [{ path: "sourceId", message: "Must differ from the kept person" }],
              },
            },
            { status: 422 },
          );
        }
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            blockers: [{ reason: "merge_source_has_sign_in" }],
          }),
        );
      }),
      ...devPeopleHandlers,
    );

    const { router } = renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge people" });
    expect(router.state.location.searchStr).toContain("panel=merge");

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    const personLink = await within(dialog).findByRole("link", { name: "Svetlana Lebedeva" });
    fireEvent.click(personLink);

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Svetlana Lebedeva/ })).toBeDefined();
    });
    expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
    expect(screen.queryByText("Must differ from the kept person")).toBeNull();

    // Browser Back returns to /people/2?panel=merge; another Back closes the panel on /people/2
    router.history.back();
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Merge people" })).toBeDefined();
    });
    router.history.back();
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
    });
    expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
  });

  it("does not refetch preview or allow duplicate submit after a successful merge (F2)", async () => {
    let merged = false;
    let mergePosts = 0;
    let postMergePreviewCalls = 0;

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/2", async () => {
        if (merged) {
          await delay(300);
        }
        return undefined;
      }),
      http.get("*/api/people/:id/merge-preview", () => {
        if (merged) {
          postMergePreviewCalls += 1;
          return HttpResponse.json(
            createPersonMergePreviewResponse({
              blockers: [{ reason: "merge_person_disabled", personId: 9 }],
            }),
          );
        }
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            moves: { accounts: 1, grants: 1, requests: 1, approvals: 1, owners: 1 },
          }),
        );
      }),
      http.post("*/api/people/:id/merge", async () => {
        mergePosts += 1;
        merged = true;
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            moves: { accounts: 1, grants: 1, requests: 1, approvals: 1, owners: 1 },
          }),
        );
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge people" });

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    const confirmButton = (await within(dialog).findByRole("button", {
      name: "Merge people",
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(confirmButton.disabled).toBe(false);
    });

    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
    });
    expect(mergePosts).toBe(1);
    expect(postMergePreviewCalls).toBe(0);
    expect(
      screen.queryByText("The two people cannot be merged. Fix the listed reasons and retry."),
    ).toBeNull();
  });

  it("excludes current person, current admin, and merged people from search, offers disabled people, and shows refine hint when nextCursor is present (M1)", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    const previewSourceIds: string[] = [];
    mockServer.use(
      http.get("*/api/people", ({ request }) => {
        const q = new URL(request.url).searchParams.get("q")?.toLowerCase() ?? "";
        if (q === "all") {
          return HttpResponse.json({
            items: [
              createPersonSummary({ id: 1, login: "elena.sokolova", fullName: "Elena Sokolova" }),
              createPersonSummary({ id: 2, login: "oleg.kuznetsov", fullName: "Oleg Kuznetsov" }),
              createPersonSummary({
                id: 6,
                login: "timur.akhmetov",
                fullName: "Timur Akhmetov",
                status: "disabled",
              }),
              createPersonSummary({
                id: 9,
                login: "svetlana.lebedeva",
                fullName: "Svetlana Lebedeva",
              }),
              createPersonDirectoryItem({
                id: 12,
                login: "timur.akhmetov.duplicate",
                fullName: "Timur Akhmetov",
                status: "disabled",
                mergedInto: createPersonSummary({
                  id: 6,
                  login: "timur.akhmetov",
                  fullName: "Timur Akhmetov",
                  status: "disabled",
                }),
              }),
            ],
            nextCursor: "next-page",
          });
        }
        return undefined;
      }),
      http.get("*/api/people/:id/merge-preview", ({ request }) => {
        previewSourceIds.push(new URL(request.url).searchParams.get("sourceId") ?? "");
        return HttpResponse.json(createPersonMergePreviewResponse());
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge people" });

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "all" },
    });

    // A disabled person is still a candidate; a record merged into another is not.
    const disabledCandidate = await within(dialog).findByRole("button", { name: /Timur Akhmetov/ });
    expect(within(disabledCandidate).getByText("Offboarded")).toBeDefined();
    expect(within(dialog).getAllByRole("button", { name: /Timur Akhmetov/ })).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: /Svetlana Lebedeva/ })).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: /Elena Sokolova/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Oleg Kuznetsov/ })).toBeNull();
    expect(
      within(dialog).getByText(
        "More people match this search. Enter a more specific name or login.",
      ),
    ).toBeDefined();

    fireEvent.click(disabledCandidate);

    await waitFor(() => {
      expect(previewSourceIds).toContain("6");
    });
  });

  it("refetches preview after 409 and on re-selecting the same person (M2)", async () => {
    let previewCalls = 0;

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/:id/merge-preview", () => {
        previewCalls += 1;
        if (previewCalls === 1) {
          return HttpResponse.json(createPersonMergePreviewResponse());
        }
        return HttpResponse.json(
          createPersonMergePreviewResponse({
            blockers: [{ reason: "merge_open_request", requestId: 214 }],
          }),
        );
      }),
      http.post("*/api/people/:id/merge", () =>
        HttpResponse.json(
          {
            code: "conflict",
            message: "The two people cannot be merged",
            details: {
              reason: "merge_blocked",
              blockers: [{ reason: "merge_open_request", requestId: 214 }],
            },
          },
          { status: 409 },
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge people" });

    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    const confirmButton = (await within(dialog).findByRole("button", {
      name: "Merge people",
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(confirmButton.disabled).toBe(false);
    });
    expect(previewCalls).toBe(1);

    fireEvent.click(confirmButton);
    await waitFor(() => {
      expect(within(dialog).getByText("The person being merged has an open request")).toBeDefined();
    });
    expect(previewCalls).toBeGreaterThanOrEqual(2);

    const callsBeforeReselect = previewCalls;
    fireEvent.click(within(dialog).getByRole("button", { name: "Change" }));
    fireEvent.change(within(dialog).getByPlaceholderText("Name or login"), {
      target: { value: "svetlana" },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Svetlana Lebedeva/ }));

    await waitFor(() => {
      expect(previewCalls).toBeGreaterThan(callsBeforeReselect);
    });
    expect(within(dialog).getByText("The person being merged has an open request")).toBeDefined();
    expect(
      (within(dialog).getByRole("button", { name: "Merge people" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("does not open the merge panel via ?panel=merge deep link on admin's own card", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    mockServer.use(...devPeopleHandlers);

    renderPeopleApp("/people/1?panel=merge");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Elena Sokolova/ })).toBeDefined();
      expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    });

    expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
  });

  it("does not open the merge panel via ?panel=merge deep link on a disabled person's card without offboarding", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    mockServer.use(
      http.get("*/api/people/2", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({
                id: 2,
                login: "oleg.kuznetsov",
                fullName: "Oleg Kuznetsov",
                email: "oleg.kuznetsov@example.com",
                status: "disabled",
              }),
              createdAt: "2026-10-02T09:00:00Z",
              disabledAt: "2026-10-05T09:00:00Z",
            },
          }),
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2?panel=merge");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
      expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    });

    expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
  });

  it("does not open the merge panel via ?panel=merge deep link on a person with active offboarding", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    mockServer.use(
      http.get("*/api/people/2", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({
                id: 2,
                login: "oleg.kuznetsov",
                fullName: "Oleg Kuznetsov",
                email: "oleg.kuznetsov@example.com",
              }),
              createdAt: "2026-10-02T09:00:00Z",
            },
            offboarding: createOffboardingProgress(),
          }),
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2?panel=merge");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
      expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    });

    expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
  });

  it("shows a merged banner linking to the kept person and hides admin actions on a merged person card", async () => {
    mockMe(
      createMeResponse({ role: "admin", adminCount: 2, person: createPersonSummary({ id: 1 }) }),
    );
    mockServer.use(
      http.get("*/api/people/9", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({
                id: 9,
                login: "svetlana.lebedeva",
                fullName: "Svetlana Lebedeva",
                kind: "legacy",
                status: "disabled",
                email: undefined,
                mergedInto: createSecondPersonSummary(),
              }),
              createdAt: "2026-08-10T09:00:00Z",
              disabledAt: "2026-10-05T09:00:00Z",
            },
            owns: [],
            grants: [],
            history: [],
            authUser: undefined,
            accounts: [
              createExternalAccount({
                id: 391,
                personId: 9,
                login: "svetlana.lebedeva",
                manualLink: true,
              }),
            ],
          }),
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/9?panel=merge");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Svetlana Lebedeva/ })).toBeDefined();
    });

    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("This profile was merged into");
    const targetLink = within(banner).getByRole("link", { name: "Oleg Kuznetsov" });
    expect(targetLink.getAttribute("href")).toBe("/people/2");

    expect(screen.getByText("Profile merged into another record.")).toBeDefined();
    expect(screen.queryByText("Person is offboarded.")).toBeNull();

    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Offboard" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Merge people" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Offboarding" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Accounts/ }));
    await waitFor(() => {
      expect(screen.getByText("kc-user-elena")).toBeDefined();
    });
    expect(screen.queryByRole("button", { name: "Link account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Sign-in" }));
    expect(await screen.findByText("No sign-in account")).toBeDefined();
    expect(
      within(screen.getByRole("main")).queryByRole("link", { name: "Users and roles" }),
    ).toBeNull();
  });

  it.each([
    {
      locale: "en" as const,
      accountsTab: /Accounts/,
      notInSystem: "Not in system",
      unlinkLabel: "Unlink",
      missingDescSnippet: "was not found in the latest GitLab snapshot",
      unlinkedToast: "Account unlinked",
    },
    {
      locale: "ru" as const,
      accountsTab: /Учётные записи/,
      notInSystem: "Нет в системе",
      unlinkLabel: "Отвязать",
      missingDescSnippet: "нет в последнем снимке GitLab",
      unlinkedToast: "Учётная запись отвязана",
    },
  ])(
    "shows Not in system tag and allows unlinking non-identity missing accounts only in $locale",
    async ({
      locale,
      accountsTab,
      notInSystem,
      unlinkLabel,
      missingDescSnippet,
      unlinkedToast,
    }) => {
      const unlinkedCalls: Array<{ id: string; personId: string | null }> = [];
      let accounts = [
        createExternalAccount({
          id: 401,
          system: { code: "keycloak", name: "Keycloak", mark: 0 },
          externalId: "kc-missing-1",
          login: "oleg.kc",
          personId: 2,
          createdByDopusk: true,
          missingInSnapshot: true,
          identitySystem: true,
        }),
        createExternalAccount({
          id: 402,
          system: { code: "gitlab", name: "GitLab", mark: 1 },
          externalId: "gl-missing-2",
          login: "oleg.gl",
          personId: 2,
          createdByDopusk: true,
          missingInSnapshot: true,
        }),
        createExternalAccount({
          id: 403,
          system: { code: "github", name: "GitHub", mark: 2 },
          externalId: "gh-present-3",
          login: "oleg.gh",
          personId: 2,
          createdByDopusk: false,
        }),
      ];

      mockMe(
        createMeResponse({
          role: "admin",
          adminCount: 2,
          locale,
          person: createPersonSummary({ id: 1 }),
        }),
      );
      mockServer.use(
        http.get("*/api/people/2", () =>
          HttpResponse.json(
            createPersonCard({
              person: {
                ...createPersonDirectoryItem({
                  id: 2,
                  login: "oleg.kuznetsov",
                  fullName: "Oleg Kuznetsov",
                  status: "active",
                }),
                createdAt: "2026-08-10T09:00:00Z",
              },
              accounts,
            }),
          ),
        ),
        http.delete("*/api/admin/external-accounts/:id/link", ({ params, request }) => {
          const id = String(params.id);
          const personId = new URL(request.url).searchParams.get("personId");
          unlinkedCalls.push({ id, personId });
          accounts = accounts.filter((acc) => acc.id !== Number(id));
          return HttpResponse.json({ id: Number(id) });
        }),
        ...devPeopleHandlers,
      );

      renderPeopleApp("/people/2", locale);
      await waitFor(() => {
        expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
      });

      fireEvent.click(screen.getByRole("tab", { name: accountsTab }));
      await screen.findByText("gl-missing-2");

      const kcRow = screen.getByText("kc-missing-1").closest("tr");
      const glRow = screen.getByText("gl-missing-2").closest("tr");
      const ghRow = screen.getByText("gh-present-3").closest("tr");
      if (!kcRow || !glRow || !ghRow) throw new Error("Expected account rows");

      expect(within(kcRow).getByText(notInSystem)).toBeDefined();
      expect(within(kcRow).queryByRole("button", { name: unlinkLabel })).toBeNull();

      expect(within(glRow).getByText(notInSystem)).toBeDefined();
      const unlinkBtn = within(glRow).getByRole("button", { name: unlinkLabel });

      expect(within(ghRow).queryByText(notInSystem)).toBeNull();
      expect(within(ghRow).queryByRole("button", { name: unlinkLabel })).toBeNull();

      fireEvent.click(unlinkBtn);
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent?.replace(/\u00a0/g, " ")).toContain(missingDescSnippet);

      fireEvent.click(within(dialog).getByRole("button", { name: unlinkLabel }));
      await waitFor(() => {
        expect(unlinkedCalls).toEqual([{ id: "402", personId: "2" }]);
      });
      await screen.findByText(unlinkedToast);
    },
  );

  it.each([
    {
      locale: "en" as const,
      accountsTab: /Accounts/,
      directRolesLabel: "Direct roles",
      outsideCatalogLabel: "outside catalog",
    },
    {
      locale: "ru" as const,
      accountsTab: /Учётные записи/,
      directRolesLabel: "Прямые роли",
      outsideCatalogLabel: "вне каталога",
    },
  ])(
    "displays Keycloak directRoles and marks outside-catalog roles on Accounts tab in $locale, hidden for non-admin",
    async ({ locale, accountsTab, directRolesLabel, outsideCatalogLabel }) => {
      mockMe(createMeResponse({ role: "admin", adminCount: 2, locale }));
      mockServer.use(...devPeopleHandlers);

      renderPeopleApp("/people/2", locale);

      await waitFor(() => {
        expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
      });

      fireEvent.click(screen.getByRole("tab", { name: accountsTab }));
      await screen.findByText("kc-oleg.kuznetsov");

      const kcRow = screen.getByText("kc-oleg.kuznetsov").closest("tr");
      const glRow = screen.getByText("gl-2").closest("tr");
      if (!kcRow || !glRow) throw new Error("Expected Keycloak and GitLab account rows");

      expect(within(kcRow).getByText(directRolesLabel)).toBeDefined();
      expect(within(kcRow).getByText("realm:dashboard-editor")).toBeDefined();
      expect(within(kcRow).getByText("realm:legacy-support")).toBeDefined();
      expect(within(kcRow).getByText("realm:ops-bundle")).toBeDefined();

      const legacyItem = within(kcRow).getByText("realm:legacy-support").closest("li");
      const opsItem = within(kcRow).getByText("realm:ops-bundle").closest("li");
      const catalogItem = within(kcRow).getByText("realm:dashboard-editor").closest("li");
      expect(legacyItem).not.toBeNull();
      expect(opsItem).not.toBeNull();
      expect(catalogItem).not.toBeNull();
      expect(
        within(legacyItem as HTMLElement).getByText(outsideCatalogLabel, { selector: ".tag" }),
      ).toBeDefined();
      expect(
        within(opsItem as HTMLElement).getByText(outsideCatalogLabel, { selector: ".tag" }),
      ).toBeDefined();
      expect(within(catalogItem as HTMLElement).queryByText(outsideCatalogLabel)).toBeNull();
      expect(within(glRow).queryByText(directRolesLabel)).toBeNull();

      cleanup();

      window.sessionStorage.setItem("dopusk.mockRole", "user");
      mockMe(
        createMeResponse({
          role: "user",
          adminCount: undefined,
          locale,
          person: createPersonSummary({ id: 1 }),
        }),
      );
      mockServer.use(...devPeopleHandlers);

      renderPeopleApp("/people/2", locale);
      await waitFor(() => {
        expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
      });
      expect(screen.queryByRole("tab", { name: accountsTab })).toBeNull();
    },
  );

  it("shows Unlink on admin's own card only for accounts with canSelfUnlink: true and keeps Link account hidden", async () => {
    const unlinkedCalls: Array<{ id: string; personId: string | null }> = [];
    let accounts = [
      createExternalAccount({
        id: 501,
        system: { code: "gitlab", name: "GitLab", mark: 1 },
        externalId: "gl-self-unlinkable",
        login: "elena.gl",
        personId: 1,
        createdByDopusk: true,
        missingInSnapshot: true,
        canSelfUnlink: true,
      }),
      createExternalAccount({
        id: 502,
        system: { code: "github", name: "GitHub", mark: 2 },
        externalId: "gh-self-blocked",
        login: "elena.gh",
        personId: 1,
        createdByDopusk: true,
        missingInSnapshot: true,
      }),
      createExternalAccount({
        id: 503,
        system: { code: "grafana", name: "Grafana", mark: 3 },
        externalId: "gr-self-manual-live",
        login: "elena.gr",
        personId: 1,
        createdByDopusk: false,
        manualLink: true,
      }),
      createExternalAccount({
        id: 504,
        system: { code: "keycloak", name: "Keycloak", mark: 0 },
        externalId: "kc-self-identity",
        login: "elena.kc",
        personId: 1,
        createdByDopusk: true,
        missingInSnapshot: true,
        identitySystem: true,
      }),
    ];

    mockMe(
      createMeResponse({
        role: "admin",
        adminCount: 2,
        locale: "en",
        person: createPersonSummary({ id: 1 }),
      }),
    );
    mockServer.use(
      http.get("*/api/people/1", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({
                id: 1,
                login: "elena.sokolova",
                fullName: "Elena Sokolova",
                status: "active",
              }),
              createdAt: "2026-08-10T09:00:00Z",
            },
            accounts,
          }),
        ),
      ),
      http.delete("*/api/admin/external-accounts/:id/link", ({ params, request }) => {
        const id = String(params.id);
        const personId = new URL(request.url).searchParams.get("personId");
        unlinkedCalls.push({ id, personId });
        accounts = accounts.filter((acc) => acc.id !== Number(id));
        return HttpResponse.json({ id: Number(id) });
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/1", "en");
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Elena Sokolova/ })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("tab", { name: /Accounts/ }));
    await screen.findByText("gl-self-unlinkable");

    expect(screen.queryByRole("button", { name: "Link account" })).toBeNull();

    const unlinkableRow = screen.getByText("gl-self-unlinkable").closest("tr");
    const blockedRow = screen.getByText("gh-self-blocked").closest("tr");
    const manualLiveRow = screen.getByText("gr-self-manual-live").closest("tr");
    const identityRow = screen.getByText("kc-self-identity").closest("tr");
    if (!unlinkableRow || !blockedRow || !manualLiveRow || !identityRow) {
      throw new Error("Expected all 4 account rows");
    }

    const unlinkBtn = within(unlinkableRow).getByRole("button", { name: "Unlink" });
    expect(within(blockedRow).queryByRole("button", { name: "Unlink" })).toBeNull();
    expect(within(manualLiveRow).queryByRole("button", { name: "Unlink" })).toBeNull();
    expect(within(identityRow).queryByRole("button", { name: "Unlink" })).toBeNull();

    fireEvent.click(unlinkBtn);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent?.replace(/\u00a0/g, " ")).toContain(
      "was not found in the latest GitLab snapshot",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Unlink" }));
    await waitFor(() => {
      expect(unlinkedCalls).toEqual([{ id: "501", personId: "1" }]);
    });
    await screen.findByText("Account unlinked");
  });

  it("hides Link and Unlink only from the owner of a service identity", async () => {
    const card = createPersonCard({
      person: {
        ...createPersonDirectoryItem({
          id: 5,
          login: "svc-gitlab-runner",
          fullName: "GitLab CI Runner",
          kind: "service",
          email: undefined,
          owner: createPersonSummary({ id: 1 }),
        }),
        createdAt: "2026-08-10T09:00:00Z",
      },
      owns: [],
      grants: [],
      history: [],
      authUser: undefined,
      accounts: [
        createExternalAccount({
          id: 601,
          externalId: "gl-runner",
          personId: 5,
          manualLink: true,
        }),
      ],
    });
    const openAccountsAs = async (person: MeResponse["person"]) => {
      mockMe(createMeResponse({ role: "admin", adminCount: 2, person }));
      mockServer.use(
        http.get("*/api/people/5", () => HttpResponse.json(card)),
        ...devPeopleHandlers,
      );
      renderPeopleApp("/people/5");
      await waitFor(() => {
        expect(screen.getByRole("heading", { level: 1, name: /GitLab CI Runner/ })).toBeDefined();
      });
      fireEvent.click(screen.getByRole("tab", { name: /Accounts/ }));
      await screen.findByText("gl-runner");
    };

    await openAccountsAs(createPersonSummary({ id: 1 }));
    expect(screen.queryByRole("button", { name: "Link account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();

    cleanup();
    await openAccountsAs(createSecondPersonSummary());
    expect(screen.getByRole("button", { name: "Link account" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Unlink" })).toBeDefined();
  });

  it("enforces self-unlink guards consistently in devPeopleHandlers including the linked mock account (#657-05)", async () => {
    mockServer.use(...devPeopleHandlers);

    // Link mock account 9810 to person 2
    const linkRes = await fetch("http://localhost:3000/api/admin/external-accounts/9810/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ personId: 2 }),
    });
    expect(linkRes.status).toBe(200);

    // Self-unlink attempt targeting person 2's linked mock account 9810 with personId=1 must fail 403 own_account and keep person 2's link
    const foreignMockDelete = await fetch(
      "http://localhost:3000/api/admin/external-accounts/9810/link?personId=1",
      { method: "DELETE" },
    );
    expect(foreignMockDelete.status).toBe(403);
    expect(await foreignMockDelete.json()).toMatchObject({ details: { reason: "own_account" } });

    const person2AfterDenied = (await (
      await fetch("http://localhost:3000/api/people/2")
    ).json()) as { accounts?: Array<{ id: number }> };
    expect(person2AfterDenied.accounts?.some((acc) => acc.id === 9810)).toBe(true);

    // Own identity system account -> 403 identity_system_manual_link
    const ownIdpDelete = await fetch(
      "http://localhost:3000/api/admin/external-accounts/301/link?personId=1",
      { method: "DELETE" },
    );
    expect(ownIdpDelete.status).toBe(403);
    expect(await ownIdpDelete.json()).toMatchObject({
      details: { reason: "identity_system_manual_link" },
    });

    // Own live account without canSelfUnlink and unknown accountId -> 403 own_account
    for (const accId of [302, 999999]) {
      const res = await fetch(
        `http://localhost:3000/api/admin/external-accounts/${accId}/link?personId=1`,
        { method: "DELETE" },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ details: { reason: "own_account" } });
    }

    // Peer admin unlinking mock account 9810 from person 2 succeeds
    const peerDelete = await fetch(
      "http://localhost:3000/api/admin/external-accounts/9810/link?personId=2",
      { method: "DELETE" },
    );
    expect(peerDelete.status).toBe(200);
    expect(await peerDelete.json()).toEqual({ id: 9810 });
  });
});
