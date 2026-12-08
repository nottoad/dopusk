import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createErrorEnvelope,
  createMeResponse,
  createSetupCompletion,
  createSetupState,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openItemsForRequests } from "../src/features/catalog-admin/bulkOpen";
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
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

describe("opening imported access items for requests in bulk", () => {
  it("keeps going after one item fails and reports which one failed", async () => {
    const calls: number[] = [];
    const result = await openItemsForRequests(
      [
        { id: 1, revision: 1 },
        { id: 2, revision: 4 },
        { id: 3, revision: 2 },
      ],
      async (item) => {
        calls.push(item.id);
        if (item.id === 2) throw new Error("stale");
      },
    );

    expect(calls).toEqual([1, 2, 3]);
    expect(result.opened).toEqual([1, 3]);
    expect(result.failed.map((failure) => failure.id)).toEqual([2]);
  });

  it("filters the list, patches every selected item and marks the one with a stale revision", async () => {
    const closed = [
      createAdminCatalogItem({ id: 11, name: "Grafana Viewer", isRequestable: false, revision: 3 }),
      createAdminCatalogItem({ id: 12, name: "Grafana Editor", isRequestable: false, revision: 5 }),
    ];
    const queries: string[] = [];
    const patched: Array<{ id: string; body: unknown }> = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
      ),
      http.get("*/api/admin/catalog", ({ request }) => {
        queries.push(new URL(request.url).search);
        return HttpResponse.json({ items: closed, nextCursor: null });
      }),
      http.patch("*/api/admin/entitlements/:id", async ({ params, request }) => {
        const body = await request.json();
        patched.push({ id: String(params.id), body });
        if (params.id === "12") {
          return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
            status: 409,
          });
        }
        return HttpResponse.json(createAdminEntitlementDetail({ id: 11, isRequestable: true }));
      }),
    );

    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/admin/catalog?notRequestable=true"] }),
      context: { productName: "dopusk" },
    });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all current access items" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open for requests (2)" }));
    expect(queries[0]).toContain("requestable=false");

    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Open for requests" }));

    await waitFor(() => expect(patched).toHaveLength(2));
    expect(patched).toEqual([
      { id: "11", body: { isRequestable: true, revision: 3 } },
      { id: "12", body: { isRequestable: true, revision: 5 } },
    ]);
    await within(dialog).findByText("Not opened: 1. The others are open.");
    expect(within(dialog).getByText(/Grafana Editor:/)).toBeDefined();
  });

  it("lists the selected items without an owner in the confirmation", async () => {
    const closed = [
      createAdminCatalogItem({
        id: 11,
        name: "Grafana Viewer",
        isRequestable: false,
        owners: [],
      }),
      createAdminCatalogItem({ id: 12, name: "Grafana Editor", isRequestable: false }),
    ];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
      ),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items: closed, nextCursor: null })),
    );

    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/admin/catalog?notRequestable=true"] }),
      context: { productName: "dopusk" },
    });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all current access items" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open for requests (2)" }));

    const dialog = await screen.findByRole("alertdialog");
    await within(dialog).findByText("Without an owner: 1. Requests for them go to admins.");
    expect(within(dialog).getByText("Grafana Viewer")).toBeDefined();
    expect(within(dialog).queryByText("Grafana Editor")).toBeNull();
  });
});
