import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createAdminSystemSummary,
  createAdminUser,
  createApprovalQueueItem,
  createCatalogDetail,
  createCatalogItem,
  createDecidedApprovalItem,
  createDriftItem,
  createEntitlementHolder,
  createMeResponse,
  createMyGrant,
  createPersonDirectoryItem,
  createPersonSummary,
  createReconcileRun,
  createReconcileSummaryResponse,
  createRequestDetail,
  createRequestListItem,
  createSetupCompletion,
  createSetupState,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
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

function mockAdminContext() {
  return [
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/setup", () =>
      HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
    ),
  ];
}

describe("@dopusk/web infinite lists pagination (#61)", () => {
  it("puts the non-requestable state and compact owner count beside the admin catalog name", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/catalog", () =>
        HttpResponse.json({
          items: [
            createAdminCatalogItem({
              id: 21,
              name: "Managed Access",
              isRequestable: false,
              owners: [],
            }),
          ],
          nextCursor: null,
        }),
      ),
    );
    renderRoute("/admin/catalog");
    const row = (await screen.findByRole("link", { name: "Managed Access" })).closest("tr");
    if (!(row instanceof HTMLElement)) throw new Error("Missing admin catalog row");
    expect(within(row).getByText("Not requestable")).toBeTruthy();
    expect(row.querySelector("td.col-main .tbl-meta-med")?.textContent).toContain("No owners");
    expect(screen.queryByRole("columnheader", { name: "Requestable" })).toBeNull();
  });
  it("shows catalog status badges and actions for each access state", async () => {
    const expiresAt = new Date(Date.now() + 8 * 86_400_000).toISOString();
    const items = [
      createCatalogItem({ id: 1, name: "Available" }),
      createCatalogItem({ id: 2, name: "Permanent", mine: { grantId: 12 } }),
      createCatalogItem({ id: 3, name: "Expiring", mine: { grantId: 13, expiresAt } }),
      createCatalogItem({ id: 4, name: "Pending Access", pendingItemId: 14, pendingRequestId: 44 }),
      createCatalogItem({
        id: 5,
        name: "Extension",
        mine: { grantId: 15, expiresAt },
        pendingItemId: 15,
        pendingRequestId: 45,
      }),
      createCatalogItem({ id: 6, name: "Pending without request", pendingItemId: 16 }),
      createCatalogItem({
        id: 7,
        name: "Granted Later",
        mine: { grantId: 17, expiresAt: new Date(Date.now() + 40 * 86_400_000).toISOString() },
      }),
    ];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );
    renderRoute("/catalog");
    const rowFor = async (name: string) => {
      const row = (await screen.findByRole("link", { name })).closest("tr");
      if (!(row instanceof HTMLElement)) throw new Error(`Missing row for ${name}`);
      return within(row);
    };
    const permanent = await rowFor("Permanent");
    expect(
      permanent.getByText("Already granted").closest(".st")?.querySelector("svg"),
    ).toBeTruthy();
    expect(permanent.queryByRole("button", { name: /^Add to request: / })).toBeNull();
    const later = await rowFor("Granted Later");
    expect(later.getByText(/^Already granted until /).closest(".st.warn")).toBeNull();
    expect(later.queryByRole("link", { name: "Extend" })).toBeNull();
    expect(later.queryByRole("button", { name: /^Add to request: / })).toBeNull();
    const expiring = await rowFor("Expiring");
    expect(
      expiring
        .getByText(/^Expires /)
        .closest(".st.warn")
        ?.querySelector("svg"),
    ).toBeTruthy();
    const checkIcon = permanent
      .getByText("Already granted")
      .closest(".st")
      ?.querySelector("path")
      ?.getAttribute("d");
    const clockIcon = expiring
      .getByText(/^Expires /)
      .closest(".st")
      ?.querySelector("path")
      ?.getAttribute("d");
    expect(clockIcon).not.toBe(checkIcon);
    expect(expiring.getByRole("link", { name: "Extend" }).getAttribute("href")).toContain(
      "extend=13",
    );
    const pending = await rowFor("Pending Access");
    expect(pending.getByText("Pending").closest(".st")?.querySelector("svg")).toBeTruthy();
    expect(
      pending.getByText("Pending").closest(".st")?.querySelector("path")?.getAttribute("d"),
    ).toBe(clockIcon);
    expect(pending.getByRole("link", { name: "Open request" }).getAttribute("href")).toBe(
      "/requests/44",
    );
    const extension = await rowFor("Extension");
    expect(
      extension.getByText("Extension pending").closest(".st")?.querySelector("svg"),
    ).toBeTruthy();
    expect(extension.getByText("Extension pending").closest(".st.warn")).toBeNull();
    expect(extension.getByRole("link", { name: "Open request" }).getAttribute("href")).toBe(
      "/requests/45",
    );
    expect(
      (await rowFor("Pending without request")).queryByRole("button", {
        name: /^Add to request: /,
      }),
    ).toBeNull();
    const available = await rowFor("Available");
    fireEvent.click(available.getByRole("button", { name: "Add to request: Available" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      available.getByRole("button", { name: "Remove from request: Available" }).textContent?.trim(),
    ).toBe("In request");
  });

  it("does not offer to extend another person's expiring access", async () => {
    const expiresAt = new Date(Date.now() + 8 * 86_400_000).toISOString();
    let loadedRecipient = false;
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/people/72", () =>
        HttpResponse.json({ person: createPersonDirectoryItem({ id: 72 }) }),
      ),
      http.get("*/api/catalog", ({ request }) => {
        const forRecipient = new URL(request.url).searchParams.get("for") === "72";
        if (forRecipient) loadedRecipient = true;
        return HttpResponse.json({
          items: [
            createCatalogItem({
              id: 7,
              name: "Other Person Access",
              mine: forRecipient ? { grantId: 77, expiresAt } : undefined,
            }),
          ],
          nextCursor: null,
        });
      }),
    );
    renderRoute("/catalog?for=72");
    await waitFor(() => expect(loadedRecipient).toBe(true));
    const row = (await screen.findByRole("link", { name: "Other Person Access" })).closest("tr");
    if (!(row instanceof HTMLElement)) throw new Error("Missing catalog row");
    await waitFor(() =>
      expect(within(row).queryByRole("button", { name: /^Add to request: / })).toBeNull(),
    );
    expect(within(row).queryByRole("link", { name: "Extend" })).toBeNull();
    expect(within(row).getByText(/^Expires /)).toBeTruthy();
  });

  it("does not offer self-extension while another recipient is loading", async () => {
    let releasePerson: (() => void) | undefined;
    const personReady = new Promise<void>((resolve) => {
      releasePerson = resolve;
    });
    const expiresAt = new Date(Date.now() + 8 * 86_400_000).toISOString();
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/people/72", async () => {
        await personReady;
        return HttpResponse.json({ person: createPersonDirectoryItem({ id: 72 }) });
      }),
      http.get("*/api/catalog", () =>
        HttpResponse.json({
          items: [
            createCatalogItem({
              id: 7,
              name: "Loading Recipient Access",
              mine: { grantId: 77, expiresAt },
            }),
          ],
          nextCursor: null,
        }),
      ),
    );
    try {
      renderRoute("/catalog?for=72");
      const row = (await screen.findByText(/^Expires /)).closest("tr");
      if (!(row instanceof HTMLElement)) throw new Error("Missing catalog row");
      expect(within(row).queryByRole("link", { name: "Extend" })).toBeNull();
    } finally {
      releasePerson?.();
    }
  });

  it("waits for the full recipient catalog before proceeding and retries a failed page", async () => {
    const first = createCatalogItem({ id: 1, name: "Available Access" });
    let releasePage: (() => void) | undefined;
    const pageReady = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let failPage = true;
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog", async ({ request }) => {
        if (!new URL(request.url).searchParams.has("cursor")) {
          return HttpResponse.json({ items: [first], nextCursor: "next" });
        }
        await pageReady;
        return failPage
          ? new HttpResponse(null, { status: 500 })
          : HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    try {
      renderRoute("/catalog");
      const row = (await screen.findByText("Available Access")).closest("tr");
      if (!(row instanceof HTMLElement)) throw new Error("Missing catalog row");
      fireEvent.click(
        within(row).getByRole("button", { name: "Add to request: Available Access" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Continue to request" }));
      const next = await screen.findByRole("button", { name: "Next: duration and justification" });
      expect(next.hasAttribute("disabled")).toBe(true);
      releasePage?.();
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(next.hasAttribute("disabled")).toBe(true);
      failPage = false;
      fireEvent.click(retry);
      await waitFor(() => expect(next.hasAttribute("disabled")).toBe(false));
    } finally {
      releasePage?.();
    }
  });

  it("keeps a second-page catalog item eligible when the owned filter is removed", async () => {
    const first = createCatalogItem({ id: 1, name: "Already Owned", mine: { grantId: 1 } });
    const second = createCatalogItem({ id: 2, name: "Later Available" });
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return HttpResponse.json(
          cursor ? { items: [second], nextCursor: null } : { items: [first], nextCursor: "next" },
        );
      }),
    );
    renderRoute("/catalog?hideOwned=true");
    const title = await screen.findByText("Later Available");
    const row = title.closest("tr");
    if (!(row instanceof HTMLElement)) throw new Error("Missing catalog row");
    fireEvent.click(within(row).getByRole("button", { name: "Add to request: Later Available" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to request" }));
    await screen.findByRole("button", { name: "Next: duration and justification" });
    expect(screen.queryByText("Access unavailable · will not be included")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const toggle = screen.getByRole("checkbox", { name: "Hide access I already have" });
    const nativeInput =
      toggle.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
    if (!nativeInput) throw new Error("Missing checkbox input");
    fireEvent.click(nativeInput);
    await screen.findByText("Already Owned");
    const cartButton = await screen.findByRole("button", { name: "In request: 1" });
    fireEvent.click(cartButton);
    await screen.findByRole("button", { name: "Next: duration and justification" });
    expect(screen.queryByText("Access unavailable · will not be included")).toBeNull();
  });
  it.each(["/admin/catalog/40", "/catalog/40?tab=edit"])(
    "adds consecutive owners, removes one, and saves the remaining owner in %s",
    async (path) => {
      const first = createPersonDirectoryItem({
        id: 71,
        login: "first.owner",
        fullName: "First Owner",
      });
      const second = createPersonDirectoryItem({
        id: 72,
        login: "second.owner",
        fullName: "Second Owner",
      });
      const detail = createAdminEntitlementDetail({
        id: 40,
        name: "Owner Test Access",
        owners: [],
      });
      let saved: unknown;
      mockServer.use(
        ...mockAdminContext(),
        http.get("*/api/admin/systems", () =>
          HttpResponse.json({ items: [createAdminSystemSummary()] }),
        ),
        http.get("*/api/admin/entitlements/40", () => HttpResponse.json(detail)),
        http.get("*/api/catalog/40", () =>
          HttpResponse.json(createCatalogDetail({ id: 40, name: "Owner Test Access", owners: [] })),
        ),
        http.patch("*/api/admin/entitlements/40", () => HttpResponse.json(detail)),
        http.put("*/api/admin/entitlements/40/owners", async ({ request }) => {
          saved = await request.json();
          return HttpResponse.json({ owners: [] });
        }),
        http.get("*/api/people", ({ request }) => {
          const q = new URL(request.url).searchParams.get("q") ?? "";
          return HttpResponse.json({
            items: q.startsWith("first") ? [first] : [second],
            nextCursor: null,
          });
        }),
      );
      renderRoute(path);
      const search = await screen.findByRole("searchbox", { name: "Add access owner" });
      fireEvent.focus(search);
      fireEvent.change(search, { target: { value: "first" } });
      fireEvent.mouseDown(await screen.findByRole("option", { name: /First Owner/ }));
      fireEvent.change(search, { target: { value: "second" } });
      fireEvent.mouseDown(await screen.findByRole("option", { name: /Second Owner/ }));
      fireEvent.click(screen.getByRole("button", { name: "Remove owner: First Owner" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(saved).toEqual({ personIds: [72] }));
    },
  );

  it("keeps consecutive system owner changes when each is saved", async () => {
    const first = createPersonDirectoryItem({
      id: 71,
      login: "first.owner",
      fullName: "First Owner",
    });
    const second = createPersonDirectoryItem({
      id: 72,
      login: "second.owner",
      fullName: "Second Owner",
    });
    const saved: number[][] = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({ items: [createAdminSystemSummary({ owners: [] })] }),
      ),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items: [], nextCursor: null })),
      http.get("*/api/people", ({ request }) => {
        const q = new URL(request.url).searchParams.get("q") ?? "";
        return HttpResponse.json({
          items: q.startsWith("first") ? [first] : [second],
          nextCursor: null,
        });
      }),
      http.put("*/api/admin/systems/keycloak/owners", async ({ request }) => {
        const body = (await request.json()) as { personIds: number[] };
        saved.push(body.personIds);
        return HttpResponse.json({
          systemCode: "keycloak",
          owners: body.personIds.map((id) => ({
            ...(id === first.id ? first : second),
            inherited: false,
          })),
        });
      }),
    );
    renderRoute("/systems/keycloak");
    const search = await screen.findByRole("combobox", { name: "Add owner" });
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "first" } });
    fireEvent.click(await screen.findByRole("option", { name: /First Owner/ }));
    await waitFor(() => expect(saved).toEqual([[71]]));
    fireEvent.change(search, { target: { value: "second" } });
    fireEvent.click(await screen.findByRole("option", { name: /Second Owner/ }));
    await waitFor(() => expect(saved).toEqual([[71], [71, 72]]));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Remove owner: First Owner" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove owner: First Owner" }));
    await waitFor(() => expect(saved).toEqual([[71], [71, 72], [72]]));
  });
  it("lays out request participants and an unspecified justification in the sidebar", async () => {
    const author = createPersonSummary({ id: 12, fullName: "First Author", login: "first.author" });
    const beneficiary = createPersonSummary({
      id: 13,
      fullName: "Second Recipient",
      login: "second.recipient",
    });
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/requests/901", () =>
        HttpResponse.json(createRequestDetail({ id: 901, author, beneficiary, justification: "" })),
      ),
    );
    renderRoute("/requests/901");
    const title = await screen.findByText("About this request");
    const panel = title.closest(".panel");
    if (!(panel instanceof HTMLElement)) throw new Error("Missing request sidebar");
    const authorLink = within(panel).getByRole("link", { name: author.fullName });
    const recipientLink = within(panel).getByRole("link", { name: beneficiary.fullName });
    expect(authorLink.getAttribute("href")).toBe(`/people/${author.id}`);
    expect(recipientLink.getAttribute("href")).toBe(`/people/${beneficiary.id}`);
    expect(within(panel).getByText("Not provided")).toBeDefined();
    expect(within(panel).getByText("Sent").nextElementSibling?.classList.contains("mono")).toBe(
      false,
    );
  });
  it("finds a blocked user on a later page when the filter is active", async () => {
    const cursors: Array<string | null> = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/users", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        cursors.push(cursor);
        return cursor
          ? HttpResponse.json({
              items: [createAdminUser({ id: "blocked", name: "Blocked Page Two", banned: true })],
              nextCursor: null,
            })
          : HttpResponse.json({
              items: [createAdminUser({ id: "normal", name: "Normal User", banned: false })],
              nextCursor: "next",
            });
      }),
    );
    renderRoute("/admin/users?blocked=true");
    await screen.findByText("Blocked Page Two");
    expect(cursors).toEqual([null, "next"]);
  });

  it("marks user segment totals as incomplete while another page exists", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/users", () =>
        HttpResponse.json({
          items: [createAdminUser({ id: "user", name: "Regular User", role: "user" })],
          nextCursor: "next",
        }),
      ),
    );
    renderRoute("/admin/users");
    await screen.findByText("Regular User");
    expect(document.querySelector(".summary .sleg")).toBeNull();
  });

  it.each(["catalog", "access"])("hides incomplete %s segment totals", async (view) => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({ items: [createAdminSystemSummary()] }),
      ),
      http.get("*/api/admin/catalog", () =>
        HttpResponse.json({
          items: [createAdminCatalogItem({ name: "Catalog Summary Item" })],
          nextCursor: "next",
        }),
      ),
      http.get("*/api/grants/mine", () =>
        HttpResponse.json({
          items: [
            createMyGrant({
              entitlement: {
                id: 8,
                name: "Access Summary Item",
                code: "access",
                approvalClass: "standard",
                term: { perpetual: true },
              },
            }),
          ],
          nextCursor: "next",
        }),
      ),
    );
    renderRoute(view === "catalog" ? "/admin/catalog" : "/access");
    await screen.findByText(view === "catalog" ? "Catalog Summary Item" : "Access Summary Item");
    expect(document.querySelector(".summary .sleg")).toBeNull();
  });

  it("keeps pagination available when the first user page is empty", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/users", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return cursor
          ? HttpResponse.json({
              items: [createAdminUser({ id: "later", name: "Later User" })],
              nextCursor: null,
            })
          : HttpResponse.json({ items: [], nextCursor: "next" });
      }),
    );
    renderRoute("/admin/users");
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await screen.findByText("Later User");
  });

  it("offers retry when automatic loading of filtered users fails", async () => {
    let attempts = 0;
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/users", ({ request }) => {
        if (!new URL(request.url).searchParams.get("cursor"))
          return HttpResponse.json({ items: [], nextCursor: "next" });
        attempts += 1;
        return attempts === 1
          ? new HttpResponse(null, { status: 500 })
          : HttpResponse.json({
              items: [
                createAdminUser({ id: "blocked", name: "Blocked After Retry", banned: true }),
              ],
              nextCursor: null,
            });
      }),
    );
    renderRoute("/admin/users?blocked=true");
    const buttons = await screen.findAllByRole("button", { name: "Retry" });
    const retry = buttons.at(-1);
    if (!retry) throw new Error("Missing retry button");
    fireEvent.click(retry);
    await screen.findByText("Blocked After Retry");
    expect(attempts).toBe(2);
  });

  it("labels and aligns the object drift count in the runs table", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/reconcile/summary", () =>
        HttpResponse.json(createReconcileSummaryResponse()),
      ),
      http.get("*/api/drift", () => HttpResponse.json({ items: [], nextCursor: null })),
      http.get("*/api/reconcile/runs", () =>
        HttpResponse.json({ items: [createReconcileRun({ objectFound: 3 })], nextCursor: null }),
      ),
    );
    renderRoute("/drift?tab=runs");
    const header = await screen.findByRole("columnheader", { name: "Objects" });
    const metric = screen.getByRole("cell", { name: "3" });
    expect(metric.getAttribute("data-label")).toBe(header.textContent);
    expect([...header.classList]).toEqual(expect.arrayContaining(["num", "col-fit"]));
    expect([...metric.classList]).toEqual(expect.arrayContaining(["num", "col-fit"]));
  });

  it("shows object drift details in the compact resource table", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      http.get("*/api/drift", () =>
        HttpResponse.json({
          items: [
            createDriftItem({
              id: 401,
              kind: "object",
              effectiveMode: "observe",
              object: { groupMissing: true },
              account: undefined,
              person: undefined,
            }),
            createDriftItem({
              id: 402,
              kind: "object",
              effectiveMode: "enforce",
              object: { missingRoles: ["realm:editor"] },
              account: undefined,
              person: undefined,
            }),
          ],
          nextCursor: null,
        }),
      ),
    );
    const { container } = renderRoute("/catalog/10?tab=drift");
    await screen.findByRole("columnheader", { name: "Details" });
    const compact = [...container.querySelectorAll("tbody td.col-main .tbl-meta-med")].map(
      (meta) => meta.textContent,
    );
    expect(compact).toEqual([
      expect.stringContaining("group not found in the system"),
      expect.stringMatching(/Roles differ from the catalog.*realm:editor.*will be restored/),
    ]);
    expect(compact[1]).not.toContain("will be granted");
  });

  it.each(["drift", "closed", "runs"])("searches later pages in %s", async (tab) => {
    const cursors: Array<string | null> = [];
    const sys = createSystemSummaryRef();
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/reconcile/summary", () =>
        HttpResponse.json(createReconcileSummaryResponse()),
      ),
      http.get("*/api/drift", ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get("cursor");
        if (tab !== "runs" && url.searchParams.get("open") === (tab === "drift" ? "true" : "false"))
          cursors.push(cursor);
        return HttpResponse.json({
          items: [
            createDriftItem({
              id: cursor ? 2 : 1,
              entitlement: {
                id: cursor ? 2 : 1,
                code: "item",
                name: cursor ? "Needle Access" : "Other Access",
                system: sys,
              },
            }),
          ],
          nextCursor: cursor ? null : "next",
        });
      }),
      http.get("*/api/reconcile/runs", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        cursors.push(cursor);
        return HttpResponse.json({
          items: [
            createReconcileRun({
              id: cursor ? 2 : 1,
              system: createSystemSummaryRef({ name: cursor ? "Needle System" : "Other System" }),
            }),
          ],
          nextCursor: cursor ? null : "next",
        });
      }),
    );
    renderRoute(`/drift?tab=${tab}&q=needle`);
    await screen.findByText(tab === "runs" ? "Needle System" : "Needle Access");
    expect(cursors).toContain("next");
  });

  it("searches later pages of access history", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/grants/mine", ({ request }) => {
        const url = new URL(request.url);
        if (!url.searchParams.get("history"))
          return HttpResponse.json({ items: [], nextCursor: null });
        const cursor = url.searchParams.get("cursor");
        return HttpResponse.json({
          items: [
            createMyGrant({
              id: cursor ? 2 : 1,
              status: "revoked",
              entitlement: {
                id: cursor ? 2 : 1,
                code: "access",
                name: cursor ? "Needle History" : "Other History",
                approvalClass: "standard",
                term: { perpetual: true },
              },
            }),
          ],
          nextCursor: cursor ? null : "next",
        });
      }),
    );
    renderRoute("/?tab=history&q=needle");
    await screen.findByText("Needle History");
  });

  it("finds unowned access on a later catalog page", async () => {
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return HttpResponse.json({
          items: [
            createCatalogItem({
              id: cursor ? 2 : 1,
              name: cursor ? "Unowned Page Two" : "Owned Page One",
              mine: cursor ? undefined : { grantId: 1 },
            }),
          ],
          nextCursor: cursor ? null : "next",
        });
      }),
    );
    renderRoute("/catalog?hideOwned=true");
    await screen.findByText("Unowned Page Two");
    expect(screen.queryByText("Owned Page One")).toBeNull();
  });

  it("links the first owner and opens the resource for additional owners", async () => {
    const owners = [
      createPersonSummary({ id: 1, login: "first", fullName: "First Owner" }),
      createPersonSummary({ id: 2, login: "second", fullName: "Second Owner" }),
      createPersonSummary({ id: 3, login: "third", fullName: "Third Owner" }),
      createPersonSummary({ id: 4, login: "fourth", fullName: "Fourth Owner" }),
    ];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog", () =>
        HttpResponse.json({
          items: [createCatalogItem({ name: "Access With Owners", owners })],
          nextCursor: null,
        }),
      ),
    );
    renderRoute("/catalog");
    await screen.findByText("Access With Owners");
    const ownerCell = document.querySelector("td.catalog-owners");
    if (!(ownerCell instanceof HTMLElement)) throw new Error("Missing owners cell");
    const ownerLink = within(ownerCell).getByRole("link", { name: "First Owner" });
    expect(ownerLink.getAttribute("href")).toBe("/people/1");
    expect(ownerLink.querySelector(".av svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(within(ownerCell).getByRole("link", { name: "+3 more" }).getAttribute("href")).toBe(
      "/catalog/10",
    );
  });

  it("finds requests for the current person on later pages", async () => {
    const me = createMeResponse({ role: "admin", adminCount: 2 });
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/requests", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return HttpResponse.json({
          items: [
            createRequestListItem({
              id: cursor ? 222 : 111,
              author: createPersonSummary({ id: cursor ? 9 : me.person.id }),
              beneficiary: createPersonSummary({ id: cursor ? me.person.id : 9 }),
            }),
          ],
          nextCursor: cursor ? null : "next",
        });
      }),
    );
    renderRoute("/requests?tab=forMe");
    await screen.findByText("0222");
  });
  it("loads the second page in UsersRolesView and shows N+ count while truncated", async () => {
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/users", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        if (cursor === "u-page-2") {
          return HttpResponse.json({
            items: [
              createAdminUser({
                id: "user-3",
                name: "User Page Two",
                email: "page2@example.com",
                role: "user",
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createAdminUser({
              id: "user-1",
              name: "User One",
              email: "u1@example.com",
              role: "admin",
            }),
            createAdminUser({
              id: "user-2",
              name: "User Two",
              email: "u2@example.com",
              role: "user",
            }),
          ],
          nextCursor: "u-page-2",
        });
      }),
    );

    renderRoute("/admin/users");

    await screen.findByText("User One");
    expect(screen.getByText("Users: 2+")).toBeDefined();
    expect(screen.queryByText("User Page Two")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("User Page Two");
    expect(screen.getByText("Users: 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "u-page-2"]);
  });

  it("loads the second page in CatalogAdminListView and shows N+ count while truncated", async () => {
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({ items: [createAdminSystemSummary()] }),
      ),
      http.get("*/api/admin/catalog", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        if (cursor === "ca-page-2") {
          return HttpResponse.json({
            items: [
              createAdminCatalogItem({ id: 203, code: "res-3", name: "Catalog Item Page Two" }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createAdminCatalogItem({ id: 201, code: "res-1", name: "Catalog Item One" }),
            createAdminCatalogItem({ id: 202, code: "res-2", name: "Catalog Item Two" }),
          ],
          nextCursor: "ca-page-2",
        });
      }),
    );

    renderRoute("/admin/catalog");

    await screen.findByText("Catalog Item One");
    expect(screen.getByText("Showing 2+")).toBeDefined();
    expect(screen.queryByText("Catalog Item Page Two")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("Catalog Item Page Two");
    expect(screen.getByText("Showing 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "ca-page-2"]);
  });

  it("loads the second page in DriftView for open drift, closed drift, and runs", async () => {
    const openCursors: Array<string | null> = [];
    const closedCursors: Array<string | null> = [];
    const runCursors: Array<string | null> = [];
    const sys = createSystemSummaryRef();

    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/reconcile/summary", () =>
        HttpResponse.json(
          createReconcileSummaryResponse({
            systems: [
              {
                system: sys,
                ceiling: "observe",
                snapshotAt: "2026-11-27T12:00:00Z",
                snapshotMissing: false,
                openDriftCount: 3,
              },
            ],
          }),
        ),
      ),
      http.get("*/api/drift", ({ request }) => {
        const sp = new URL(request.url).searchParams;
        const openParam = sp.get("open");
        const cursor = sp.get("cursor");
        if (openParam === "false") {
          closedCursors.push(cursor);
          if (cursor === "closed-p2") {
            return HttpResponse.json({
              items: [
                createDriftItem({
                  id: 903,
                  resolution: "accepted",
                  entitlement: { id: 33, code: "c-3", name: "Closed Page Two", system: sys },
                }),
              ],
              nextCursor: null,
            });
          }
          return HttpResponse.json({
            items: [
              createDriftItem({
                id: 901,
                resolution: "accepted",
                entitlement: { id: 31, code: "c-1", name: "Closed Item One", system: sys },
              }),
              createDriftItem({
                id: 902,
                resolution: "enforced",
                entitlement: { id: 32, code: "c-2", name: "Closed Item Two", system: sys },
              }),
            ],
            nextCursor: "closed-p2",
          });
        }
        openCursors.push(cursor);
        if (cursor === "open-p2") {
          return HttpResponse.json({
            items: [
              createDriftItem({
                id: 803,
                entitlement: { id: 23, code: "o-3", name: "Open Page Two", system: sys },
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createDriftItem({
              id: 801,
              entitlement: { id: 21, code: "o-1", name: "Open Item One", system: sys },
            }),
            createDriftItem({
              id: 802,
              entitlement: { id: 22, code: "o-2", name: "Open Item Two", system: sys },
            }),
          ],
          nextCursor: "open-p2",
        });
      }),
      http.get("*/api/reconcile/runs", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        runCursors.push(cursor);
        if (cursor === "runs-p2") {
          return HttpResponse.json({
            items: [
              createReconcileRun({
                id: 703,
                system: createSystemSummaryRef({ code: "runs-p2", name: "Run System Page Two" }),
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createReconcileRun({
              id: 701,
              system: createSystemSummaryRef({ code: "runs-1", name: "Run System One" }),
            }),
            createReconcileRun({
              id: 702,
              system: createSystemSummaryRef({ code: "runs-2", name: "Run System Two" }),
            }),
          ],
          nextCursor: "runs-p2",
        });
      }),
    );

    // 1. Open drift tab
    renderRoute("/drift");
    await screen.findByText("Open Item One");
    // Exact open count comes from reconcile summary (3) rather than loaded page length (2).
    await waitFor(() => {
      expect(screen.getByText("2+ items")).toBeDefined();
    });
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Open Page Two");
    expect(openCursors).toContain("open-p2");

    // 2. Closed drift tab
    cleanup();
    renderRoute("/drift?tab=closed");
    await screen.findByText("Closed Item One");
    expect(screen.getByText("2+ items")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Closed Page Two");
    expect(screen.getByText("3 items")).toBeDefined();
    expect(closedCursors).toEqual([null, "closed-p2"]);

    // 3. Runs tab
    cleanup();
    renderRoute("/drift?tab=runs");
    await screen.findByText("Run System One");
    expect(screen.getByText("2+ items")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Run System Page Two");
    expect(screen.getByText("3 items")).toBeDefined();
    expect(runCursors).toEqual([null, "runs-p2"]);
  });

  it("loads the second page in resource-card HoldersTab and shows detail.holdersCount", async () => {
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/catalog/10", () =>
        HttpResponse.json(
          createCatalogDetail({
            id: 10,
            name: "Grafana Editor",
            holdersCount: 3,
            holdersVisible: true,
          }),
        ),
      ),
      http.get("*/api/entitlements/10/holders", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        if (cursor === "h-p2") {
          return HttpResponse.json({
            items: [
              createEntitlementHolder({
                grantId: 303,
                person: createPersonSummary({
                  id: 303,
                  login: "holder.p2",
                  fullName: "Holder Page Two",
                }),
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createEntitlementHolder({
              grantId: 301,
              person: createPersonSummary({ id: 301, login: "holder.1", fullName: "Holder One" }),
            }),
            createEntitlementHolder({
              grantId: 302,
              person: createPersonSummary({ id: 302, login: "holder.2", fullName: "Holder Two" }),
            }),
          ],
          nextCursor: "h-p2",
        });
      }),
    );

    renderRoute("/catalog/10");

    await screen.findByText("Holder One");
    expect(screen.queryByText("Holder Page Two")).toBeNull();
    // Panel header subtitle reflects total holdersCount (3), not page size (2).
    const panelHeading = screen.getByRole("heading", { name: "Holders" }).parentElement;
    expect(panelHeading?.textContent).toContain("3");

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("Holder Page Two");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "h-p2"]);
  });

  it("loads the second page in MyAccessView history tab", async () => {
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/grants/mine", ({ request }) => {
        const sp = new URL(request.url).searchParams;
        if (sp.get("history") !== "true") {
          return HttpResponse.json({ items: [], nextCursor: null });
        }
        const cursor = sp.get("cursor");
        requestedCursors.push(cursor);
        if (cursor === "ma-p2") {
          return HttpResponse.json({
            items: [
              createMyGrant({
                id: 503,
                status: "revoked",
                revokeReason: "expired",
                entitlement: {
                  id: 503,
                  code: "hist-3",
                  name: "History Item Page Two",
                  approvalClass: "standard",
                  term: { perpetual: true },
                },
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createMyGrant({
              id: 501,
              status: "revoked",
              revokeReason: "expired",
              entitlement: {
                id: 501,
                code: "hist-1",
                name: "History Item One",
                approvalClass: "standard",
                term: { perpetual: true },
              },
            }),
            createMyGrant({
              id: 502,
              status: "revoked",
              revokeReason: "manual",
              entitlement: {
                id: 502,
                code: "hist-2",
                name: "History Item Two",
                approvalClass: "standard",
                term: { perpetual: true },
              },
            }),
          ],
          nextCursor: "ma-p2",
        });
      }),
    );

    renderRoute("/?tab=history");

    await screen.findByText("History Item One");
    expect(screen.getByText("2 of 2+")).toBeDefined();
    expect(screen.queryByText("History Item Page Two")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("History Item Page Two");
    expect(screen.getByText("3 of 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "ma-p2"]);
  });

  it("loads the second page in ApprovalsView queue and decided tabs", async () => {
    const queueCursors: Array<string | null> = [];
    const decidedCursors: Array<string | null> = [];

    mockServer.use(
      ...mockAdminContext(),
      http.get("*/api/approvals", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        queueCursors.push(cursor);
        if (cursor === "ap-p2") {
          return HttpResponse.json({
            items: [
              createApprovalQueueItem({
                itemId: 603,
                requestId: 603,
                entitlement: {
                  id: 63,
                  code: "q-3",
                  name: "Queue Item Page Two",
                  system: createSystemSummaryRef(),
                  approvalClass: "standard",
                },
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createApprovalQueueItem({
              itemId: 601,
              requestId: 601,
              entitlement: {
                id: 61,
                code: "q-1",
                name: "Queue Item One",
                system: createSystemSummaryRef(),
                approvalClass: "standard",
              },
            }),
            createApprovalQueueItem({
              itemId: 602,
              requestId: 602,
              entitlement: {
                id: 62,
                code: "q-2",
                name: "Queue Item Two",
                system: createSystemSummaryRef(),
                approvalClass: "standard",
              },
            }),
          ],
          nextCursor: "ap-p2",
          noApprover: [],
        });
      }),
      http.get("*/api/approvals/decided", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        decidedCursors.push(cursor);
        if (cursor === "dec-p2") {
          return HttpResponse.json({
            items: [
              createDecidedApprovalItem({
                item: createApprovalQueueItem({
                  itemId: 703,
                  requestId: 703,
                  entitlement: {
                    id: 73,
                    code: "d-3",
                    name: "Decided Page Two",
                    system: createSystemSummaryRef(),
                    approvalClass: "standard",
                  },
                }),
              }),
            ],
            nextCursor: null,
          });
        }
        return HttpResponse.json({
          items: [
            createDecidedApprovalItem({
              item: createApprovalQueueItem({
                itemId: 701,
                requestId: 701,
                entitlement: {
                  id: 71,
                  code: "d-1",
                  name: "Decided Item One",
                  system: createSystemSummaryRef(),
                  approvalClass: "standard",
                },
              }),
            }),
            createDecidedApprovalItem({
              item: createApprovalQueueItem({
                itemId: 702,
                requestId: 702,
                entitlement: {
                  id: 72,
                  code: "d-2",
                  name: "Decided Item Two",
                  system: createSystemSummaryRef(),
                  approvalClass: "standard",
                },
              }),
            }),
          ],
          nextCursor: "dec-p2",
        });
      }),
    );

    // 1. Queue tab
    renderRoute("/approvals");
    await screen.findByText("Queue Item One");
    expect(screen.getByText("Items: 2+")).toBeDefined();
    expect(screen.queryByText("Queue Item Page Two")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("Queue Item Page Two");
    expect(screen.getByText("Items: 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(screen.queryByText("Show")).toBeNull();
    expect(queueCursors).toContain("ap-p2");

    // 2. Decided tab
    cleanup();
    renderRoute("/approvals?tab=decided");
    await screen.findByText("Decided Item One");
    expect(screen.getByText("Items: 2+")).toBeDefined();
    expect(screen.queryByText("Decided Page Two")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    await screen.findByText("Decided Page Two");
    expect(screen.getByText("Items: 3")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(decidedCursors).toEqual([null, "dec-p2"]);
  });
});
