import {
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createCatalogDetail,
  createMeResponse,
  createPersonDirectoryItem,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});
afterAll(() => mockServer.close());

it.each([
  ["/admin/catalog/10", true],
  ["/catalog/10?tab=edit", true],
  ["/admin/catalog/10", false],
  ["/catalog/10?tab=edit", false],
])(
  "keeps other edits while submitting only a mode change at %s (pending: %s)",
  async (path, pending) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    const settings = createAdminSettingsResponse();
    let serverMode: "observe" | "off" = "observe";
    const bodies: unknown[] = [];
    const ownerBodies: unknown[] = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json({
          ...settings,
          settings: { ...settings.settings, reconcileModeRequiresApproval: true },
        }),
      ),
      http.get("*/api/admin/entitlements/10", () =>
        HttpResponse.json({
          ...detail,
          revision: serverMode === "off" ? detail.revision + 1 : detail.revision,
          reconcileMode: serverMode,
        }),
      ),
      http.get("*/api/catalog/10", () =>
        HttpResponse.json(
          createCatalogDetail({ id: 10, reconcileMode: serverMode, effectiveMode: serverMode }),
        ),
      ),
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [createPersonDirectoryItem({ id: 3, login: "owner", fullName: "New Owner" })],
          nextCursor: null,
        }),
      ),
      http.patch("*/api/admin/entitlements/10", async ({ request }) => {
        bodies.push(await request.json());
        if (!pending) serverMode = "off";
        return HttpResponse.json(
          pending
            ? { status: "pending", requestId: 99 }
            : { ...detail, revision: detail.revision + 1, reconcileMode: "off" },
        );
      }),
      http.put("*/api/admin/entitlements/10/owners", async ({ request }) => {
        ownerBodies.push(await request.json());
        return HttpResponse.json({});
      }),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [path] }),
      context: { productName: "dopusk" },
    });
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(["catalog", "list", {}], { items: [] });
    queryClient.setQueryData(["panel-systems", "list"], { items: [] });
    queryClient.setQueryData(["governance", "pending"], { requests: [] });
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Unsaved name" } });
    const owners = screen.getByLabelText("Add access owner");
    fireEvent.focus(owners);
    fireEvent.change(owners, { target: { value: "owner" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /New Owner/ }));
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    expect(name.disabled || name.closest("fieldset")?.disabled).toBe(true);
    expect(
      screen.getByText("Submit the mode change for approval first, then save other changes."),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(bodies).toEqual([{ revision: detail.revision, reconcileMode: "off" }]),
    );
    if (pending) {
      expect(
        await screen.findByText("Request sent for approval. The change has not been applied."),
      ).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "Observe" }));
    } else {
      await screen.findByText("Resource saved");
    }
    expect(ownerBodies).toEqual([]);
    expect(name.value).toBe("Unsaved name");
    expect(screen.getByText("New Owner")).toBeDefined();
    expect(queryClient.getQueryState(["catalog", "list", {}])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["panel-systems", "list"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["governance", "pending"])?.isInvalidated).toBe(true);
    await router.navigate({ to: "/catalog/$id", params: { id: "10" } });
    const label = await screen.findByText("Reconciliation mode");
    await waitFor(() =>
      expect(label.parentElement?.textContent).toContain(pending ? "Observe" : "Off"),
    );
  },
);
