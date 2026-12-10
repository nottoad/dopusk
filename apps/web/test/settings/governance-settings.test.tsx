import { createAdminSettingsResponse, createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
