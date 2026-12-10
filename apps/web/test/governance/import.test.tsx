import { createAdminSystemSummary, createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { createCatalogAdminDevHandlers } from "../../src/mocks/catalogAdmin";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
});
afterAll(() => mockServer.close());

it("reports a pending import instead of showing an applied report", async () => {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
      }),
    ),
    http.get("*/api/admin/catalog/import/members/preview", () =>
      HttpResponse.json({
        snapshotAt: "2026-12-01T10:00:00.000Z",
        snapshotMissing: false,
        grants: [
          { entitlementId: 11, entitlementName: "Core Repository", count: 4, perpetual: true },
        ],
        orphans: [],
        termRange: { perpetualCount: 1 },
      }),
    ),
    http.post("*/api/admin/catalog/import/members/apply", () =>
      HttpResponse.json({
        status: "pending",
        requestId: 77,
        created: 0,
        skipped: 0,
        byEntitlement: [],
        orphans: [],
        emptyEntitlements: [],
      }),
    ),
    ...createCatalogAdminDevHandlers(),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: ["/admin/import?step=members&system=gitlab&entitlement=11"],
    }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Core Repository")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Import members" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Import members" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(
    screen.queryByText("Request sent for approval. The change has not been applied."),
  ).not.toBeNull();
  expect(
    screen.getByRole("link", { name: "Open approvals in settings" }).getAttribute("href"),
  ).toBe("/admin/settings");
});
