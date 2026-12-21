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
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HoldersTab } from "../../src/features/resource-card/HoldersTab";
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
    vi.spyOn(queryClient, "setQueriesData").mockImplementation(() => {
      throw new Error("cache write failed");
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByText("Access revoking · Holder One");
    expect(screen.queryByRole("alert")).toBeNull();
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
});
