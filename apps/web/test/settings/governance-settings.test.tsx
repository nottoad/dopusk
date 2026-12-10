import {
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createMeResponse,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

it("keeps approvals on the loaded settings route and refreshes the list after a decision", async () => {
  const request = {
    id: 401,
    kind: "reconcile_mode",
    status: "pending",
    entitlementId: 7,
    systemId: null,
    previousMode: "observe",
    targetMode: "off",
    summary: { name: "Finance", code: "finance" },
    containsOwnAccount: false,
    initiatedBy: 999,
    initiatorName: "Another Admin",
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  let pending = true;
  let mode: "observe" | "off" = "observe";
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.get("*/api/admin/governance", () =>
      HttpResponse.json({ requests: pending ? [request] : [] }),
    ),
    http.get("*/api/admin/entitlements/7", () =>
      HttpResponse.json(
        createAdminEntitlementDetail({ id: 7, name: "Finance", reconcileMode: mode }),
      ),
    ),
    http.post("*/api/admin/governance/401/approve", () => {
      pending = false;
      mode = "off";
      return HttpResponse.json({
        ...request,
        status: "approved",
        decidedBy: 1,
        decidedAt: "2026-01-02T00:00:00.000Z",
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/catalog/7"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const before = await screen.findByRole("group", { name: "Reconciliation mode" });
  expect(within(before).getByRole("button", { name: "Observe" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  await router.navigate({ to: "/admin/settings" });
  expect(await screen.findByText("Finance (finance)")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(screen.queryByText("Finance (finance)")).toBeNull());
  expect(screen.getByText("No requests are waiting for approval.")).toBeDefined();
  await router.navigate({ to: "/admin/catalog/$id", params: { id: "7" } });
  const after = await screen.findByRole("group", { name: "Reconciliation mode" });
  await waitFor(() =>
    expect(within(after).getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe(
      "true",
    ),
  );
});
afterAll(() => mockServer.close());

it("warns about a single admin and submits the governance setting", async () => {
  const sent: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 1 })),
    ),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.put("*/api/admin/settings", async ({ request }) => {
      sent.push(await request.json());
      return HttpResponse.json(
        {
          code: "conflict",
          message: "A second active administrator is required",
          details: { reason: "last_admin" },
        },
        { status: 409 },
      );
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/settings"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("Add a second active administrator before enabling approval."),
  ).toBeDefined();
  const control = screen.getByRole("checkbox", { name: "Require a second administrator" });
  const native = control.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!native) throw new Error("Missing native checkbox");
  fireEvent.click(native);
  fireEvent.click(await screen.findByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Reconciliation mode changes")).toBeDefined();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("There is only one admin: add a second one")).toBeDefined();
  expect(sent).toEqual([{ revision: 1, settings: { reconcileModeRequiresApproval: true } }]);
});
