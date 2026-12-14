import {
  createAdminCatalogItem,
  createApplicationSummary,
  createMeResponse,
  MOCK_APPLICATION_ID,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

const SECOND_APPLICATION_ID = "00000000-0000-4000-8000-000000000082";
const items = [
  createAdminCatalogItem({ id: 11, name: "Grafana Viewer", isRequestable: false, revision: 3 }),
  createAdminCatalogItem({ id: 12, name: "Grafana Editor", isRequestable: true, revision: 5 }),
];
const directory = {
  items: [
    createApplicationSummary(),
    createApplicationSummary({ id: SECOND_APPLICATION_ID, slug: "billing", name: "Billing" }),
  ].map((application) => ({ ...application, systemCodes: ["keycloak"] })),
};

function clickSelectOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

async function chooseApplication(name: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Application" }));
  clickSelectOption(await screen.findByRole("option", { name }));
}

async function renderManagement(bodies: unknown[]) {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    http.get("*/api/catalog/applications", () => HttpResponse.json(directory)),
    http.put("*/api/admin/entitlements/:id/application", async ({ params, request }) => {
      const body = (await request.json()) as { applicationId: string | null };
      bodies.push({ id: String(params.id), body });
      return HttpResponse.json({
        entitlementIds: [Number(params.id)],
        ...body,
        changed: 1,
      });
    }),
    http.post("*/api/admin/applications/assign", async ({ request }) => {
      const body = (await request.json()) as { entitlementIds: number[] };
      bodies.push(body);
      return HttpResponse.json({ ...body, changed: body.entitlementIds.length });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/catalog?tab=manage"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("checkbox", { name: "Select all current access items" });
}

it("assigns one application to every selected access item, open or closed", async () => {
  const bodies: unknown[] = [];
  await renderManagement(bodies);

  fireEvent.click(screen.getByRole("checkbox", { name: "Select all current access items" }));
  // The open item is selected too; opening for requests still counts the closed one only.
  expect(
    screen.getByRole("checkbox", { name: "Select: Grafana Editor" }).getAttribute("aria-checked"),
  ).toBe("true");
  expect(screen.getByRole("button", { name: "Open for requests (1)" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Assign application" }));

  const dialog = await screen.findByRole("alertdialog");
  await within(dialog).findByRole("combobox", { name: "Application" });
  await chooseApplication("Grafana");
  fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));

  await waitFor(() =>
    expect(bodies).toEqual([{ entitlementIds: [11, 12], applicationId: MOCK_APPLICATION_ID }]),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.getByText("Application assigned")).toBeTruthy();
});

it("assigns an application to one access item from its row", async () => {
  const bodies: unknown[] = [];
  await renderManagement(bodies);

  const row = screen.getByText("Grafana Editor").closest("tr");
  if (!row) throw new Error("Missing row of the open access item");
  fireEvent.click(within(row).getByRole("button", { name: "More actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Assign application" }));

  const dialog = await screen.findByRole("alertdialog");
  await within(dialog).findByRole("combobox", { name: "Application" });
  await chooseApplication("Billing");
  fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));

  // One access item takes its own route.
  await waitFor(() =>
    expect(bodies).toEqual([{ id: "12", body: { applicationId: SECOND_APPLICATION_ID } }]),
  );
});
