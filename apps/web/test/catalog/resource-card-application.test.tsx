import type { MeResponse } from "@dopusk/contract";
import {
  createApplicationSummary,
  createCatalogDetail,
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

const ADMIN = createMeResponse({ role: "admin", adminCount: 2 });
const EMPLOYEE = createMeResponse({ role: "user", owns: [], adminCount: undefined });
const SECOND_APPLICATION_ID = "00000000-0000-4000-8000-000000000082";
const grafana = createApplicationSummary();
const directory = {
  items: [
    grafana,
    createApplicationSummary({ id: SECOND_APPLICATION_ID, slug: "billing", name: "Billing" }),
  ],
};

function renderApp(me: MeResponse, path: string) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/catalog/10", () =>
      HttpResponse.json(createCatalogDetail({ application: grafana })),
    ),
    http.get("*/api/catalog/13", () => HttpResponse.json(createCatalogDetail({ id: 13 }))),
    http.get("*/api/catalog/applications", () => HttpResponse.json(directory)),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function clickSelectOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

it("shows the application on the access card and lets an administrator change it", async () => {
  const changes: Array<{ id: string; body: unknown }> = [];
  mockServer.use(
    http.put("*/api/admin/entitlements/:id/application", async ({ params, request }) => {
      const body: unknown = await request.json();
      changes.push({ id: String(params.id), body });
      return HttpResponse.json({
        entitlementIds: [Number(params.id)],
        applicationId: SECOND_APPLICATION_ID,
        changed: 1,
      });
    }),
  );
  renderApp(ADMIN, "/catalog/10");

  const term = await screen.findByText("Application", { selector: "dt" });
  const link = within(term.parentElement ?? term).getByRole("link", { name: "Grafana" });
  expect(link.getAttribute("href")).toBe(`/catalog?applicationId=${MOCK_APPLICATION_ID}`);

  fireEvent.click(within(term.parentElement ?? term).getByRole("button", { name: "Change" }));
  const dialog = await screen.findByRole("alertdialog");
  const trigger = within(dialog).getByRole("combobox", { name: "Application" });
  // The current application is chosen already.
  await waitFor(() => expect(trigger.textContent).toContain("Grafana"));

  fireEvent.click(trigger);
  clickSelectOption(await screen.findByRole("option", { name: "Billing" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));

  await waitFor(() =>
    expect(changes).toEqual([{ id: "10", body: { applicationId: SECOND_APPLICATION_ID } }]),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

it("lets an administrator assign a first application to an access item without one", async () => {
  const changes: Array<{ id: string; body: unknown }> = [];
  mockServer.use(
    http.put("*/api/admin/entitlements/:id/application", async ({ params, request }) => {
      const body: unknown = await request.json();
      changes.push({ id: String(params.id), body });
      return HttpResponse.json({
        entitlementIds: [Number(params.id)],
        applicationId: MOCK_APPLICATION_ID,
        changed: 1,
      });
    }),
  );
  renderApp(ADMIN, "/catalog/13");

  const term = await screen.findByText("Application", { selector: "dt" });
  const value = term.parentElement ?? term;
  expect(within(value).queryByRole("link")).toBeNull();
  fireEvent.click(within(value).getByRole("button", { name: "Assign application" }));

  const dialog = await screen.findByRole("alertdialog");
  const trigger = within(dialog).getByRole("combobox", { name: "Application" });
  // Nothing is chosen for an access item without an application.
  await waitFor(() => expect(trigger.textContent).toContain("No application"));

  fireEvent.click(trigger);
  clickSelectOption(await screen.findByRole("option", { name: "Grafana" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));

  await waitFor(() =>
    expect(changes).toEqual([{ id: "13", body: { applicationId: MOCK_APPLICATION_ID } }]),
  );
});

it("shows the application as plain text to a person who cannot assign one", async () => {
  renderApp(EMPLOYEE, "/catalog/10");

  const link = await screen.findByRole("link", { name: "Grafana" });
  expect(link.getAttribute("href")).toBe(`/catalog?applicationId=${MOCK_APPLICATION_ID}`);
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
});
