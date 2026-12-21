import type { EntitlementHolder } from "@dopusk/contract";
import {
  createCatalogDetail,
  createEffectiveSettings,
  createEntitlementHolder,
  createMeResponse,
  createPersonSummary,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { type InfiniteData, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HoldersTab } from "../../src/features/resource-card/HoldersTab";
import {
  ResourceCardView,
  type ResourceCardViewProps,
} from "../../src/features/resource-card/ResourceCardView";
import { RevokeHolderDialog } from "../../src/features/resource-card/RevokeHolderDialog";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";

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

type HoldersPage = { items: EntitlementHolder[]; nextCursor: string | null };
type HoldersInfiniteData = InfiniteData<HoldersPage, string | undefined>;

const ENTITLEMENT_ID = 10;
const HOLDERS_INFINITE_KEY = ["catalog", "holders", ENTITLEMENT_ID, {}, "infinite"] as const;

function holder(grantId: number, fullName: string): EntitlementHolder {
  return createEntitlementHolder({
    grantId,
    person: createPersonSummary({ id: grantId, login: `holder.${grantId}`, fullName }),
  });
}

function mockCardContext() {
  return [
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/settings/effective", () => HttpResponse.json(createEffectiveSettings())),
  ];
}

function renderHolders(
  queryClient = createQueryClient({ retry: false }),
): ReturnType<typeof createQueryClient> {
  const detail = createCatalogDetail({
    id: ENTITLEMENT_ID,
    name: "Grafana Editor",
    holdersCount: 4,
    holdersVisible: true,
  });
  const rootRoute = createRootRoute({
    component: () => <HoldersTab detail={detail} canRevoke canRetryRevoke />,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
    context: { productName: "dopusk" },
  });
  render(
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
  return queryClient;
}

function renderResourceCard(
  queryClient = createQueryClient({ retry: false }),
): ReturnType<typeof createQueryClient> {
  function ResourceCardHarness() {
    const [tab, setTab] = useState<ResourceCardViewProps["tab"]>("holders");
    return <ResourceCardView entitlementId={ENTITLEMENT_ID} tab={tab} onTabChange={setTab} />;
  }
  const rootRoute = createRootRoute({
    component: ResourceCardHarness,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
    context: { productName: "dopusk" },
  });
  render(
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
  return queryClient;
}

function renderRoutedResourceCard(
  queryClient = createQueryClient({ retry: false }),
  initialEntry = "/catalog/10?tab=drift",
): {
  queryClient: ReturnType<typeof createQueryClient>;
  history: ReturnType<typeof createMemoryHistory>;
} {
  const rootRoute = createRootRoute();
  const catalogRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/catalog/$id",
    validateSearch: (search: Record<string, unknown>): { tab?: ResourceCardViewProps["tab"] } => {
      const tab = search.tab;
      return tab === "holders" ||
        tab === "requests" ||
        tab === "drift" ||
        tab === "history" ||
        tab === "edit"
        ? { tab }
        : {};
    },
    component: RoutedResourceCard,
  });

  function RoutedResourceCard() {
    const { id } = catalogRoute.useParams();
    const search = catalogRoute.useSearch();
    const navigate = useNavigate({ from: catalogRoute.fullPath });
    return (
      <ResourceCardView
        entitlementId={Number(id)}
        tab={search.tab ?? "holders"}
        onTabChange={(nextTab) => {
          void navigate({ search: (prev) => ({ ...prev, tab: nextTab }) });
        }}
      />
    );
  }

  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const router = createRouter({
    routeTree: rootRoute.addChildren([catalogRoute]),
    history,
    context: { productName: "dopusk" },
  });
  render(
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
  return { queryClient, history };
}

function mockResourceCardEndpoints(holdersCount = 3) {
  return [
    ...mockCardContext(),
    http.get("*/api/catalog/10", () =>
      HttpResponse.json(
        createCatalogDetail({
          id: ENTITLEMENT_ID,
          name: "Grafana Editor",
          holdersCount,
          holdersVisible: true,
        }),
      ),
    ),
    http.get("*/api/requests", () => HttpResponse.json({ items: [], nextCursor: null })),
    http.get("*/api/drift", () => HttpResponse.json({ items: [], nextCursor: null })),
    http.get("*/api/audit", () => HttpResponse.json({ items: [], nextCursor: null })),
  ];
}

function rowFor(fullName: string): HTMLElement {
  const cell = screen.getByText(fullName);
  const row = cell.closest("tr");
  if (!(row instanceof HTMLElement)) throw new Error(`Missing row for ${fullName}`);
  return row;
}

async function openRevokeDialog(fullName: string): Promise<HTMLElement> {
  fireEvent.click(within(rowFor(fullName)).getByRole("button", { name: "Revoke" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Comment" }), {
    target: { value: "No longer needed" },
  });
  return dialog;
}

describe("@dopusk/web holder revocation cache updates (#646)", () => {
  it("marks the revoked holder as revoking in a multi-page infinite cache and finishes the dialog flow", async () => {
    const revoked: Array<{ id: string; body: unknown }> = [];
    const pageOne: HoldersPage = {
      items: [holder(301, "Holder One"), holder(302, "Holder Two")],
      nextCursor: "holders-p2",
    };
    let pageTwo: HoldersPage = {
      items: [holder(303, "Holder Page Two"), holder(304, "Holder Third")],
      nextCursor: null,
    };
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return HttpResponse.json(cursor === "holders-p2" ? pageTwo : pageOne);
      }),
      http.post("*/api/grants/:id/revoke", async ({ params, request }) => {
        const body: unknown = await request.json();
        revoked.push({ id: String(params.id), body });
        pageTwo = {
          ...pageTwo,
          items: pageTwo.items.map((item) =>
            item.grantId === Number(params.id) ? { ...item, status: "revoking" } : item,
          ),
        };
        return HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    const queryClient = renderHolders();
    await screen.findByText("Holder Two");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Holder Page Two");

    const before = queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY);
    expect(before?.pages).toHaveLength(2);

    const invalidatedKeys: Array<readonly unknown[] | undefined> = [];
    let cacheAtInvalidation: HoldersInfiniteData | undefined;
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    const invalidateSpy = vi
      .spyOn(queryClient, "invalidateQueries")
      .mockImplementation((filters, options) => {
        invalidatedKeys.push(filters?.queryKey);
        if (
          cacheAtInvalidation === undefined &&
          filters?.queryKey?.[0] === "catalog" &&
          filters.queryKey[1] === "holders"
        ) {
          cacheAtInvalidation = queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY);
        }
        return originalInvalidate(filters, options);
      });

    const dialog = await openRevokeDialog("Holder Page Two");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() =>
      expect(revoked).toEqual([{ id: "303", body: { comment: "No longer needed" } }]),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder Page Two");
    expect(screen.queryByRole("alert")).toBeNull();

    expect(cacheAtInvalidation?.pages[0]).toEqual(before?.pages[0]);
    expect(cacheAtInvalidation?.pages[1]?.items.map((item) => [item.grantId, item.status])).toEqual(
      [
        [303, "revoking"],
        [304, "active"],
      ],
    );
    expect(cacheAtInvalidation?.pages[1]?.items[1]).toEqual(before?.pages[1]?.items[1]);
    expect(cacheAtInvalidation?.pages[1]?.nextCursor).toBeNull();
    expect(cacheAtInvalidation?.pageParams).toEqual(before?.pageParams);
    expect(invalidatedKeys).toEqual([
      ["catalog", "holders", ENTITLEMENT_ID],
      ["catalog", "detail", ENTITLEMENT_ID],
      ["grants"],
      ["admin", "audit", { objectType: "entitlement", objectId: ENTITLEMENT_ID }],
    ]);
    expect(invalidateSpy).toHaveBeenCalledTimes(4);
    expect(within(rowFor("Holder Page Two")).getByText("Revoking")).toBeDefined();
  });

  it("updates flat holder cache entries and tolerates empty or malformed cache entries", async () => {
    const flatKey = ["catalog", "holders", ENTITLEMENT_ID] as const;
    const malformedKey = ["catalog", "holders", ENTITLEMENT_ID, "malformed"] as const;
    const emptyKey = ["catalog", "holders", ENTITLEMENT_ID, "empty"] as const;
    const flatPage: HoldersPage = {
      items: [holder(303, "Holder Flat Target"), holder(305, "Holder Flat Other")],
      nextCursor: "flat-p2",
    };
    const malformed = { total: 2 };
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(flatKey, flatPage);
    queryClient.setQueryData(malformedKey, malformed);
    queryClient.getQueryCache().build(queryClient, { queryKey: emptyKey });

    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", () =>
        HttpResponse.json({ items: [holder(303, "Holder Live Target")], nextCursor: null }),
      ),
      http.post("*/api/grants/:id/revoke", ({ params }) =>
        HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        }),
      ),
    );

    renderHolders(queryClient);
    await screen.findByText("Holder Live Target");
    const dialog = await openRevokeDialog("Holder Live Target");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder Live Target");
    expect(screen.queryByRole("alert")).toBeNull();

    const flatAfter = queryClient.getQueryData<HoldersPage>(flatKey);
    expect(flatAfter?.nextCursor).toBe("flat-p2");
    expect(flatAfter?.items.map((item) => [item.grantId, item.status])).toEqual([
      [303, "revoking"],
      [305, "active"],
    ]);
    expect(queryClient.getQueryData(malformedKey)).toBe(malformed);
    expect(queryClient.getQueryData(emptyKey)).toBeUndefined();
  });

  it.each([
    {
      status: 409,
      body: { code: "conflict", message: "Grant is no longer active" },
      expected: "Another admin changed this record. Reload and repeat the edit.",
    },
    {
      status: 500,
      body: { code: "internal", message: "Internal error" },
      expected: "cause not identified",
    },
  ])(
    "keeps the dialog open and leaves the cache unchanged when revoke fails with HTTP $status",
    async ({ status, body, expected }) => {
      mockServer.use(
        ...mockCardContext(),
        http.get("*/api/entitlements/10/holders", () =>
          HttpResponse.json({ items: [holder(303, "Holder One")], nextCursor: null }),
        ),
        http.post("*/api/grants/:id/revoke", () => HttpResponse.json(body, { status })),
      );

      const queryClient = renderHolders();
      await screen.findByText("Holder One");
      const before = queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY);
      const dialog = await openRevokeDialog("Holder One");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

      expect((await within(dialog).findByRole("alert")).textContent).toBe(expected);
      expect(screen.getByRole("alertdialog")).toBe(dialog);
      expect(queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY)).toEqual(before);
      expect(screen.queryByText(/Access revoking/)).toBeNull();
    },
  );

  it("closes the dialog and shows success when cache writing throws after a successful revoke", async () => {
    let holderStatus: EntitlementHolder["status"] = "active";
    let reads = 0;
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", () => {
        reads += 1;
        return HttpResponse.json({
          items: [{ ...holder(303, "Holder One"), status: holderStatus }],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        holderStatus = "revoking";
        return HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    const queryClient = renderHolders();
    await screen.findByText("Holder One");
    const dialog = await openRevokeDialog("Holder One");
    vi.spyOn(queryClient, "setQueriesData").mockImplementation(() => {
      throw new Error("cache write failed");
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder One");
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(reads).toBe(2));
    expect(invalidateSpy).toHaveBeenCalledTimes(4);
    await waitFor(() =>
      expect(within(rowFor("Holder One")).queryByRole("button", { name: "Revoke" })).toBeNull(),
    );
    expect(within(rowFor("Holder One")).getByText("Revoking")).toBeDefined();
  });

  it("skips malformed holder entries while updating valid siblings in flat and infinite caches", async () => {
    const flatKey = ["catalog", "holders", ENTITLEMENT_ID, "dirty-flat"] as const;
    const infiniteKey = ["catalog", "holders", ENTITLEMENT_ID, "dirty-infinite"] as const;
    const target = holder(303, "Holder Dirty Target");
    const sibling = holder(305, "Holder Dirty Sibling");
    const malformedPage = { total: 1 };
    const flatDirty = {
      items: [null, undefined, target, sibling],
      nextCursor: "flat-p2",
    };
    const infiniteDirty = {
      pages: [
        { items: [null, undefined, target, sibling], nextCursor: "pages-p2" },
        null,
        undefined,
        malformedPage,
      ],
      pageParams: [undefined],
    };
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(flatKey, flatDirty);
    queryClient.setQueryData(infiniteKey, infiniteDirty);

    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", () =>
        HttpResponse.json({ items: [holder(303, "Holder Live Target")], nextCursor: null }),
      ),
      http.post("*/api/grants/:id/revoke", ({ params }) =>
        HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        }),
      ),
    );

    renderHolders(queryClient);
    await screen.findByText("Holder Live Target");
    const dialog = await openRevokeDialog("Holder Live Target");
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder Live Target");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledTimes(4);

    const flatAfter = queryClient.getQueryData<{
      items: unknown[];
      nextCursor: string | null;
    }>(flatKey);
    expect(flatAfter?.nextCursor).toBe("flat-p2");
    expect(flatAfter?.items).toHaveLength(4);
    expect(flatAfter?.items[0]).toBeNull();
    expect(flatAfter?.items[1]).toBeUndefined();
    expect(flatAfter?.items[2]).toMatchObject({ grantId: 303, status: "revoking" });
    expect(flatAfter?.items[3]).toBe(sibling);

    const infiniteAfter = queryClient.getQueryData<{
      pages: unknown[];
      pageParams: unknown[];
    }>(infiniteKey);
    expect(infiniteAfter?.pageParams).toEqual([undefined]);
    expect(infiniteAfter?.pages).toHaveLength(4);
    expect(infiniteAfter?.pages[1]).toBeNull();
    expect(infiniteAfter?.pages[2]).toBeUndefined();
    expect(infiniteAfter?.pages[3]).toBe(malformedPage);
    const dirtyPage = infiniteAfter?.pages[0];
    if (
      typeof dirtyPage !== "object" ||
      dirtyPage === null ||
      !("items" in dirtyPage) ||
      !Array.isArray(dirtyPage.items)
    ) {
      throw new Error("Missing dirty holders page");
    }
    expect(dirtyPage.items).toHaveLength(4);
    expect(dirtyPage.items[0]).toBeNull();
    expect(dirtyPage.items[1]).toBeUndefined();
    expect(dirtyPage.items[2]).toMatchObject({ grantId: 303, status: "revoking" });
    expect(dirtyPage.items[3]).toBe(sibling);
  });

  it("keeps the holder active and announces a request when the server creates a peer-approval request", async () => {
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", () =>
        HttpResponse.json({
          items: [{ ...holder(303, "Holder Peer Target"), status: "active" }],
          nextCursor: null,
        }),
      ),
      http.post("*/api/grants/:id/revoke", ({ params }) =>
        HttpResponse.json({
          id: Number(params.id),
          status: "active",
          revokeReason: "manual",
          requestId: 711,
        }),
      ),
    );

    const queryClient = createQueryClient({ retry: false });
    renderHolders(queryClient);
    await screen.findByText("Holder Peer Target");

    const invalidatedKeys: Array<readonly unknown[] | undefined> = [];
    let cacheAtInvalidation: HoldersInfiniteData | undefined;
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    vi.spyOn(queryClient, "invalidateQueries").mockImplementation((filters, options) => {
      invalidatedKeys.push(filters?.queryKey);
      if (
        cacheAtInvalidation === undefined &&
        filters?.queryKey?.[0] === "catalog" &&
        filters.queryKey[1] === "holders"
      ) {
        cacheAtInvalidation = queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY);
      }
      return originalInvalidate(filters, options);
    });

    const dialog = await openRevokeDialog("Holder Peer Target");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Revocation request #711 sent · Holder Peer Target");
    expect(screen.queryByText("Access revoking · Holder Peer Target")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(cacheAtInvalidation?.pages[0]?.items[0]?.status).toBe("active");
    expect(invalidatedKeys).toEqual([
      ["catalog", "holders", ENTITLEMENT_ID],
      ["catalog", "detail", ENTITLEMENT_ID],
      ["grants"],
      ["admin", "audit", { objectType: "entitlement", objectId: ENTITLEMENT_ID }],
      ["requests"],
    ]);
    expect(
      within(rowFor("Holder Peer Target")).getByRole("button", { name: "Revoke" }),
    ).toBeDefined();
  });

  it("closes immediately after 200 and sends only one revoke request while the refetch is pending", async () => {
    let posts = 0;
    let reads = 0;
    let holderStatus: EntitlementHolder["status"] = "active";
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", async () => {
        reads += 1;
        if (reads > 1) await refetchPending;
        return HttpResponse.json({
          items: [{ ...holder(303, "Holder Slow Refetch"), status: holderStatus }],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        posts += 1;
        if (posts > 1) {
          return HttpResponse.json(
            { code: "conflict", message: "The access is no longer active" },
            { status: 409 },
          );
        }
        holderStatus = "revoking";
        return HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    renderHolders();
    await screen.findByText("Holder Slow Refetch");
    const dialog = await openRevokeDialog("Holder Slow Refetch");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await screen.findByText("Access revoking · Holder Slow Refetch");
      expect(posts).toBe(1);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      releaseRefetch?.();
    }
    await waitFor(() =>
      expect(
        within(rowFor("Holder Slow Refetch")).queryByRole("button", { name: "Revoke" }),
      ).toBeNull(),
    );
  });

  it("closes the dialog and shows success when invalidation fails after a successful revoke", async () => {
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", () =>
        HttpResponse.json({ items: [holder(303, "Holder One")], nextCursor: null }),
      ),
      http.post("*/api/grants/:id/revoke", ({ params }) =>
        HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        }),
      ),
    );

    const queryClient = renderHolders();
    await screen.findByText("Holder One");
    const dialog = await openRevokeDialog("Holder One");
    const invalidateSpy = vi
      .spyOn(queryClient, "invalidateQueries")
      .mockRejectedValue(new Error("invalidation failed"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder One");
    expect(invalidateSpy).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disables row revoke during pending refetch after peer-approval 200 and re-enables once refetch settles", async () => {
    let posts = 0;
    let reads = 0;
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", async () => {
        reads += 1;
        if (reads > 1) await refetchPending;
        return HttpResponse.json({
          items: [{ ...holder(303, "Holder Peer Pending"), status: "active" }],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        posts += 1;
        if (posts > 1) {
          return HttpResponse.json(
            { code: "conflict", message: "This access is already requested for the recipient" },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: Number(params.id),
          status: "active",
          revokeReason: "manual",
          requestId: 711,
        });
      }),
    );

    const queryClient = renderHolders();
    await screen.findByText("Holder Peer Pending");
    const dialog = await openRevokeDialog("Holder Peer Pending");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await screen.findByText("Revocation request #711 sent · Holder Peer Pending");
      expect(screen.queryByText("Access revoking · Holder Peer Pending")).toBeNull();
      expect(
        queryClient.getQueryData<HoldersInfiniteData>(HOLDERS_INFINITE_KEY)?.pages[0]?.items[0]
          ?.status,
      ).toBe("active");

      const revokeButton = within(rowFor("Holder Peer Pending")).getByRole<HTMLButtonElement>(
        "button",
        { name: "Revoke" },
      );
      expect(revokeButton.disabled).toBe(true);
      fireEvent.click(revokeButton);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(posts).toBe(1);
    } finally {
      releaseRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Peer Pending")).getByRole<HTMLButtonElement>("button", {
          name: "Revoke",
        }).disabled,
      ).toBe(false),
    );
    expect(posts).toBe(1);
  });

  it("disables row revoke while refetch is pending after a synchronous setQueriesData throw", async () => {
    let posts = 0;
    let reads = 0;
    let holderStatus: EntitlementHolder["status"] = "active";
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", async () => {
        reads += 1;
        if (reads > 1) await refetchPending;
        return HttpResponse.json({
          items: [{ ...holder(303, "Holder Cache Throw"), status: holderStatus }],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        posts += 1;
        if (posts > 1) {
          return HttpResponse.json(
            { code: "conflict", message: "The access is no longer active" },
            { status: 409 },
          );
        }
        holderStatus = "revoking";
        return HttpResponse.json({
          id: Number(params.id),
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    const queryClient = renderHolders();
    await screen.findByText("Holder Cache Throw");
    const dialog = await openRevokeDialog("Holder Cache Throw");
    vi.spyOn(queryClient, "setQueriesData").mockImplementation(() => {
      throw new Error("cache write failed");
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await screen.findByText("Access revoking · Holder Cache Throw");
      expect(screen.queryByRole("alert")).toBeNull();

      const revokeButton = within(rowFor("Holder Cache Throw")).getByRole<HTMLButtonElement>(
        "button",
        { name: "Revoke" },
      );
      expect(revokeButton.disabled).toBe(true);
      fireEvent.click(revokeButton);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(posts).toBe(1);
    } finally {
      releaseRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Cache Throw")).queryByRole("button", { name: "Revoke" }),
      ).toBeNull(),
    );
    expect(within(rowFor("Holder Cache Throw")).getByText("Revoking")).toBeDefined();
    expect(posts).toBe(1);
  });

  it("keeps other active holder rows revocable while one grant is awaiting refetch", async () => {
    const postedGrantIds: number[] = [];
    let reads = 0;
    let releaseFirstRefetch: (() => void) | undefined;
    const firstRefetchPending = new Promise<void>((resolve) => {
      releaseFirstRefetch = resolve;
    });
    const statuses = new Map<number, EntitlementHolder["status"]>([
      [303, "active"],
      [304, "active"],
    ]);

    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", async () => {
        reads += 1;
        if (reads === 2) await firstRefetchPending;
        return HttpResponse.json({
          items: [
            { ...holder(303, "Holder Alpha"), status: statuses.get(303) ?? "active" },
            { ...holder(304, "Holder Beta"), status: statuses.get(304) ?? "active" },
          ],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        const id = Number(params.id);
        postedGrantIds.push(id);
        if (id === 303) {
          return HttpResponse.json({
            id,
            status: "active",
            revokeReason: "manual",
            requestId: 711,
          });
        }
        statuses.set(id, "revoking");
        return HttpResponse.json({
          id,
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    renderHolders();
    await screen.findByText("Holder Alpha");
    const firstDialog = await openRevokeDialog("Holder Alpha");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await screen.findByText("Revocation request #711 sent · Holder Alpha");

      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(true);
      expect(
        within(rowFor("Holder Beta")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false);

      const secondDialog = await openRevokeDialog("Holder Beta");
      fireEvent.click(within(secondDialog).getByRole("button", { name: "Revoke access" }));

      await waitFor(() => expect(postedGrantIds).toEqual([303, 304]));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await screen.findByText("Access revoking · Holder Beta");
    } finally {
      releaseFirstRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false),
    );
    expect(within(rowFor("Holder Beta")).queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("clears the per-grant pending guard when the refetch fails", async () => {
    let reads = 0;
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    mockServer.use(
      ...mockCardContext(),
      http.get("*/api/entitlements/10/holders", async () => {
        reads += 1;
        if (reads > 1) {
          await refetchPending;
          return HttpResponse.json(
            { code: "internal", message: "Refetch failed" },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          items: [{ ...holder(303, "Holder Failed Refetch"), status: "active" }],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) =>
        HttpResponse.json({
          id: Number(params.id),
          status: "active",
          revokeReason: "manual",
          requestId: 712,
        }),
      ),
    );

    renderHolders();
    await screen.findByText("Holder Failed Refetch");
    const dialog = await openRevokeDialog("Holder Failed Refetch");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(
        within(rowFor("Holder Failed Refetch")).getByRole<HTMLButtonElement>("button", {
          name: "Revoke",
        }).disabled,
      ).toBe(true);
    } finally {
      releaseRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Failed Refetch")).getByRole<HTMLButtonElement>("button", {
          name: "Revoke",
        }).disabled,
      ).toBe(false),
    );
  });

  it("blocks duplicate POST in a standalone RevokeHolderDialog reopened for the same grant until refetch settles", async () => {
    let posts = 0;
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    const target = holder(303, "Holder Standalone");

    mockServer.use(
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        posts += 1;
        return HttpResponse.json({
          id: Number(params.id),
          status: "active",
          revokeReason: "manual",
          requestId: 713,
        });
      }),
    );

    const queryClient = createQueryClient({ retry: false });
    vi.spyOn(queryClient, "invalidateQueries").mockImplementation(() => refetchPending);

    function StandaloneHarness() {
      const [current, setCurrent] = useState<EntitlementHolder | null>(target);
      return (
        <>
          <button type="button" onClick={() => setCurrent(target)}>
            Reopen dialog
          </button>
          <RevokeHolderDialog
            entitlementId={ENTITLEMENT_ID}
            resourceName="Grafana Editor"
            systemName="Grafana"
            holder={current}
            onOpenChange={(open) => {
              if (!open) setCurrent(null);
            }}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <StandaloneHarness />
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    try {
      const firstDialog = await screen.findByRole("alertdialog");
      fireEvent.change(within(firstDialog).getByRole("textbox", { name: "Comment" }), {
        target: { value: "First submit" },
      });
      fireEvent.click(within(firstDialog).getByRole("button", { name: "Revoke access" }));

      await waitFor(() => expect(posts).toBe(1));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

      fireEvent.click(screen.getByRole("button", { name: "Reopen dialog" }));
      const reopenedDialog = await screen.findByRole("alertdialog");
      fireEvent.change(within(reopenedDialog).getByRole("textbox", { name: "Comment" }), {
        target: { value: "Duplicate submit while refetch pending" },
      });
      fireEvent.click(within(reopenedDialog).getByRole("button", { name: "Revoke access" }));

      await act(async () => {
        await Promise.resolve();
      });
      expect(queryClient.isMutating()).toBe(0);
      expect(posts).toBe(1);
      expect(screen.getByRole("alertdialog")).toBe(reopenedDialog);
    } finally {
      releaseRefetch?.();
    }

    await act(async () => {
      await refetchPending;
    });
    const reopenedDialog = screen.getByRole("alertdialog");
    fireEvent.click(within(reopenedDialog).getByRole("button", { name: "Revoke access" }));
    await waitFor(() => expect(posts).toBe(2));
  });

  it.each([
    { mode: "request" as const, label: "peer-approval requestId 200" },
    { mode: "cache-throw" as const, label: "revoking 200 after synchronous setQueriesData throw" },
  ])(
    "keeps row revoke disabled across Holders -> Drift -> Holders until full refetch settles ($label)",
    async ({ mode }) => {
      const postedGrantIds: number[] = [];
      let pageOneReads = 0;
      let holder303Status: EntitlementHolder["status"] = "active";
      let releaseRefetch: (() => void) | undefined;
      const refetchPending = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      mockServer.use(
        ...mockResourceCardEndpoints(3),
        http.get("*/api/entitlements/10/holders", async ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          if (cursor === "holders-p2") {
            return HttpResponse.json({
              items: [holder(305, "Holder Page Two")],
              nextCursor: null,
            });
          }
          pageOneReads += 1;
          if (pageOneReads > 1) await refetchPending;
          return HttpResponse.json({
            items: [
              { ...holder(303, "Holder Alpha"), status: holder303Status },
              holder(304, "Holder Beta"),
            ],
            nextCursor: "holders-p2",
          });
        }),
        http.post("*/api/grants/:id/revoke", ({ params }) => {
          const id = Number(params.id);
          postedGrantIds.push(id);
          if (postedGrantIds.filter((grantId) => grantId === 303).length > 1) {
            return HttpResponse.json(
              { code: "conflict", message: "Duplicate revoke" },
              { status: 409 },
            );
          }
          if (mode === "request") {
            return HttpResponse.json({
              id,
              status: "active",
              revokeReason: "manual",
              requestId: 711,
            });
          }
          holder303Status = "revoking";
          return HttpResponse.json({
            id,
            status: "revoking",
            revokeReason: "manual",
          });
        }),
      );

      const queryClient = renderResourceCard();
      await screen.findByText("Holder Alpha");

      if (mode === "cache-throw") {
        const originalSetQueriesData = queryClient.setQueriesData.bind(queryClient);
        vi.spyOn(queryClient, "setQueriesData").mockImplementation((filters, updater, options) => {
          if (filters.queryKey?.[0] === "catalog" && filters.queryKey[1] === "holders") {
            throw new Error("cache write failed");
          }
          return originalSetQueriesData(filters, updater, options);
        });
      }

      const dialog = await openRevokeDialog("Holder Alpha");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

      try {
        await waitFor(() => expect(pageOneReads).toBe(2));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(
          within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(true);

        fireEvent.click(screen.getByRole("tab", { name: /^Drift/ }));
        await waitFor(() => expect(screen.queryByText("Holder Alpha")).toBeNull());

        fireEvent.click(screen.getByRole("tab", { name: /^Holders/ }));
        await screen.findByText("Holder Alpha");
        await waitFor(() => expect(pageOneReads).toBeGreaterThanOrEqual(3));

        const revokeButtonAfterReturn = within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>(
          "button",
          { name: "Revoke" },
        );
        expect(revokeButtonAfterReturn.disabled).toBe(true);
        fireEvent.click(revokeButtonAfterReturn);
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(postedGrantIds).toEqual([303]);

        expect(
          within(rowFor("Holder Beta")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(false);
      } finally {
        releaseRefetch?.();
      }

      if (mode === "cache-throw") {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).queryByRole("button", { name: "Revoke" }),
          ).toBeNull(),
        );
        expect(within(rowFor("Holder Alpha")).getByText("Revoking")).toBeDefined();
      } else {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", {
              name: "Revoke",
            }).disabled,
          ).toBe(false),
        );
      }
      expect(postedGrantIds).toEqual([303]);
    },
  );

  it.each([
    { mode: "request" as const, label: "peer-approval requestId 200" },
    { mode: "cache-throw" as const, label: "revoking 200 after synchronous setQueriesData throw" },
  ])(
    "keeps row revoke disabled and re-runs full page-1 refetch when Show more loads page 2 during pending refetch ($label)",
    async ({ mode }) => {
      const postedGrantIds: number[] = [];
      let pageOneReads = 0;
      let pageTwoReads = 0;
      let holder303Status: EntitlementHolder["status"] = "active";
      let releaseRefetch: (() => void) | undefined;
      const refetchPending = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      mockServer.use(
        ...mockResourceCardEndpoints(3),
        http.get("*/api/entitlements/10/holders", async ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          if (cursor === "holders-p2") {
            pageTwoReads += 1;
            return HttpResponse.json({
              items: [holder(305, "Holder Page Two")],
              nextCursor: null,
            });
          }
          pageOneReads += 1;
          if (pageOneReads > 1) await refetchPending;
          return HttpResponse.json({
            items: [
              { ...holder(303, "Holder Alpha"), status: holder303Status },
              holder(304, "Holder Beta"),
            ],
            nextCursor: "holders-p2",
          });
        }),
        http.post("*/api/grants/:id/revoke", ({ params }) => {
          const id = Number(params.id);
          postedGrantIds.push(id);
          if (postedGrantIds.filter((grantId) => grantId === 303).length > 1) {
            return HttpResponse.json(
              { code: "conflict", message: "Duplicate revoke" },
              { status: 409 },
            );
          }
          if (mode === "request") {
            return HttpResponse.json({
              id,
              status: "active",
              revokeReason: "manual",
              requestId: 711,
            });
          }
          holder303Status = "revoking";
          return HttpResponse.json({
            id,
            status: "revoking",
            revokeReason: "manual",
          });
        }),
      );

      const queryClient = renderResourceCard();
      await screen.findByText("Holder Alpha");

      if (mode === "cache-throw") {
        const originalSetQueriesData = queryClient.setQueriesData.bind(queryClient);
        vi.spyOn(queryClient, "setQueriesData").mockImplementation((filters, updater, options) => {
          if (filters.queryKey?.[0] === "catalog" && filters.queryKey[1] === "holders") {
            throw new Error("cache write failed");
          }
          return originalSetQueriesData(filters, updater, options);
        });
      }

      const dialog = await openRevokeDialog("Holder Alpha");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

      try {
        await waitFor(() => expect(pageOneReads).toBe(2));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

        fireEvent.click(screen.getByRole("button", { name: "Show more" }));
        await screen.findByText("Holder Page Two");
        expect(pageTwoReads).toBeGreaterThanOrEqual(1);

        await act(async () => {
          await Promise.resolve();
        });

        const revokeButtonAfterShowMore = within(
          rowFor("Holder Alpha"),
        ).getByRole<HTMLButtonElement>("button", { name: "Revoke" });
        expect(revokeButtonAfterShowMore.disabled).toBe(true);
        fireEvent.click(revokeButtonAfterShowMore);
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(postedGrantIds).toEqual([303]);

        await waitFor(() => expect(pageOneReads).toBeGreaterThanOrEqual(3));
        expect(
          within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(true);
      } finally {
        releaseRefetch?.();
      }

      if (mode === "cache-throw") {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).queryByRole("button", { name: "Revoke" }),
          ).toBeNull(),
        );
        expect(within(rowFor("Holder Alpha")).getByText("Revoking")).toBeDefined();
        expect(screen.getByText("Holder Page Two")).toBeDefined();
      } else {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", {
              name: "Revoke",
            }).disabled,
          ).toBe(false),
        );
      }
      expect(postedGrantIds).toEqual([303]);
    },
  );

  it.each([
    { action: "tab-switch" as const, label: "Holders -> Drift -> Holders" },
    { action: "show-more" as const, label: "Show more" },
  ])(
    "clears pending guard when the subsequent full refetch fails with HTTP 500 after $label",
    async ({ action }) => {
      let pageOneReads = 0;
      let releaseRefetch: (() => void) | undefined;
      const refetchPending = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      mockServer.use(
        ...mockResourceCardEndpoints(3),
        http.get("*/api/entitlements/10/holders", async ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          if (cursor === "holders-p2") {
            return HttpResponse.json({
              items: [holder(305, "Holder Page Two")],
              nextCursor: null,
            });
          }
          pageOneReads += 1;
          if (pageOneReads > 1) {
            await refetchPending;
            return HttpResponse.json(
              { code: "internal", message: "Refetch failed" },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            items: [holder(303, "Holder Alpha"), holder(304, "Holder Beta")],
            nextCursor: "holders-p2",
          });
        }),
        http.post("*/api/grants/:id/revoke", ({ params }) =>
          HttpResponse.json({
            id: Number(params.id),
            status: "active",
            revokeReason: "manual",
            requestId: 714,
          }),
        ),
      );

      renderResourceCard();
      await screen.findByText("Holder Alpha");
      const dialog = await openRevokeDialog("Holder Alpha");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

      try {
        await waitFor(() => expect(pageOneReads).toBe(2));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

        if (action === "tab-switch") {
          fireEvent.click(screen.getByRole("tab", { name: /^Drift/ }));
          await waitFor(() => expect(screen.queryByText("Holder Alpha")).toBeNull());
          fireEvent.click(screen.getByRole("tab", { name: /^Holders/ }));
          await screen.findByText("Holder Alpha");
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Show more" }));
          await screen.findByText("Holder Page Two");
          await act(async () => {
            await Promise.resolve();
          });
        }

        expect(
          within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(true);
        await waitFor(() => expect(pageOneReads).toBeGreaterThanOrEqual(3));
      } finally {
        releaseRefetch?.();
      }

      await waitFor(() =>
        expect(
          within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(false),
      );
    },
  );

  it("allows revoking a neighbor grant after Holders -> Drift -> Holders while keeping the first grant locked until refetch settles", async () => {
    const postedGrantIds: number[] = [];
    let pageOneReads = 0;
    const statuses = new Map<number, EntitlementHolder["status"]>([
      [303, "active"],
      [304, "active"],
    ]);
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });

    mockServer.use(
      ...mockResourceCardEndpoints(2),
      http.get("*/api/entitlements/10/holders", async () => {
        pageOneReads += 1;
        if (pageOneReads > 1) await refetchPending;
        return HttpResponse.json({
          items: [
            { ...holder(303, "Holder Alpha"), status: statuses.get(303) ?? "active" },
            { ...holder(304, "Holder Beta"), status: statuses.get(304) ?? "active" },
          ],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", ({ params }) => {
        const id = Number(params.id);
        postedGrantIds.push(id);
        if (id === 303) {
          return HttpResponse.json({
            id,
            status: "active",
            revokeReason: "manual",
            requestId: 715,
          });
        }
        statuses.set(id, "revoking");
        return HttpResponse.json({
          id,
          status: "revoking",
          revokeReason: "manual",
        });
      }),
    );

    renderResourceCard();
    await screen.findByText("Holder Alpha");
    const firstDialog = await openRevokeDialog("Holder Alpha");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Revoke access" }));

    try {
      await waitFor(() => expect(pageOneReads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

      fireEvent.click(screen.getByRole("tab", { name: /^Drift/ }));
      await waitFor(() => expect(screen.queryByText("Holder Alpha")).toBeNull());
      fireEvent.click(screen.getByRole("tab", { name: /^Holders/ }));
      await screen.findByText("Holder Alpha");

      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(true);
      expect(
        within(rowFor("Holder Beta")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false);

      const secondDialog = await openRevokeDialog("Holder Beta");
      fireEvent.click(within(secondDialog).getByRole("button", { name: "Revoke access" }));
      await waitFor(() => expect(postedGrantIds).toEqual([303, 304]));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(true);
    } finally {
      releaseRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false),
    );
    expect(within(rowFor("Holder Beta")).queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(postedGrantIds).toEqual([303, 304]);
  });

  it.each([
    { mode: "request" as const, label: "peer-approval requestId 200" },
    { mode: "cache-throw" as const, label: "revoking 200 after synchronous setQueriesData throw" },
  ])(
    "keeps pending revoke guard when 200 arrives while Holders is inactive and the tab returns via Forward ($label)",
    async ({ mode }) => {
      const postedGrantIds: number[] = [];
      let pageOneReads = 0;
      let holder303Status: EntitlementHolder["status"] = "active";
      let releasePost: (() => void) | undefined;
      const postPending = new Promise<void>((resolve) => {
        releasePost = resolve;
      });
      let postArrived: (() => void) | undefined;
      const postStarted = new Promise<void>((resolve) => {
        postArrived = resolve;
      });
      let releaseRefetch: (() => void) | undefined;
      const refetchPending = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      mockServer.use(
        ...mockResourceCardEndpoints(2),
        http.get("*/api/entitlements/10/holders", async () => {
          pageOneReads += 1;
          if (pageOneReads > 1) await refetchPending;
          return HttpResponse.json({
            items: [
              { ...holder(303, "Holder Alpha"), status: holder303Status },
              holder(304, "Holder Beta"),
            ],
            nextCursor: null,
          });
        }),
        http.post("*/api/grants/:id/revoke", async ({ params }) => {
          const id = Number(params.id);
          postedGrantIds.push(id);
          if (id !== 303) {
            return HttpResponse.json({
              id,
              status: "revoking",
              revokeReason: "manual",
            });
          }
          if (postedGrantIds.filter((grantId) => grantId === 303).length > 1) {
            return HttpResponse.json(
              { code: "conflict", message: "Duplicate revoke" },
              { status: 409 },
            );
          }
          postArrived?.();
          await postPending;
          if (mode === "request") {
            return HttpResponse.json({
              id,
              status: "active",
              revokeReason: "manual",
              requestId: 711,
            });
          }
          holder303Status = "revoking";
          return HttpResponse.json({
            id,
            status: "revoking",
            revokeReason: "manual",
          });
        }),
      );

      const queryClient = createQueryClient({ retry: false });
      const { history } = renderRoutedResourceCard(queryClient);
      await screen.findByRole("tab", { name: /^Holders/ });
      fireEvent.click(screen.getByRole("tab", { name: /^Holders/ }));
      await screen.findByText("Holder Alpha");
      expect(pageOneReads).toBe(1);

      if (mode === "cache-throw") {
        const originalSetQueriesData = queryClient.setQueriesData.bind(queryClient);
        vi.spyOn(queryClient, "setQueriesData").mockImplementation((filters, updater, options) => {
          if (filters.queryKey?.[0] === "catalog" && filters.queryKey[1] === "holders") {
            throw new Error("cache write failed");
          }
          return originalSetQueriesData(filters, updater, options);
        });
      }

      const dialog = await openRevokeDialog("Holder Alpha");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
      await postStarted;

      history.back();
      await waitFor(() => expect(screen.queryByText("Holder Alpha")).toBeNull());
      releasePost?.();

      await waitFor(() => {
        const holdersQuery = queryClient.getQueryCache().find({ queryKey: HOLDERS_INFINITE_KEY });
        expect(holdersQuery?.state.isInvalidated).toBe(true);
        expect(holdersQuery?.state.fetchStatus).toBe("idle");
      });
      await act(async () => {
        await Promise.resolve();
      });

      try {
        history.forward();
        await screen.findByText("Holder Alpha");
        await waitFor(() => expect(pageOneReads).toBe(2));

        const revokeButton = within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", {
          name: "Revoke",
        });
        expect(revokeButton.disabled).toBe(true);
        fireEvent.click(revokeButton);
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(postedGrantIds).toEqual([303]);
        expect(
          within(rowFor("Holder Beta")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
            .disabled,
        ).toBe(false);
      } finally {
        releaseRefetch?.();
      }

      if (mode === "cache-throw") {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).queryByRole("button", { name: "Revoke" }),
          ).toBeNull(),
        );
        expect(within(rowFor("Holder Alpha")).getByText("Revoking")).toBeDefined();
      } else {
        await waitFor(() =>
          expect(
            within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", {
              name: "Revoke",
            }).disabled,
          ).toBe(false),
        );
      }
      expect(postedGrantIds).toEqual([303]);
    },
  );

  it("clears pending guard when full refetch fails with HTTP 500 after 200 arrived while Holders was inactive", async () => {
    const postedGrantIds: number[] = [];
    let pageOneReads = 0;
    let releasePost: (() => void) | undefined;
    const postPending = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let postArrived: (() => void) | undefined;
    const postStarted = new Promise<void>((resolve) => {
      postArrived = resolve;
    });
    let releaseRefetch: (() => void) | undefined;
    const refetchPending = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });

    mockServer.use(
      ...mockResourceCardEndpoints(2),
      http.get("*/api/entitlements/10/holders", async () => {
        pageOneReads += 1;
        if (pageOneReads > 1) {
          await refetchPending;
          return HttpResponse.json(
            { code: "internal", message: "Refetch failed" },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          items: [holder(303, "Holder Alpha"), holder(304, "Holder Beta")],
          nextCursor: null,
        });
      }),
      http.post("*/api/grants/:id/revoke", async ({ params }) => {
        const id = Number(params.id);
        postedGrantIds.push(id);
        postArrived?.();
        await postPending;
        return HttpResponse.json({
          id,
          status: "active",
          revokeReason: "manual",
          requestId: 714,
        });
      }),
    );

    const queryClient = createQueryClient({ retry: false });
    const { history } = renderRoutedResourceCard(queryClient);
    await screen.findByRole("tab", { name: /^Holders/ });
    fireEvent.click(screen.getByRole("tab", { name: /^Holders/ }));
    await screen.findByText("Holder Alpha");

    const dialog = await openRevokeDialog("Holder Alpha");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    await postStarted;

    history.back();
    await waitFor(() => expect(screen.queryByText("Holder Alpha")).toBeNull());
    releasePost?.();

    await waitFor(() => {
      const holdersQuery = queryClient.getQueryCache().find({ queryKey: HOLDERS_INFINITE_KEY });
      expect(holdersQuery?.state.isInvalidated).toBe(true);
      expect(holdersQuery?.state.fetchStatus).toBe("idle");
    });
    await act(async () => {
      await Promise.resolve();
    });

    try {
      history.forward();
      await screen.findByText("Holder Alpha");
      await waitFor(() => expect(pageOneReads).toBe(2));
      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(true);
    } finally {
      releaseRefetch?.();
    }

    await waitFor(() =>
      expect(
        within(rowFor("Holder Alpha")).getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false),
    );
    expect(postedGrantIds).toEqual([303]);
  });
});
